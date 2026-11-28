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
const MP3_FALLBACK_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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
    .replace(/\u0451/g, '\u0435') // ё -> е (Cyrillic only; NFKD handles the rest)
    .replace(/[\u044a\u044c]/g, '') // ъ/ь are silent: "ЕМЪ" must match "ЕМ"
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export function buildCacheKey(artist: string, title: string): string {
  const raw = `${artist ?? ''} - ${title ?? ''}`.trim();
  // Keep Cyrillic/Unicode letters: the old ASCII-only filter turned every
  // RU track name into "" and produced the SHA-256 of an empty string.
  const normalized = normalizeTrackName(raw) || raw || 'unknown track';
  const digest = crypto.createHash('sha256').update(normalized).digest('hex');
  return `${CACHE_PREFIX}/${digest}${CACHE_EXTENSION}`;
}

/** A cache key whose digest is the hash of an empty string is never valid. */
function isBlankCacheKey(key: string): boolean {
  return key.includes(EMPTY_SHA256);
}

/** Direct MP3 fallback downloads are real .mp3 files, so they get their own key. */
function mp3CacheKey(key: string): string {
  return key.replace(/\.[a-z0-9]+$/i, '.mp3');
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
  for (const candidate of [key, mp3CacheKey(key)]) {
    if (isBlankCacheKey(candidate)) continue;
    try {
      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: candidate })
      );
      return { key: candidate, size: head.ContentLength ?? 0 };
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }
  return null;
}

/**
 * Store previews are ~30 seconds (well under ~1 MB). Anything smaller than this
 * is not a full track and must not shadow a real, full-length version.
 */
const MIN_FULL_TRACK_BYTES = 650_000;

function isShortPreview(cached: CachedObject | null | undefined): boolean {
  return !!cached && cached.size > 0 && cached.size < MIN_FULL_TRACK_BYTES;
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
    process.env.YTDLP_PROXY ||
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      ''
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
async function fetchTextFast(
  url: string,
  timeoutMs: number,
  userAgent = SC_UA
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': userAgent,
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

/* ------------------------------------------------------------------ *
 * Direct MP3 fallback (RU-friendly indexes, no yt-dlp)
 * ------------------------------------------------------------------ */

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/** Normalize JSON/HTML escaping so links inside data-musmeta become real URLs. */
function unescapeMp3Markup(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

interface Mp3Candidate {
  url: string;
  artist: string;
  title: string;
}

const MP3_STOPWORDS = new Set([
  'feat', 'ft', 'the', 'and', 'prod', 'remix', 'official', 'audio',
  'video', 'version', 'radio', 'edit', 'lyrics', 'lyric', 'music',
]);

function stripHtmlTags(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function trackTokens(value: string): string[] {
  return foldNumberWords(normalizeTrackName(value))
    .split(' ')
    // Digits are key tokens ("2 armor"), so numeric tokens of any length stay.
    .filter(
      (token) => (token.length >= 2 || /^\d+$/.test(token)) && !MP3_STOPWORDS.has(token)
    );
}

/** Russian number words, so "Один" and "1" score as the same token. */
const RU_NUMBER_WORDS: Record<string, string> = {
  '\u043d\u043e\u043b\u044c': '0',
  '\u043e\u0434\u0438\u043d': '1',
  '\u043e\u0434\u043d\u0430': '1',
  '\u0434\u0432\u0430': '2',
  '\u0434\u0432\u0435': '2',
  '\u0442\u0440\u0438': '3',
  '\u0447\u0435\u0442\u044b\u0440\u0435': '4',
  '\u043f\u044f\u0442\u044c': '5',
  '\u0448\u0435\u0441\u0442\u044c': '6',
  '\u0441\u0435\u043c\u044c': '7',
  '\u0432\u043e\u0441\u0435\u043c\u044c': '8',
  '\u0434\u0435\u0432\u044f\u0442\u044c': '9',
  '\u0434\u0435\u0441\u044f\u0442\u044c': '10',
};

function foldNumberWords(value: string): string {
  return value
    .split(' ')
    .map((token) => RU_NUMBER_WORDS[token] ?? token)
    .join(' ');
}

/**
 * Search-friendly variant: drops the silent hard sign ъ and punctuation noise.
 * The soft sign ь is a real letter on RU indexes — "Любовь" must stay
 * "Любовь", otherwise the index finds nothing.
 */
function cleanSearchQuery(value: string): string {
  return value
    .replace(/\u044a/g, '')
    .replace(/\u0451/g, '\u0435')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Last-resort artist/title guess from an `Artist - Title.mp3` filename. */
function trackMetaFromUrl(url: string): { artist: string; title: string } {
  try {
    const parsed = new URL(url);
    // Download endpoints (sefon `/api/mp3_download.php?file=…`) hide the real
    // filename in the query, the path itself is just `mp3_download.php`.
    const fromQuery =
      parsed.searchParams.get('file') ??
      parsed.searchParams.get('name') ??
      parsed.searchParams.get('n') ??
      '';
    const decoded = decodeURIComponent(fromQuery || parsed.pathname);
    const base = decoded.split('/').filter(Boolean).pop() ?? '';
    const cleaned = base
      .replace(/\.mp3$/i, '')
      .replace(/[_+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const parts = cleaned.split(/\s+-\s+/);
    if (parts.length >= 2 && parts[0] && parts.slice(1).join(' - ')) {
      return { artist: parts[0], title: parts.slice(1).join(' - ') };
    }
    return { artist: '', title: cleaned };
  } catch {
    return { artist: '', title: '' };
  }
}

/** Recover the row artist/title that belongs to an mp3 link on RU indexes. */
function extractItemMeta(chunk: string): { artist: string; title: string } {
  const grab = (pattern: RegExp): string => {
    const matches = [...chunk.matchAll(pattern)];
    if (!matches.length) return '';
    return stripHtmlTags(matches[matches.length - 1][1] ?? '');
  };
  let artist = grab(
    /class\s*=\s*["'][^"']*(?:track|song|item|tune)__artist[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi
  );
  if (!artist) {
    // mp3party stores the performer in a row attribute.
    artist = grab(
      /(?:data-js-artist-name|data-artist|data-author)\s*=\s*["']([^"']{2,160})["']/gi
    );
  }

  let title = grab(
    /class\s*=\s*["'][^"']*(?:track|song|item|tune)__title[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi
  );
  if (!title) {
    // mp3party row attribute ("data-js-song-title").
    title = grab(
      /(?:data-js-song-title|data-song-title|data-title)\s*=\s*["']([^"']{1,240})["']/gi
    );
  }
  if (!title) {
    // sefon.pro rows: <div class="mp3-item-title"><a href="/mp3/…">Artist - Title</a>
    title = grab(
      /class\s*=\s*["'][^"']*(?:mp3|track|song)[_-]?item[_-]*(?:title|name)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi
    );
  }
  if (!title) {
    const attr = grab(/title\s*=\s*["']([^"']{3,240})["']/gi);
    if (attr) title = attr.replace(/^(?:скачать|download|слушать)\s+/i, '');
  }
  if (!artist && title.includes(' - ')) {
    const parts = title.split(/\s+-\s+/);
    if (parts[0] && parts.slice(1).join(' - ')) {
      artist = parts[0];
      title = parts.slice(1).join(' - ');
    }
  }
  return { artist, title };
}

/** Pull direct .mp3 URLs together with their artist/title metadata. */
function extractMp3Candidates(html: string, baseUrl: string): Mp3Candidate[] {
  const decodedHtml = unescapeMp3Markup(html);
  const candidates: Mp3Candidate[] = [];
  const seen = new Set<string>();

  const DOWNLOAD_ENDPOINT_RE = /(?:mp3_download|get_file|dl\.php|\/download\/)/i;
  const normalizeUrl = (raw: string): string | null => {
    const value = unescapeMp3Markup(raw.trim());
    if (!value) return null;
    const isMp3 = /\.mp3(?:[?#]|$)/i.test(value);
    // sefon/mp3party serve audio via `/api/mp3_download.php?...` and similar
    // endpoints instead of a clean `.mp3` path.
    if (!isMp3 && !DOWNLOAD_ENDPOINT_RE.test(value)) return null;
    try {
      const absolute = new URL(value, baseUrl).toString();
      if (!/^https?:/i.test(absolute)) return null;
      if (isMp3) return absolute;
      const parsed = new URL(absolute);
      const named =
        parsed.searchParams.get('file') ??
        parsed.searchParams.get('name') ??
        parsed.searchParams.get('n') ??
        '';
      const slug = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
      // Bare numeric ids (`/download/9068699`) carry no artist/title and can
      // never pass scoreMp3Candidate, so keep them out of the probed list.
      return named || !/^\d+$/.test(slug) ? absolute : null;
    } catch {
      return null;
    }
  };

  const push = (rawUrl: string, artist = '', title = '') => {
    const url = normalizeUrl(rawUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    const fallback = trackMetaFromUrl(url);
    candidates.push({
      url,
      artist: artist.trim() || fallback.artist,
      title: title.trim() || fallback.title,
    });
  };

  // hitmo search rows expose the real artist/title in data-musmeta JSON.
  // Parse the raw markup so the attribute delimiters stay unambiguous, then
  // unescape the JSON payload (&quot;/\\u002f/\\/).
  for (const match of html.matchAll(
    /data-musmeta\s*=\s*(['"])((?:\\.|(?!\1)[\s\S])*)\1/gi
  )) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(unescapeMp3Markup(match[2]));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record.url !== 'string') continue;
    push(
      record.url,
      typeof record.artist === 'string' ? record.artist : '',
      typeof record.title === 'string' ? record.title : ''
    );
  }

  // Mail.ru Music search embeds JSON per row:
  // <script class="data-song" type="text/plain">{"author":…,"name":…,"url":"//moosic…"}</script>
  for (const match of html.matchAll(
    /<script[^>]*class\s*=\s*["'][^"']*\bdata-song\b[^"']*["'][^>]*>([\s\S]*?)<\/script>/gi
  )) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(unescapeMp3Markup(match[1]));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record.url !== 'string') continue;
    const raw = record.url.trim();
    // Protocol-relative audio host: //moosic.my.mail.ru/… -> https://…
    push(
      raw.startsWith('//') ? `https:${raw}` : raw,
      typeof record.author === 'string' ? record.author : '',
      typeof record.name === 'string' ? record.name : ''
    );
  }

  // Plain data-url/href links (muzofond, hitmo fallback rows, mp3party
  // `data-js-url`, sefon download endpoints): look around the link for the
  // artist/title markup of the same result row.
  for (const match of decodedHtml.matchAll(
    /(?:data-url|data-js-url|href)\s*=\s*(["'])([^"']*(?:\.mp3|mp3_download|get_file|dl\.php)[^"']*)\1/gi
  )) {
    const index = match.index ?? 0;
    let meta = extractItemMeta(decodedHtml.slice(Math.max(0, index - 2500), index));
    if (!meta.artist || !meta.title) {
      const next = extractItemMeta(decodedHtml.slice(index, index + 1200));
      meta = { artist: meta.artist || next.artist, title: meta.title || next.title };
    }
    push(match[2], meta.artist, meta.title);
  }

  return candidates.slice(0, 24);
}

/**
 * Score a search result against the wanted track. Requires the wanted title
 * words AND the artist's main token, so "popular tracks" blocks and other
 * artists with a similar title are rejected.
 */
function scoreMp3Candidate(candidate: Mp3Candidate, artist: string, title: string): number {
  const haystack = foldNumberWords(normalizeTrackName(`${candidate.artist} ${candidate.title}`));
  if (!haystack) return -1;

  const titleTokens = trackTokens(title);
  if (!titleTokens.length) return -1;
  const titleHits = titleTokens.filter((token) => haystack.includes(token)).length;
  // Long titles ("Птицу ЕМ Любовь в Один Конец") rarely match word for word:
  // 70% of the significant tokens is enough, short titles must match fully.
  if (titleTokens.length >= 3) {
    if (titleHits / titleTokens.length < 0.7) return -1;
  } else if (titleHits < titleTokens.length) {
    return -1;
  }
  // Every word of a long title matched: the artist may then be spelled
  // differently ("Птицу ЕМ" / "Птицу Емъ" / "Птицу ЕМЪ (Ситников)").
  const fullTitleMatch = titleTokens.length >= 3 && titleHits === titleTokens.length;
  const haystackWords = haystack.split(' ').filter(Boolean);
  const artistTokenMatches = (token: string): boolean => {
    if (haystack.includes(token)) return true;
    if (!fullTitleMatch) return false;
    const stem = token.slice(0, Math.min(4, token.length));
    if (stem.length < 2) return false;
    return haystackWords.some((word) => {
      if (word.startsWith(stem)) return true;
      const wordStem = word.slice(0, Math.min(4, word.length));
      return wordStem.length >= 2 && stem.startsWith(wordStem);
    });
  };

  const artistTokens = trackTokens(artist);
  let artistHits = 0;
  if (artistTokens.length) {
    const mainToken = artistTokens.reduce((a, b) => (b.length > a.length ? b : a));
    if (!haystack.includes(mainToken) && !(fullTitleMatch && artistTokenMatches(mainToken))) {
      return -1;
    }
    artistHits = artistTokens.filter(artistTokenMatches).length;
    if (artistHits === 0) return -1;
  }

  let score = titleHits / titleTokens.length;
  if (artistTokens.length) score += artistHits / artistTokens.length;
  const candidateTitle = normalizeTrackName(candidate.title);
  if (candidateTitle && candidateTitle === normalizeTrackName(title)) score += 1;
  const candidateArtist = normalizeTrackName(candidate.artist);
  const candidateArtistMatches = (token: string): boolean => {
    if (candidateArtist.includes(token)) return true;
    if (!fullTitleMatch || token.length < 2) return false;
    const stem = token.slice(0, Math.min(4, token.length));
    return candidateArtist.split(' ').some((word) => word.startsWith(stem));
  };
  if (
    candidateArtist &&
    artistTokens.length &&
    artistTokens.every(candidateArtistMatches)
  ) {
    score += 0.5;
  }
  return score;
}

async function probeMp3Url(url: string): Promise<boolean> {
  const attempt = async (method: 'HEAD' | 'GET'): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(url, {
        method,
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'User-Agent': MP3_FALLBACK_UA,
          Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.8',
          ...(method === 'GET' ? { Range: 'bytes=0-1023' } : {}),
        },
      });
      if (response.status !== 200 && response.status !== 206) return false;
      if (/text\/html/i.test(response.headers.get('content-type') ?? '')) return false;
      if (method === 'GET' && response.body) {
        await response.body.cancel().catch(() => undefined);
      }
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  return (await attempt('HEAD')) || attempt('GET');
}

const MP3_FALLBACK_SOURCES: Array<(query: string) => string> = [
  (query) => `https://rus.hitmotop.com/search?q=${encodeURIComponent(query)}`,
  (query) => `https://muzofond.fm/search/${encodeURIComponent(query)}`,
  // Underground/indie catalogue still reachable in RF: mp3party serves
  // `dl2.mp3party.net/*.mp3`. sefon.pro is dead (fetch failed) and removed.
  (query) => `https://mp3party.net/search?q=${encodeURIComponent(query)}`,
  // Mail.ru Music: rows carry `//moosic.my.mail.ru/...` direct audio links.
  (query) => `https://my.mail.ru/music/search/${encodeURIComponent(query)}`,
];

const MAILRU_VIDEO_SEARCH = (query: string) =>
  `https://my.mail.ru/cgi-bin/my/ajax?ajax_call=1&func_name=video.search&arg_query=${encodeURIComponent(query)}`;

/** Mail.ru returns JSON/JSONP with escaped page URLs; keep only video pages. */
function extractMailRuVideoPages(payload: string): string[] {
  const decoded = payload
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&quot;/gi, '"');
  const pages = new Set<string>();
  for (const match of decoded.matchAll(/https?:\/\/my\.mail\.ru\/[^"'\s<>\\]+/gi)) {
    const page = match[0].replace(/[),.;]+$/, '');
    if (!/\/video\//i.test(page)) continue;
    pages.add(page.replace(/^http:/i, 'https:'));
    if (pages.size >= 4) break;
  }
  return [...pages];
}

/** yt-dlp supports my.mail.ru without geo blocks, so its video audio plays in RF. */
async function searchMailRuVideo(query: string): Promise<string | null> {
  const payload = await fetchTextFast(MAILRU_VIDEO_SEARCH(query), 8_000, MP3_FALLBACK_UA);
  for (const page of extractMailRuVideoPages(payload)) {
    try {
      const stdout = await runYtDlp([
        '--no-playlist',
        '--no-warnings',
        '--ignore-config',
        '--no-cache-dir',
        '--no-check-certificates',
        '--geo-bypass',
        '--socket-timeout', '8',
        '-f', 'bestaudio/best',
        '-g',
        page,
      ], 15_000);
      const url = extractDirectUrl(stdout);
      if (url) return url;
    } catch {
      /* try the next video page */
    }
  }
  return null;
}

/** Common yt-dlp args for RU video platforms (Rutube / OK.ru / Mail.ru). */
const RU_VIDEO_YTDLP_ARGS = [
  '--no-playlist',
  '--no-warnings',
  '--ignore-config',
  '--no-cache-dir',
  '--no-check-certificates',
  '--geo-bypass',
  '--socket-timeout', '8',
  '-f', 'bestaudio/best',
  '-g',
];

type RuVideoCandidate = { url: string; artist: string; title: string; duration: number };

/** Rutube public search API: full-length videos, not 30 s catalogue previews. */
function parseRutubeCandidates(payload: string): RuVideoCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return [];
  }
  const root = parsed as Record<string, unknown>;
  const rows = Array.isArray(root.results)
    ? root.results
    : Array.isArray(root.data)
      ? root.data
      : [];
  const candidates: RuVideoCandidate[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const author = record.author && typeof record.author === 'object'
      ? (record.author as Record<string, unknown>).name
      : record.author_name;
    const id = typeof record.id === 'string' ? record.id : '';
    const url =
      typeof record.video_url === 'string' && /^https?:/i.test(record.video_url)
        ? record.video_url
        : id
          ? `https://rutube.ru/video/${id}/`
          : '';
    if (!url) continue;
    const rawDuration = Number(record.duration);
    candidates.push({
      url,
      artist: typeof author === 'string' ? author : '',
      title: typeof record.title === 'string' ? record.title : '',
      duration: Number.isFinite(rawDuration) ? rawDuration : 0,
    });
  }
  return candidates;
}

/** Full track from Rutube; rejects clips (<= 60 s) and unrelated results. */
async function searchRutubeAudio(
  query: string,
  artist: string,
  title: string
): Promise<string | null> {
  const endpoint =
    `https://rutube.ru/api/search/video/?query=${encodeURIComponent(query)}&page=1`;
  const payload = await fetchTextFast(endpoint, 8_000, MP3_FALLBACK_UA);
  const ranked = parseRutubeCandidates(payload)
    // duration 0 = API omitted the field; let yt-dlp decide instead of dropping.
    .filter((candidate) => candidate.duration === 0 || candidate.duration > 60)
    .map((candidate) => ({
      candidate,
      score: scoreMp3Candidate(candidate, artist, title),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  for (const { candidate } of ranked) {
    try {
      const stdout = await runYtDlp([...RU_VIDEO_YTDLP_ARGS, candidate.url], 15_000);
      const url = extractDirectUrl(stdout);
      if (url) return url;
    } catch {
      /* try the next Rutube video */
    }
  }
  return null;
}

/** OK.ru video search: scrape page links, then resolve the audio with yt-dlp. */
function extractOkRuVideoPages(payload: string): string[] {
  const pages = new Set<string>();
  const decoded = payload.replace(/\\\//g, '/').replace(/&quot;/gi, '"');
  for (const match of decoded.matchAll(/(?:https?:)?\/\/(?:www\.)?ok\.ru\/video\/(\d+)/gi)) {
    pages.add(`https://ok.ru/video/${match[1]}`);
    if (pages.size >= 4) break;
  }
  return [...pages];
}

async function searchOkRuAudio(query: string): Promise<string | null> {
  const html = await fetchTextFast(
    `https://ok.ru/video/search?q=${encodeURIComponent(query)}`,
    8_000,
    MP3_FALLBACK_UA
  );
  for (const page of extractOkRuVideoPages(html)) {
    try {
      const stdout = await runYtDlp([...RU_VIDEO_YTDLP_ARGS, page], 15_000);
      const url = extractDirectUrl(stdout);
      if (url) return url;
    } catch {
      /* try the next OK.ru video */
    }
  }
  return null;
}

type PreviewCandidate = { url: string; artist: string; title: string };

function parsePreviewPayload(payload: string): PreviewCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const root = parsed as Record<string, unknown>;
  const candidates: PreviewCandidate[] = [];
  const push = (url: unknown, artist: unknown, title: unknown) => {
    if (typeof url !== 'string' || !/^https?:/i.test(url)) return;
    candidates.push({
      url,
      artist: typeof artist === 'string' ? artist : '',
      title: typeof title === 'string' ? title : '',
    });
  };

  if (Array.isArray(root.data)) {
    for (const item of root.data) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const artist =
        record.artist && typeof record.artist === 'object'
          ? (record.artist as Record<string, unknown>).name
          : '';
      push(record.preview, artist, record.title);
    }
  }
  if (Array.isArray(root.results)) {
    for (const item of root.results) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      push(record.previewUrl, record.artistName, record.trackName);
    }
  }
  return candidates.slice(0, 6);
}

/** Deezer/iTunes previews: a rare track still plays (30 s) instead of failing. */
async function searchPreviewFallback(
  query: string,
  artist: string,
  title: string
): Promise<string | null> {
  if (!query.trim()) return null;
  const endpoints = [
    `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=3`,
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&limit=3`,
  ];

  for (const endpoint of endpoints) {
    try {
      const payload = await fetchTextFast(endpoint, 6_000, MP3_FALLBACK_UA);
      const candidates = parsePreviewPayload(payload);
      const ranked = candidates
        .map((candidate) => ({
          candidate,
          score: scoreMp3Candidate(candidate, artist, title),
        }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);

      for (const { candidate } of ranked) {
        if (await probeMp3Url(candidate.url)) return candidate.url;
      }
      // Spelling often differs in catalogues: fall back to the top preview.
      for (const candidate of candidates.slice(0, 2)) {
        if (await probeMp3Url(candidate.url)) return candidate.url;
      }
    } catch {
      /* try the next API */
    }
  }
  return null;
}

/** Last-resort search over RU MP3 indexes when SoundCloud/YouTube are blocked. */
async function searchDirectMp3Fallback(artist: string, title: string): Promise<string> {
  const wantedArtist = artist.replace(/\s+/g, ' ').trim();
  const wantedTitle = title.replace(/\s+/g, ' ').trim();
  const fullQuery = `${wantedArtist} ${wantedTitle}`.replace(/\s+/g, ' ').trim();
  const queries = fullQuery ? [fullQuery] : [];
  // Never search by title alone while we know the artist: popular one-word
  // titles would otherwise surface a completely different performer.
  if (!wantedArtist && wantedTitle) queries.push(wantedTitle);

  const failures: string[] = [];
  // Second pass: drop the silent ъ and symbol noise when the exact query finds
  // nothing ("Птицу ЕМЪ Любовь в 1 Конец" -> "Птицу ЕМ Любовь в 1 Конец").
  // The soft sign is kept: "Любовь" is what the indexes actually store.
  const cleanQueries = queries
    .map((query) => cleanSearchQuery(query))
    .filter((query) => query.length > 0 && !queries.includes(query));

  // Third pass: reversed word order ("Title Artist"), for indexes that index
  // the blob differently than the artist-first query we build by default.
  const reversedQueries =
    wantedArtist && wantedTitle
      ? [`${wantedTitle} ${wantedArtist}`.replace(/\s+/g, ' ').trim()]
      : [];
  const cleanReversedQueries = reversedQueries
    .map((query) => cleanSearchQuery(query))
    .filter(
      (query) =>
        query.length > 0
        && !queries.includes(query)
        && !cleanQueries.includes(query)
        && !reversedQueries.includes(query)
    );

  const runQueries = async (list: string[]): Promise<string | null> => {
    for (const query of list) {
      for (const buildUrl of MP3_FALLBACK_SOURCES) {
        const pageUrl = buildUrl(query);
        let host = pageUrl;
        try {
          host = new URL(pageUrl).host;
        } catch {
          /* keep the raw url for the message */
        }

        try {
          const html = await fetchTextFast(pageUrl, 8_000, MP3_FALLBACK_UA);
          const ranked = extractMp3Candidates(html, pageUrl)
            .map((candidate) => ({
              candidate,
              score: scoreMp3Candidate(candidate, wantedArtist, wantedTitle),
            }))
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 6);

          if (!ranked.length) {
            failures.push(`${host} (${query}): no matching track`);
            continue;
          }
          for (const { candidate } of ranked) {
            if (await probeMp3Url(candidate.url)) return candidate.url;
          }
          failures.push(`${host} (${query}): matching links unreachable`);
        } catch (err) {
          failures.push(`${host} (${query}): ${(err as Error)?.message ?? 'request failed'}`);
        }
      }
    }
    return null;
  };

  const exact = await runQueries(queries);
  if (exact) return exact;
  const cleaned = await runQueries(cleanQueries);
  if (cleaned) return cleaned;
  const reversed = await runQueries(reversedQueries);
  if (reversed) return reversed;
  const cleanedReversed = await runQueries(cleanReversedQueries);
  if (cleanedReversed) return cleanedReversed;

  // MP3 indexes are empty: try full-length RU video platforms (Rutube, OK.ru,
  // Mail.ru) and only then verified 30 s Deezer/iTunes previews as a last resort.
  const openWebQueries = [
    ...new Set([...queries, ...cleanQueries, ...reversedQueries, ...cleanReversedQueries]),
  ].filter((query) => query.length > 0);

  for (const query of openWebQueries.slice(0, 2)) {
    // Full-length versions first: Rutube -> OK.ru. Both are reachable in RF
    // and yt-dlp can extract their audio, so rare tracks are no longer cut to
    // a 30 s preview.
    try {
      const rutubeUrl = await searchRutubeAudio(query, wantedArtist, wantedTitle);
      if (rutubeUrl) return rutubeUrl;
      failures.push(`rutube (${query}): no matching full track`);
    } catch (err) {
      failures.push(`rutube (${query}): ${(err as Error)?.message ?? 'request failed'}`);
    }

    try {
      const okRuUrl = await searchOkRuAudio(query);
      if (okRuUrl) return okRuUrl;
      failures.push(`ok.ru video (${query}): no playable stream`);
    } catch (err) {
      failures.push(`ok.ru video (${query}): ${(err as Error)?.message ?? 'request failed'}`);
    }

    try {
      const mailRuUrl = await searchMailRuVideo(query);
      if (mailRuUrl) return mailRuUrl;
      failures.push(`my.mail.ru video (${query}): no playable stream`);
    } catch (err) {
      failures.push(
        `my.mail.ru video (${query}): ${(err as Error)?.message ?? 'request failed'}`
      );
    }
  }

  const preview = await searchPreviewFallback(
    fullQuery || wantedTitle,
    wantedArtist,
    wantedTitle
  );
  if (preview) return preview;
  failures.push('deezer/itunes previews: no matching preview');

  throw new Error(`direct mp3 fallback failed (${failures.join('; ') || 'no sources'})`);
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

  // Direct (no proxy) networks are usually RU, where YouTube/SoundCloud are
  // blocked and every yt-dlp attempt burns ~10s on timeouts. Ask the MP3
  // indexes first so playback starts in under a second.
  let directReason: string | undefined;
  if (!proxy) {
    try {
      return await searchDirectMp3Fallback(meta.artist, meta.title);
    } catch (err) {
      directReason = (err as Error)?.message ?? String(err);
      console.warn(
        `[stream] direct mp3 first attempt missed for ${query}, falling back to yt-dlp: ${directReason}`
      );
    }
  }

  const runSearch = (target: string, timeoutMs: number): Promise<string> =>
    runYtDlp([...ytDlpSearchArgs(proxy), target], timeoutMs).then((stdout) => {
      const url = extractDirectUrl(stdout);
      if (!url) throw new Error(`yt-dlp returned no url (${target})`);
      return url;
    });

  const candidates: Array<Promise<string>> = [
    resolveSoundCloudNative(meta),
    runSearch(`scsearch1:${query}`, 10_000),
  ];
  // With a proxy YouTube is worth launching immediately. Without one it gets a
  // longer leash so a throttled connection can still finish, but it never blocks
  // the direct MP3 fallback below.
  candidates.push(runSearch(`ytsearch1:${query} Official Audio`, 12_000));

  try {
    return await Promise.any(candidates);
  } catch (err) {
    const reason =
      err instanceof AggregateError && err.errors.length
        ? err.errors.map((item) => (item as Error)?.message).filter(Boolean).join('; ')
        : (err as Error)?.message;

    // RU networks: YouTube/SoundCloud yt-dlp paths often die with
    // ConnectionResetError(10054) or timeouts. Try the direct MP3 indexes,
    // but only when the network uses a proxy — without one they already ran first.
    if (!proxy) {
      throw new StreamNotFoundError(
        `No playable source for ${meta.artist} - ${meta.title}: ${
          reason || 'unknown error'
        }; ${directReason || 'direct mp3 fallback failed'}`
      );
    }

    try {
      return await searchDirectMp3Fallback(meta.artist, meta.title);
    } catch (fallbackErr) {
      const fallbackReason =
        (fallbackErr as Error)?.message ?? 'direct mp3 fallback failed';
      throw new StreamNotFoundError(
        `No playable source for ${meta.artist} - ${meta.title}: ${
          reason || 'unknown error'
        }; ${fallbackReason}`
      );
    }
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

async function cacheDirectMp3(meta: StreamTrackMeta, key: string): Promise<string> {
  const directUrl = await searchDirectMp3Fallback(meta.artist, meta.title);
  const response = await fetch(directUrl, {
    redirect: 'follow',
    headers: {
      'User-Agent': MP3_FALLBACK_UA,
      Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.8',
    },
  });
  if (!response.ok) throw new Error(`direct mp3 HTTP ${response.status}`);
  if (/text\/html/i.test(response.headers.get('content-type') ?? '')) {
    throw new Error('direct mp3 returned an HTML page');
  }
  const declaredSize = Number(response.headers.get('content-length') ?? 0);
  if (declaredSize > 64 * 1024 * 1024) throw new Error('direct mp3 is too large');

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new Error('direct mp3 is empty');

  const mp3Key = mp3CacheKey(key);
  await s3Client.send(
    new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: mp3Key,
      Body: buffer,
      ContentType: 'audio/mpeg',
      ContentLength: buffer.length,
    })
  );

  console.log(`[stream] cached ${mp3Key} (${buffer.length} bytes, direct mp3 fallback)`);
  return mp3Key;
}

async function performDownload(
  meta: StreamTrackMeta,
  key: string,
  force = false
): Promise<string> {
  const existing = await getCachedObject(meta.artist, meta.title);
  // A short preview is not a valid cache hit when we are looking for the full track.
  if (existing && !(force && isShortPreview(existing))) return existing.key;

  const channel = await getNetworkChannel();
  const workDir = path.join(os.tmpdir(), 'openmusic-stream');
  await fsp.mkdir(workDir, { recursive: true });

  let lastError: unknown = null;
  let directTried = false;

  // Without a proxy we are most likely in RU: yt-dlp paths stall/block, so the
  // direct MP3 index answers first and the track starts almost instantly.
  if (!channel.proxy) {
    directTried = true;
    try {
      return await cacheDirectMp3(meta, key);
    } catch (err) {
      lastError = err;
      console.warn(
        `[stream] direct mp3 first attempt missed for ${searchQuery(meta)}:`,
        (err as Error)?.message ?? err
      );
    }
  }

  // SoundCloud first: with a proxy configured, YouTube is reachable and
  // SoundCloud answers immediately. YouTube stays as backup.
  const attempts = [
    `scsearch1:${searchQuery(meta)}`,
    `ytsearch1:${searchQuery(meta)} Official Audio`,
  ];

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

  // Last resort for RU networks: cache a direct MP3 from the web indexes when
  // both SoundCloud and YouTube yt-dlp downloads failed (only when the direct
  // attempt has not already run first).
  if (!directTried) {
    try {
      return await cacheDirectMp3(meta, key);
    } catch (err) {
      lastError = err;
      console.warn(
        `[stream] direct mp3 fallback miss for ${searchQuery(meta)}:`,
        (err as Error)?.message ?? err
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

export function cacheTrackToS3(meta: StreamTrackMeta, force = false): Promise<string> {
  const key = buildCacheKey(meta.artist, meta.title);
  const active = inFlightDownloads.get(key);
  if (active) return active;

  const task = performDownload(meta, key, force).finally(() => {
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
  let cached = await getCachedObject(meta.artist, meta.title);
  const shortPreview = isShortPreview(cached) ? cached : null;

  if (cached && !shortPreview) {
    await streamCachedObject(res, cached, rangeHeader);
    return 's3';
  }

  if (shortPreview) {
    // Never treat a ~30 s store preview as the final cache entry: look for the
    // full track in the background and let the upstream (full) audio play now.
    console.warn(
      `[stream] short preview cache for ${searchQuery(meta)} (${shortPreview.size} bytes), upgrading`
    );
    void cacheTrackToS3(meta, true).catch((err) => {
      console.warn(
        `[stream] full-track upgrade missed for ${searchQuery(meta)}:`,
        (err as Error)?.message ?? err
      );
    });
    cached = null;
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

  let directUrl: string;
  try {
    directUrl = await resolveFastAudioUrl(meta, channel);
  } catch (err) {
    // Full version unavailable: only now fall back to the short preview.
    if (shortPreview) {
      await streamCachedObject(res, shortPreview, rangeHeader);
      return 's3';
    }
    throw err;
  }
  setResolvedUrl(cacheKey, directUrl);

  void cacheTrackToS3(meta, !!shortPreview).catch((err) => {
    console.error('[stream] background cache failed:', err);
  });

  try {
    await proxyRemoteAudio(res, directUrl, rangeHeader, channel.proxy);
  } catch (err) {
    if (shortPreview && !res.headersSent) {
      await streamCachedObject(res, shortPreview, rangeHeader);
      return 's3';
    }
    throw err;
  }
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
