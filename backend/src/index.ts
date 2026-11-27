import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { startS3rver } from './s3rver.js';
import { ensureBucketExists } from './s3.js';
import { seedDemoTracks } from './demoTracks.js';
import { setConfigPath, loadConfig, saveConfigAsync, applyConfigToEnv, getConfig } from './config.js';
import { testS3Connection } from './s3Test.js';
import authRouter from './auth.js';
import { db } from './db.js';
import tracksRouter from './tracks.js';
import importRouter, { progressRouter } from './import.js';
import playlistsRouter from './playlists.js';
import { ensureYtDlpBinary } from './ytdlp.js';
import { testDownloader, resolveNetworkChannel } from './downloader.js';
import catalogRouter, { playRemoteHandler } from './catalog.js';
import lyricsRouter from './lyrics.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Security & Middleware
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: process.env.FRONTEND_DIR ? {
    useDefaults: true,
    directives: {
      // Local desktop app is served over plain HTTP, so never upgrade assets to HTTPS.
      'upgrade-insecure-requests': null,
      'script-src': ["'self'"],
      'style-src': ["'self'", "'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'blob:', 'https:'],
      'media-src': ["'self'", 'blob:', 'data:', 'https:'],
      'connect-src': [
        "'self'",
        'http:',
        'https:',
      ],
    },
  } : undefined,
}));
// Bearer tokens are used instead of cookies, so reflecting the caller origin is
// safe and lets the Capacitor WebView (http://localhost on device) reach the API.
const allowedOrigins = process.env.CLIENT_URL
  ? process.env.CLIENT_URL.split(',').map((value) => value.trim()).filter(Boolean)
  : null;
app.use(cors({
  origin: allowedOrigins && allowedOrigins.length ? allowedOrigins : true,
  credentials: false,
}));
app.use(express.json());

/**
 * Lightweight gzip for catalog JSON (zlib only — no external dependency).
 * Bodies above 1 KB are compressed when the client advertises gzip support.
 */
app.use('/api/catalog', (req, res, next) => {
  if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.headersSent) return res;
    let payload: Buffer;
    try {
      payload = Buffer.from(JSON.stringify(body));
    } catch {
      return json(body);
    }
    if (payload.length <= 1024) return json(body);
    const compressed = zlib.gzipSync(payload);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(compressed.length));
    res.setHeader('Vary', 'Accept-Encoding');
    return res.end(compressed);
  }) as typeof res.json;
  next();
});

// Strict rate limiting for auth login
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // limit each IP to 10 login requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts from this IP, please try again after 15 minutes' }
});

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 800,
  standardHeaders: true,
  legacyHeaders: false,
});

// Progress polling must not consume the global API budget.
app.use('/api/tracks/import/progress', progressRouter);

app.use('/api/', generalLimiter);
app.use('/api/auth/login', authLimiter);

// Routes
app.use('/api/auth', authRouter);
// Catalog playback can take a while on a cold yt-dlp download, so mount it
// before the import router and keep the JSON body limit generous.
app.post('/api/tracks/play-remote', playRemoteHandler);
app.use('/api/tracks', importRouter);
app.use('/api/tracks', tracksRouter);
app.use('/api/playlists', playlistsRouter);
app.use('/api/catalog', catalogRouter);
app.use('/api/lyrics', lyricsRouter);

// Settings (desktop app persistence)
app.get('/api/settings', (_req, res) => {
  res.json(getConfig());
});

// Fast config write — no S3 connection attempt, atomic file replace.
app.post('/api/settings', async (req, res) => {
  try {
    const updated = await saveConfigAsync(req.body || {});
    applyConfigToEnv(updated);
    return res.json({ ok: true, settings: updated });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save settings' });
  }
});

// Connection check is a separate, explicitly-triggered action.
app.post('/api/settings/test-s3', async (req, res) => {
  try {
    const result = await testS3Connection(req.body || {});
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'S3 test failed' });
  }
});

// Downloader check: shows the active channel (direct / auto-proxy / manual)
// and whether SoundCloud or YouTube actually answers.
app.post('/api/settings/test-ytdlp', async (_req, res) => {
  try {
    const result = await testDownloader();
    return res.json(result);
  } catch (err: any) {
    return res.json({
      ok: false,
      error: String(err?.message || err).slice(0, 300),
    });
  }
});

// In API-only mode expose a small health payload at the root. In desktop mode
// the same origin serves the built frontend, so "/" must return index.html.
const frontendDir = process.env.FRONTEND_DIR;
const serveFrontend = !!frontendDir && fs.existsSync(path.join(frontendDir, 'index.html'));

if (!serveFrontend) {
  app.get('/', (req, res) => {
    res.json({ status: 'ok', message: 'Music Streaming API is running' });
  });
}

// Desktop mode: serve the built frontend from the same origin as the API,
// so the Electron window can use relative /api requests without CORS.
if (serveFrontend) {
  app.use(express.static(frontendDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    return res.sendFile(path.join(frontendDir, 'index.html'));
  });
  console.log(`[Server] Serving frontend from ${frontendDir}`);
}

async function bootstrap() {
  const configFile = process.env.CONFIG_FILE || path.join(process.cwd(), 'config.json');
  setConfigPath(configFile);
  const config = loadConfig();
  applyConfigToEnv(config);

  if (process.env.SKIP_LOCAL_S3 !== '1') {
    await startS3rver();
  }
  await ensureBucketExists();

  const removed = db.tracks.purgeInvalid();
  if (removed) console.log(`[DB] Removed ${removed} invalid track record(s)`);

  // Start the yt-dlp binary download in the background. Import requests await
  // the same promise, so a slow first download never blocks server startup.
  void ensureYtDlpBinary()
    .then((binary) => console.log(`[yt-dlp] Binary ready: ${binary}`))
    .catch((err) => console.warn(`[yt-dlp] Binary download failed: ${err?.message || err}`));

  void resolveNetworkChannel()
    .then((channel) => {
      if (channel.mode === 'manual-proxy') {
        console.log(`[yt-dlp] Download channel: proxy ${channel.proxy} (${channel.source})`);
      } else if (channel.mode === 'auto-proxy') {
        console.log(`[yt-dlp] Download channel: auto-proxy ${channel.proxy} (ports ${channel.detectedPorts?.join(', ')})`);
      } else {
        console.log('[yt-dlp] Download channel: direct');
      }
    })
    .catch(() => {});

  try {
    await seedDemoTracks();
  } catch (err) {
    console.error('[Seed] Failed to seed demo tracks:', err);
  }

  app.listen(PORT, () => {
    console.log(`[Server] OpenMusic backend running on port ${PORT}`);
  });
}

bootstrap().catch(err => {
  console.error('[Server] Failed to start application:', err);
});
