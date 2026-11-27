const { app, BrowserWindow, Menu, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

const API_PORT = 5000;
const S3_PORT = 4569;
const API_HOST = '127.0.0.1';
const APP_NAME = 'OpenMusic';

// Collect every HTTP server created by the backend and the S3 emulator so we
// can close them deterministically when the window closes.
const servers = new Set();
const originalListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  servers.add(this);
  return originalListen.apply(this, args);
};

let mainWindow = null;
let shuttingDown = false;

function getJwtSecret(dataDir) {
  const secretFile = path.join(dataDir, 'jwt-secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const secret = crypto.randomBytes(48).toString('hex');
  try {
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  } catch {}
  return secret;
}

function configureEnvironment() {
  const dataDir = app.getPath('userData');
  const storageDir = path.join(dataDir, 'storage');
  fs.mkdirSync(storageDir, { recursive: true });

  process.env.PORT = String(API_PORT);
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';

  // Optional external S3-compatible storage (Cloudflare R2, Backblaze B2,
  // Supabase Storage, MinIO, ...). When MUSICAPP_S3_ENDPOINT is set we skip
  // the local emulator and use the configured bucket instead.
  const remoteEndpoint = process.env.MUSICAPP_S3_ENDPOINT || process.env.S3_ENDPOINT;
  if (remoteEndpoint) {
    process.env.S3_ENDPOINT = remoteEndpoint;
    process.env.S3_BUCKET = process.env.MUSICAPP_S3_BUCKET || process.env.S3_BUCKET || 'music-bucket';
    process.env.S3_REGION = process.env.MUSICAPP_S3_REGION || process.env.S3_REGION || 'auto';
    process.env.S3_ACCESS_KEY = process.env.MUSICAPP_S3_ACCESS_KEY || process.env.S3_ACCESS_KEY || '';
    process.env.S3_SECRET_KEY = process.env.MUSICAPP_S3_SECRET_KEY || process.env.S3_SECRET_KEY || '';
    process.env.SKIP_LOCAL_S3 = '1';
    console.log(`[${APP_NAME}] Using external S3 storage: ${remoteEndpoint}`);
  } else {
    // Local services must always use plain HTTP over IPv4 (avoids EPROTO from
    // HTTPS/proxy and the IPv6 localhost resolution pitfall of the S3 emulator).
    process.env.S3_ENDPOINT = `http://${API_HOST}:${S3_PORT}`;
    process.env.S3_REGION = process.env.S3_REGION || 'us-east-1';
    process.env.S3_ACCESS_KEY = process.env.S3_ACCESS_KEY || 'S3RVER';
    process.env.S3_SECRET_KEY = process.env.S3_SECRET_KEY || 'S3RVER';
    process.env.S3_BUCKET = process.env.S3_BUCKET || 'music-bucket';
  }

  process.env.NO_PROXY = 'localhost,127.0.0.1,::1';
  process.env.no_proxy = 'localhost,127.0.0.1,::1';
  process.env.HTTP_PROXY = '';
  process.env.HTTPS_PROXY = '';
  process.env.http_proxy = '';
  process.env.https_proxy = '';

  // yt-dlp binary and temporary import files must live in a writable place.
  // The packaged app is read-only inside its asar bundle.
  const binDir = path.join(dataDir, 'bin');
  const importTempDir = path.join(dataDir, 'temp');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(importTempDir, { recursive: true });
  process.env.YTDLP_BIN_DIR = binDir;
  process.env.IMPORT_TEMP_DIR = importTempDir;

  process.env.DB_FILE = path.join(dataDir, 'database.json');
  process.env.STORAGE_DIR = storageDir;
  process.env.FRONTEND_DIR = path.join(__dirname, 'frontend', 'dist');
  process.env.CONFIG_FILE = path.join(dataDir, 'config.json');
  process.env.CLIENT_URL = `http://${API_HOST}:${API_PORT}`;
  process.env.JWT_SECRET = process.env.JWT_SECRET || getJwtSecret(dataDir);
  process.env.DESKTOP_MODE = '1';

  console.log(`[${APP_NAME}] Data directory: ${dataDir}`);
}

function isApiReady() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: API_HOST, port: API_PORT, path: '/api/tracks', timeout: 1000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForApi(timeoutMs = 45000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isApiReady()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[Electron] Shutting down local services...');
  for (const server of servers) {
    try {
      server.closeAllConnections?.();
    } catch {}
    try {
      server.close();
    } catch {}
  }
  // Give the OS a brief moment to release ports 5000/4569, then exit hard so
  // no background process is left behind.
  setTimeout(() => app.exit(exitCode), 300);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#05070d',
    title: 'OpenMusic',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);

  mainWindow.loadURL(`http://${API_HOST}:${API_PORT}/`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Never navigate the app window away from the local server.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://${API_HOST}:${API_PORT}`)) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

async function start() {
  configureEnvironment();

  // Start the backend in-process. It also starts the local S3 emulator.
  // Running in-process guarantees both servers die with the app.
  require(path.join(__dirname, 'backend', 'dist', 'index.js'));

  const ready = await waitForApi();
  if (!ready) {
    dialog.showErrorBox(
      'OpenMusic',
      'The local music server did not start.\n\n' +
        `Make sure ports ${API_PORT} and ${S3_PORT} are free and try again.`
    );
    shutdown(1);
    return;
  }

  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(start).catch((err) => {
    console.error('[Electron] Startup failed:', err);
    dialog.showErrorBox('OpenMusic', `Startup failed:\n${err?.message || err}`);
    shutdown(1);
  });

  app.on('window-all-closed', () => shutdown(0));
  app.on('before-quit', (event) => {
    if (!shuttingDown) {
      event.preventDefault();
      shutdown(0);
    }
  });
}

process.on('uncaughtException', (err) => {
  console.error('[Electron] Uncaught exception:', err);
  shutdown(1);
});
process.on('unhandledRejection', (err) => {
  console.error('[Electron] Unhandled rejection:', err);
  shutdown(1);
});
