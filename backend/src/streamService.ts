import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import { promises as fsp } from 'fs';
import http from 'http';
import type { IncomingMessage } from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import type { Response } from 'express';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { BUCKET_NAME, s3Client } from './s3.js';
import { ensureYtDlpBinary } from './ytdlp.js';
import { openTunnel } from './catalogProxy.js';
import { normalizeProxy, resolveNetworkChannel } from './downloader.js';
import type { NetworkChannel } from './downloader.js';
import { db } from './db.js';
import type { Track } from './db.js';

export const CACHE_PREFIX = 'cache';
export const CACHE_EXTENSION = '.m4a';
export const DURATION_TOLERANCE_SECONDS = 7;

const UNWANTED_VARIANTS = ['remix', 'live', 'cover'];
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

const RESOLVED_URL_TTL = 30 * 60 * 1000;
const RESOLVED_URL_MAX_ENTRIES = 500;
const SC_CLIENT_ID_TTL = 24 * 60 * 60 * 1000;
const SC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OpenMusic/1.0';

/**
 * Direct audio URLs (YouTube/SoundCloud CDN) live long enough for a whole
 * listening session. Remembering them removes the yt-dlp round-trip on
 * replays, seeks and the next queue item, which is where the cold start
 * latency was coming from.
 */
const resolvedUrlCache = new Map<string, { url: string; expiresAt: number }>();

function getResolvedUrl(cacheKey: string): string | null {
  const hit = resolvedUrlCache.get(cacheKey);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    resolvedUrlCache.delete(cacheKey);
    return null;
  }
  return hit.url;
}

function setResolvedUrl(cacheKey: string, url: string): void {
  resolvedUrlCache.set(cacheKey, { url, expiresAt: Date.now() + RESOLVED_URL_TTL });
  if (resolvedUrlCache.size <= RESOLVED_URL_MAX_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of resolvedUrlCache) {
    if (entry.expiresAt <= now) resolvedUrlCache.delete(key);
  }
  while (resolvedUrlCache.size > RESOLVED_URL_MAX_ENTRIES) {
    const oldest = resolvedUrlCache.keys().next().value;
    if (oldest === undefined) break;
    resolvedUrlCache.delete(oldest);
  }
}

export interface StreamTrackMeta {
  artist: string;
  title: string;
  duration?: number;
  coverUrl?: string;
  album?: string;
}

export interface SaveStreamTrackInput extends StreamTrackMeta {
  userId: string;
}

export interface CachedObject {
  key: string;
  size: number;
}

export interface ResolvedSource {
  id: string;
  videoUrl: string;
  title: string;
}

interface SearchEntry {
  id?: string;
  url?: string;
  webpage_url?: string;
  title?: string;
  duration?: number | null;
}

export class StreamNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamNotFoundError';
  }
}

export function normalizeTrackName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function buildCacheKey(artist: string, title: string): string {
  const normalized = normalizeTrackName(`${artist} - ${title}`);
  const digest = crypto.createHash('sha256').update(normalized).digest('hex');
  return `${CACHE_PREFIX}/${digest}${CACHE_EXTENSION}`;
}

function isNotFoundError(err: unknown): boolean {
  const candidate = err as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  } | null;
  if (!candidate) return false;
  return (
    candidate.name === 'NotFound' ||
    candidate.name === 'NoSuchKey' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

export async function getCachedObject(
  artist: string,
  title: string
): Promise<CachedObject | null> {
  const key = buildCacheKey(artist, title);
  try {
    const head = await s3Client.send(
      new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key })
    );
    return { key, size: head.ContentLength ?? 0 };
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
}

function runYtDlp(args: string[], timeoutMs?: number): Promise<string> {
  return ensureYtDlpBinary().then(
    (binaryPath) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(binaryPath, args, {
          shell: false,
          windowsHide: true,
        });

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer: NodeJS.Timeout | null = null;

        const finish = (err: Error | null, value = '') => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (err) reject(err);
          else resolve(value);
        };

        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            child.kill();
            finish(new Error(`yt-dlp timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
        });

        child.on('error', (err) => finish(err));

        child.on('close', (code) => {
          if (code === 0) {
            finish(null, stdout);
            return;
          }
          finish(
            new Error(
              stderr.trim() || `yt-dlp exited with code ${String(code)}`
            )
          );
        });
      })
  );
}

/* ------------------------------------------------------------------ *
 * Network channel (proxy) helpers
 * ------------------------------------------------------------------ */

let channelCache: { at: number; channel: NetworkChannel } | null = null;

/** YTDLP_PROXY / HTTPS_PROXY win, otherwise reuse the auto-detected channel. */
async function getNetworkChannel(): Promise<NetworkChannel> {
  const fromEnv = normalizeProxy(
    process.env.YTDLP_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || ''
  );
  if (fromEnv) {
    return { mode: 'manual-proxy', proxy: fromEnv, source: 'env' };
  }
  if (channelCache && Date.now() - channelCache.at < 60_000) {
    return channelCache.channel;
  }
  const channel = await resolveNetworkChannel();
  channelCache = { at: Date.now(), channel };
  return channel;
}

function proxyArgs(proxy: string | null): string[] {
  return proxy ? ['--proxy', proxy] : [];
}

function searchQuery(meta: StreamTrackMeta): string {
  return `${meta.artist} - ${meta.title}`;
}

function extractDirectUrl(stdout: string): string | null {
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  return line ?? null;
}

/**
 * One fast resolution: a native SoundCloud API call (no child process) races
 * the lightweight yt-dlp searches. First valid URL wins, so a Russian network
 * without a proxy no longer waits for a YouTube timeout before trying
 * SoundCloud.
 */
async function fetchTextFast(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': SC_UA,
        Accept: 'application/json, text/html, */*',
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

let scClientIdCache: { id: string; expiresAt: number } | null = null;

function extractClientId(text: string): string | null {
  const match = text.match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/);
  return match ? match[1] : null;
}

/** Public SoundCloud client_id, scraped once and cached for 24 hours. */
async function getSoundCloudClientId(): Promise<string> {
  if (scClientIdCache && scClientIdCache.expiresAt > Date.now()) {
    return scClientIdCache.id;
  }

  const html = await fetchTextFast('https://soundcloud.com/', 4_000);
  let clientId = extractClientId(html);

  if (!clientId) {
    const scripts = Array.from(
      html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)
    ).map((match) => match[1]);
    for (const script of scripts.slice(0, 6)) {
      try {
        const js = await fetchTextFast(script, 4_000);
        clientId = extractClientId(js);
        if (clientId) break;
      } catch {
        /* try the next bundle */
      }
    }
  }

  if (!clientId) throw new Error('SoundCloud client_id not found');
  scClientIdCache = { id: clientId, expiresAt: Date.now() + SC_CLIENT_ID_TTL };
  return clientId;
}

interface SoundCloudTranscoding {
  url?: string;
  format?: { protocol?: string; mime_type?: string };
}

interface SoundCloudTrack {
  id?: number;
  title?: string;
  duration?: number;
  media?: { transcodings?: SoundCloudTranscoding[] };
}

function pickSoundCloudTrack(
  tracks: SoundCloudTrack[],
  duration: number | undefined
): SoundCloudTrack | null {
  const usable = tracks.filter(
    (track) =>
      typeof track.duration === 'number' &&
      track.duration >= 45_000 &&
      track.duration <= 600_000
  );
  if (!usable.length) return null;
  if (!duration || duration <= 0) return usable[0];

  return usable
    .map((track) => ({ track, delta: Math.abs((track.duration as number) / 1000 - duration) }))
    .sort((a, b) => a.delta - b.delta)[0].track;
}

/** Resolve a direct SoundCloud stream in ~200-800 ms via the public API. */
async function resolveSoundCloudNative(meta: StreamTrackMeta): Promise<string> {
  const clientId = await getSoundCloudClientId();
  const query = `${meta.artist} - ${meta.title}`;
  const searchUrl =
    'https://api-v2.soundcloud.com/search/tracks' +
    `?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=5`;
  const searchData = JSON.parse(await fetchTextFast(searchUrl, 3_500)) as {
    collection?: SoundCloudTrack[];
  };
  const tracks = Array.isArray(searchData.collection) ? searchData.collection : [];
  const chosen = pickSoundCloudTrack(tracks, meta.duration);
  if (!chosen) throw new Error('SoundCloud native: no matching track');

  const transcodings = chosen.media?.transcodings ?? [];
  const transcoding =
    transcodings.find((item) => item.format?.protocol === 'progressive') ||
    transcodings.find((item) => /mpeg|mp4|aac/i.test(item.format?.mime_type ?? '')) ||
    transcodings[0];
  if (!transcoding?.url) throw new Error('SoundCloud native: no transcoding');

  const streamData = JSON.parse(
    await fetchTextFast(`${transcoding.url}?client_id=${clientId}`, 3_500)
  ) as { url?: string };
  if (!streamData?.url) throw new Error('SoundCloud native: no stream url');
  return streamData.url;
}

function ytDlpSearchArgs(proxy: string | null): string[] {
  return [
    '--no-playlist',
    '--no-warnings',
    '--ignore-config',
    '--no-cache-dir',
    '--no-check-certificates',
    '--geo-bypass',
    '--socket-timeout', '8',
    '--match-filter', 'duration > 45 & duration < 600',
    '--extractor-args', 'youtube:player_client=android,web',
    ...proxyArgs(proxy),
    '-f', 'bestaudio[ext=m4a]/bestaudio',
    '-g',
  ];
}

async function resolveFastAudioUrl(
  meta: StreamTrackMeta,
  channel: NetworkChannel
): Promise<string> {
  const proxy = channel.proxy;
  const query = searchQuery(meta);

  const runSearch = (target: string, timeoutMs: number): Promise<string> =>
    runYtDlp([...ytDlpSearchArgs(proxy), target], timeoutMs).then((stdout) => {
      const url = extractDirectUrl(stdout);
      if (!url) throw new Error(`yt-dlp returned no url (${target})`);
      return url;
    });

  const candidates: Array<Promise<string>> = [
    resolveSoundCloudNative(meta),
    runSearch(`scsearch1:${query}`, proxy ? 8_000 : 4_000),
  ];
  // With a proxy YouTube is worth launching immediately. Without one it gets a
  // short leash so it can still win when SoundCloud is slow, but never blocks.
  candidates.push(runSearch(`ytsearch1:${query} Official Audio`, proxy ? 8_000 : 3_500));

  try {
    return await Promise.any(candidates);
  } catch (err) {
    const reason =
      err instanceof AggregateError && err.errors.length
        ? err.errors.map((item) => (item as Error)?.message).filter(Boolean).join('; ')
        : (err as Error)?.message;
    throw new StreamNotFoundError(
      `No playable source for ${meta.artist} - ${meta.title}: ${reason || 'unknown error'}`
    );
  }
}

function createProxyAgent(proxyUrl: string, target: URL): http.Agent {
  const secure = target.protocol !== 'http:';
  const host = target.hostname;
  const port = Number(target.port) || (secure ? 443 : 80);
  const createConnection = (_opts: any, callback: (err: Error | null, socket?: net.Socket) => void) => {
    openTunnel(new URL(proxyUrl), host, port, 10_000)
      .then((socket) => {
        if (!secure) {
          callback(null, socket);
          return;
        }
        const secureSocket = tls.connect({ socket, servername: host });
        secureSocket.once('secureConnect', () => callback(null, secureSocket));
        secureSocket.once('error', (err) => callback(err));
      })
      .catch((err: Error) => callback(err));
  };

  const agentOptions = { keepAlive: false, createConnection } as any;

  return secure
    ? new https.Agent(agentOptions)
    : new http.Agent(agentOptions);
}

function parseSearchEntries(raw: string): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as SearchEntry;
      if (parsed && typeof parsed === 'object') entries.push(parsed);
    } catch {
      continue;
    }
  }
  return entries;
}

function hasUnwantedVariant(
  candidateTitle: string | undefined,
  trackTitle: string
): boolean {
  const candidate = (candidateTitle ?? '').toLowerCase();
  const wanted = trackTitle.toLowerCase();
  return UNWANTED_VARIANTS.some(
    (variant) => candidate.includes(variant) && !wanted.includes(variant)
  );
}

function pickByDuration(
  entries: SearchEntry[],
  duration: number | undefined
): SearchEntry | null {
  if (entries.length === 0) return null;
  if (!duration || duration <= 0) return entries[0];

  const scored = entries
    .filter(
      (entry) =>
        typeof entry.duration === 'number' && Number.isFinite(entry.duration)
    )
    .map((entry) => ({
      entry,
      delta: Math.abs((entry.duration as number) - duration),
    }))
    .sort((a, b) => a.delta - b.delta);

  if (scored.length === 0) return entries[0];
  const withinTolerance = scored.find(
    (candidate) => candidate.delta <= DURATION_TOLERANCE_SECONDS
  );
  return withinTolerance ? withinTolerance.entry : scored[0].entry;
}

export async function resolveSource(
  meta: StreamTrackMeta
): Promise<ResolvedSource> {
  const query = `ytsearch5:"${meta.artist} - ${meta.title}" Official Audio`;
  const stdout = await runYtDlp([
    '--dump-json',
    '--flat-playlist',
    '--skip-download',
    '--no-warnings',
    query,
  ]);

  const entries = parseSearchEntries(stdout);
  if (entries.length === 0) {
    throw new StreamNotFoundError(
      `No yt-dlp results for ${meta.artist} - ${meta.title}`
    );
  }

  const filtered = entries.filter(
    (entry) => !hasUnwantedVariant(entry.title, meta.title)
  );
  const pool = filtered.length > 0 ? filtered : entries;
  const best = pickByDuration(pool, meta.duration);
  if (!best) {
    throw new StreamNotFoundError(
      `No playable match for ${meta.artist} - ${meta.title}`
    );
  }

  const videoUrl =
    best.webpage_url ||
    best.url ||
    (best.id ? `https://www.youtube.com/watch?v=${best.id}` : '');
  if (!videoUrl) {
    throw new StreamNotFoundError(
      `Matched result has no url for ${meta.artist} - ${meta.title}`
    );
  }

  return {
    id: best.id ?? '',
    videoUrl,
    title: best.title ?? meta.title,
  };
}

export async function resolveDirectAudioUrl(
  videoUrl: string
): Promise<string> {
  const stdout = await runYtDlp([
    '-f',
    'bestaudio[ext=m4a]/bestaudio',
    '-g',
    '--no-playlist',
    '--no-warnings',
    '--ignore-config',
    '--no-cache-dir',
    '--no-check-certificates',
    '--geo-bypass',
    videoUrl,
  ]);

  const url = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (!url) {
    throw new Error(`yt-dlp returned no direct audio url for ${videoUrl}`);
  }
  return url;
}

function openRemoteStream(
  url: string,
  rangeHeader?: string,
  proxy?: string | null
): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'http:' ? http : https;
    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OpenMusic/1.0',
      Accept: '*/*',
    };
    if (rangeHeader) headers.Range = rangeHeader;

    const request = client.get(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        ...(proxy ? { agent: createProxyAgent(proxy, parsed) } : {}),
      },
      (response) => resolve(response)
    );

    request.on('error', reject);
    request.setTimeout(30000, () => {
      request.destroy(new Error('Upstream audio request timed out'));
    });
  });
}

function pipeUpstream(
  upstream: IncomingMessage,
  res: Response
): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };

    upstream.once('end', finish);
    upstream.once('error', finish);
    res.once('close', finish);
    res.once('finish', finish);

    upstream.pipe(res);
  });
}

async function proxyRemoteAudio(
  res: Response,
  url: string,
  rangeHeader?: string,
  proxy?: string | null
): Promise<void> {
  const upstream = await openRemoteStream(url, rangeHeader, proxy);
  const status = upstream.statusCode ?? 0;

  if (status >= 400 || status === 0) {
    upstream.destroy();
    throw new Error(`Upstream audio responded with ${status}`);
  }

  const contentType = upstream.headers['content-type'];
  const contentLength = upstream.headers['content-length'];
  const contentRange = upstream.headers['content-range'];

  res.status(status === 206 ? 206 : 200);
  res.setHeader(
    'Content-Type',
    typeof contentType === 'string' ? contentType : 'audio/mp4'
  );
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  if (typeof contentLength === 'string') {
    res.setHeader('Content-Length', contentLength);
  }
  if (typeof contentRange === 'string') {
    res.setHeader('Content-Range', contentRange);
  }

  await pipeUpstream(upstream, res);
}

export function parseRangeHeader(
  rangeHeader: string,
  size: number
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;

  const rawStart = match[1];
  const rawEnd = match[2];
  if (rawStart === '' && rawEnd === '') return null;

  let start: number;
  let end: number;

  if (rawStart === '') {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end < start ||
    size <= 0 ||
    start >= size
  ) {
    return null;
  }

  return { start, end: Math.min(end, size - 1) };
}

export async function streamCachedObject(
  res: Response,
  cached: CachedObject,
  rangeHeader?: string
): Promise<void> {
  const hasRange = typeof rangeHeader === 'string' && rangeHeader.length > 0;
  const range = hasRange ? parseRangeHeader(rangeHeader, cached.size) : null;

  if (hasRange && !range) {
    res.status(416);
    res.setHeader('Content-Range', `bytes */${cached.size}`);
    res.end();
    return;
  }

  const object = await s3Client.send(
    new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: cached.key,
      ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
    })
  );

  const body = object.Body as unknown as NodeJS.ReadableStream | undefined;
  if (!body) {
    throw new Error(`Cached object ${cached.key} has no body`);
  }

  if (range) {
    res.status(206);
    res.setHeader(
      'Content-Range',
      `bytes ${range.start}-${range.end}/${cached.size}`
    );
    res.setHeader('Content-Length', String(range.end - range.start + 1));
  } else {
    res.status(200);
    res.setHeader(
      'Content-Length',
      String(object.ContentLength ?? cached.size)
    );
  }

  res.setHeader(
    'Content-Type',
    object.ContentType || 'audio/mp4'
  );
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=3600');

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };

    body.on('end', finish);
    body.on('error', finish);
    res.once('close', finish);
    res.once('finish', finish);

    body.pipe(res);
  });
}

/** S3 content type must match the real container, not a hardcoded .m4a. */
function contentTypeForFile(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.ogg':
    case '.opus':
      return 'audio/ogg';
    case '.webm':
      return 'audio/webm';
    default:
      return 'audio/mp4';
  }
}

async function performDownload(
  meta: StreamTrackMeta,
  key: string
): Promise<string> {
  const existing = await getCachedObject(meta.artist, meta.title);
  if (existing) return existing.key;

  const channel = await getNetworkChannel();
  const workDir = path.join(os.tmpdir(), 'openmusic-stream');
  await fsp.mkdir(workDir, { recursive: true });

  // SoundCloud first: in RU networks YouTube without a proxy/mitigation is
  // heavily throttled, SoundCloud answers immediately. YouTube stays as backup.
  const attempts = [
    `scsearch1:${searchQuery(meta)}`,
    `ytsearch1:${searchQuery(meta)} Official Audio`,
  ];

  let lastError: unknown = null;
  for (const target of attempts) {
    const base = crypto
      .createHash('sha256')
      .update(`${target}:${buildCacheKey(meta.artist, meta.title)}`)
      .digest('hex')
      .slice(0, 16);
    const template = path.join(workDir, `${base}.%(ext)s`);

    try {
      await runYtDlp(
        [
          '-f',
          'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[acodec=opus]/bestaudio',
          '--no-playlist',
          '--playlist-items', '1',
          '--concurrent-fragments', '4',
          '--no-warnings',
          '--no-progress',
          '--ignore-config',
          '--no-cache-dir',
          '--no-check-certificates',
          '--geo-bypass',
          '--socket-timeout', '10',
          '--match-filter', 'duration > 45 & duration < 600',
          '--extractor-args', 'youtube:player_client=android,web',
          ...proxyArgs(channel.proxy),
          '-o',
          template,
          target,
        ],
        120_000
      );

      const produced = (await fsp.readdir(workDir)).filter((name) =>
        name.startsWith(`${base}.`)
      );
      if (produced.length === 0) {
        throw new Error(`yt-dlp produced no audio file (${target})`);
      }

      const filePath = path.join(workDir, produced[0]);
      const stat = await fsp.stat(filePath);
      if (stat.size === 0) {
        throw new Error('yt-dlp produced an empty audio file');
      }

      await s3Client.send(
        new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: key,
          Body: fs.createReadStream(filePath),
          ContentType: contentTypeForFile(filePath),
          ContentLength: stat.size,
        })
      );

      console.log(`[stream] cached ${key} (${stat.size} bytes)`);
      return key;
    } catch (err) {
      lastError = err;
      console.warn(
        `[stream] download miss for ${searchQuery(meta)} (${target}):`,
        (err as Error)?.message ?? err
      );
    } finally {
      const leftovers = (await fsp.readdir(workDir).catch(() => [] as string[]))
        .filter((name) => name.startsWith(`${base}.`));
      await Promise.all(
        leftovers.map((name) =>
          fsp.unlink(path.join(workDir, name)).catch(() => undefined)
        )
      );
    }
  }

  throw new StreamNotFoundError(
    `Could not cache ${meta.artist} - ${meta.title}: ${
      (lastError as Error)?.message ?? 'unknown error'
    }`
  );
}

const inFlightDownloads = new Map<string, Promise<string>>();

export function cacheTrackToS3(meta: StreamTrackMeta): Promise<string> {
  const key = buildCacheKey(meta.artist, meta.title);
  const active = inFlightDownloads.get(key);
  if (active) return active;

  const task = performDownload(meta, key).finally(() => {
    inFlightDownloads.delete(key);
  });
  inFlightDownloads.set(key, task);
  return task;
}

export function isTrackDownloading(artist: string, title: string): boolean {
  return inFlightDownloads.has(buildCacheKey(artist, title));
}

export async function prefetchTrack(
  meta: StreamTrackMeta
): Promise<string> {
  return cacheTrackToS3(meta);
}

export async function playStreamTrack(
  res: Response,
  meta: StreamTrackMeta,
  rangeHeader?: string
): Promise<'s3' | 'upstream'> {
  const cached = await getCachedObject(meta.artist, meta.title);
  if (cached) {
    await streamCachedObject(res, cached, rangeHeader);
    return 's3';
  }

  const channel = await getNetworkChannel();
  const cacheKey = buildCacheKey(meta.artist, meta.title);
  const remembered = getResolvedUrl(cacheKey);

  if (remembered) {
    try {
      await proxyRemoteAudio(res, remembered, rangeHeader, channel.proxy);
      return 'upstream';
    } catch (err) {
      // The CDN link can expire before our 30 minutes are up — drop it and
      // resolve a fresh one instead of failing the play request.
      resolvedUrlCache.delete(cacheKey);
      console.warn(
        `[stream] remembered url failed for ${searchQuery(meta)}, resolving again:`,
        (err as Error)?.message ?? err
      );
    }
  }

  const directUrl = await resolveFastAudioUrl(meta, channel);
  setResolvedUrl(cacheKey, directUrl);

  void cacheTrackToS3(meta).catch((err) => {
    console.error('[stream] background cache failed:', err);
  });

  await proxyRemoteAudio(res, directUrl, rangeHeader, channel.proxy);
  return 'upstream';
}

export async function saveStreamTrackToLibrary(
  input: SaveStreamTrackInput
): Promise<Track> {
  const meta: StreamTrackMeta = {
    artist: input.artist,
    title: input.title,
    duration: input.duration,
    coverUrl: input.coverUrl,
    album: input.album,
  };

  const key = await cacheTrackToS3(meta);

  const existing = db.tracks
    .findAll()
    .find((track) => track.userId === input.userId && track.s3Key === key);
  if (existing) return existing;

  const track: Track = {
    id: crypto.randomUUID(),
    title: input.title,
    artist: input.artist,
    filename: path.basename(key),
    s3Key: key,
    userId: input.userId,
    createdAt: new Date().toISOString(),
    source: 'catalog',
    duration: input.duration,
    artwork: input.coverUrl ?? null,
    album: input.album,
  };

  db.tracks.create(track);
  return track;
}
