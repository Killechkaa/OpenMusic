import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import dns from 'dns';
import path from 'path';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from './s3.js';
import { db } from './db.js';
import { authenticateToken, AuthRequest } from './authMiddleware.js';
import { ensureYtDlpBinary, createYtDlp } from './ytdlp.js';
import { resolveNetworkChannel, networkArgs, searchCandidates, shortError } from './downloader.js';
import { audioContentType, checkAudioMagicBytes } from './audio.js';
import { searchTracks, StreamTrack } from './metadataService.js';
import { buildCacheKey, cacheTrackToS3 } from './streamService.js';
import { parseTrackLines } from './textParse.js';

const router = Router();
export const progressRouter = Router();

/** Hosts that yt-dlp can open and download from directly. */
const DEFAULT_DIRECT_HOSTS = [
  'youtube.com',
  'music.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'soundcloud.com',
  'on.soundcloud.com',
  'bandcamp.com',
  'vk.com',
  'vk.ru',
  'mixcloud.com',
];

const directHosts = (
  process.env.YTDLP_DIRECT_HOSTS ||
  process.env.YTDLP_ALLOWED_HOSTS ||
  DEFAULT_DIRECT_HOSTS.join(',')
).split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);

const tempDir = path.resolve(
  process.env.IMPORT_TEMP_DIR || path.join(process.cwd(), 'backend', 'temp')
);
const MAX_PLAYLIST_TRACKS = Math.min(
  Math.max(Number(process.env.IMPORT_MAX_PLAYLIST_TRACKS) || 250, 1),
  250
);

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_FETCH_TIMEOUT_MS = 5_000;
const MAX_PAGE_BYTES = 2_000_000;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

const TITLE_FIRST_PROVIDERS = new Set(['spotify', 'apple', 'deezer']);
const ARTIST_FIRST_PROVIDERS = new Set(['yandex', 'vk', 'bandcamp', 'mixcloud']);

// Dedicated limiter, keyed by authenticated user rather than by shared IP.
// The global /api limiter still applies on top of this one.
const importLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.IMPORT_RATE_LIMIT || 5),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthRequest).user?.userId || req.ip || 'unknown',
  message: { error: 'Слишком много запросов на импорт. Попробуйте позже.' },
});

export interface TrackInfo {
  title: string;
  artist: string;
  /** Duration in seconds. */
  duration?: number;
  artwork?: string;
  album?: string;
}

interface WorkItem {
  target: string;
  sourceUrl?: string;
  hint?: TrackInfo;
  metadata?: any;
}

interface ImportPlan {
  items: WorkItem[];
  playlistTitle?: string;
  /** `list` marks a pasted multi-line track list rather than a service collection. */
  kind?: 'list';
}

interface ImportJob {
  id: string;
  userId: string;
  status: 'running' | 'done' | 'error';
  stage: 'meta' | 'download';
  current: number;
  total: number;
  message: string;
  tracks: any[];
  playlist?: any;
  failed: number;
  error?: string;
  errorCode?: YandexErrorCode;
  createdAt: number;
}

const jobs = new Map<string, ImportJob>();
const JOB_TTL_MS = 40 * 60 * 1000;

class InvalidTargetError extends Error {
  status = 400;
}

type YandexErrorCode = 'YANDEX_AUTH_REQUIRED' | 'YANDEX_CAPTCHA' | 'YANDEX_HTTP_ERROR';

class MetadataError extends Error {
  status = 422;
  errorCode?: YandexErrorCode;

  constructor(message: string, errorCode?: YandexErrorCode) {
    super(message);
    this.errorCode = errorCode;
  }
}

function yandexErrorForStatus(status: number): YandexErrorCode {
  return status === 401 || status === 403 || status === 404
    ? 'YANDEX_AUTH_REQUIRED'
    : 'YANDEX_HTTP_ERROR';
}

function looksLikeCaptcha(body: string): boolean {
  return /showcaptcha|smartcaptcha|captcha-page|"captcha"/i.test(body.slice(0, 8000));
}

function cleanText(value: unknown, fallback: string, maxLength = 180): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, maxLength) : fallback;
}

function withTimeout(timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

function publicError(err: any): string {
  if (err?.name === 'AbortError' || /aborted/i.test(err?.message || '')) {
    return 'Импорт превысил время ожидания';
  }
  const firstLine = String(err?.message || err).split('\n')[0].trim();
  return firstLine.slice(0, 240) || 'Не удалось импортировать трек';
}

function setProgress(job: ImportJob, patch: Partial<ImportJob>) {
  Object.assign(job, patch);
}

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) jobs.delete(id);
  }
}

// ---------------------------------------------------------------------------
// SSRF protection
// ---------------------------------------------------------------------------

export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return true;
    if (ip.startsWith('::ffff:')) return isPrivateIp(ip.slice(7));
    return false;
  }

  return true;
}

async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InvalidTargetError('Поддерживаются только HTTP(S)-ссылки');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new InvalidTargetError('Ссылка ведёт на локальный адрес');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new InvalidTargetError('Ссылка ведёт на приватный IP-адрес');
    }
    return;
  }

  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new InvalidTargetError('Не удалось проверить адрес ссылки');
  }

  if (!addresses.length || addresses.some((entry) => isPrivateIp(entry.address))) {
    throw new InvalidTargetError('Ссылка ведёт на приватный IP-адрес');
  }
}

/** Fetch with a browser UA, a hard 5s timeout, and SSRF re-validation per hop. */
async function fetchTextSafe(
  url: URL,
  accept: string,
  cookies = '',
  acceptLanguage = 'ru,en;q=0.9',
  userAgent = BROWSER_UA
): Promise<string> {
  let current = new URL(url.toString());
  const isYandex = /(^|\.)yandex\.(ru|com|net|by|kz)$/i.test(current.hostname);

  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicUrl(current);
    const timer = withTimeout(PAGE_FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(current, {
        redirect: 'manual',
        headers: {
          'User-Agent': userAgent,
          'Accept': accept,
          'Accept-Language': acceptLanguage,
          ...(cookies && isYandex ? { 'Cookie': cookies } : {}),
        },
        signal: timer.signal,
      });

      if (REDIRECT_CODES.has(res.status)) {
        const location = res.headers.get('location');
        if (!location) throw new MetadataError('Ссылка перенаправляет без адреса');
        current = new URL(location, current);
        continue;
      }

      if (!res.ok) {
        throw new MetadataError(
          `Не удалось открыть страницу (HTTP ${res.status})`,
          isYandex ? yandexErrorForStatus(res.status) : undefined
        );
      }

      const declaredLength = Number(res.headers.get('content-length') || 0);
      if (declaredLength > MAX_PAGE_BYTES) {
        throw new MetadataError('Страница слишком большая');
      }

      const text = await res.text();
      if (text.length > MAX_PAGE_BYTES) {
        throw new MetadataError('Страница слишком большая');
      }
      return text;
    } catch (err) {
      if (err instanceof MetadataError || err instanceof InvalidTargetError) throw err;
      if ((err as any)?.name === 'AbortError') {
        throw new MetadataError('Не удалось получить метаданные за 5 секунд');
      }
      throw new MetadataError('Не удалось получить метаданные трека');
    } finally {
      timer.clear();
    }
  }

  throw new MetadataError('Слишком много перенаправлений');
}

// ---------------------------------------------------------------------------
// Public-page metadata extraction
// ---------------------------------------------------------------------------

function decodeHtml(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function cleanMetaText(value: unknown): string {
  if (typeof value !== 'string') return '';
  let result = decodeHtml(value).replace(/\s+/g, ' ').trim();

  result = result.replace(/^(?:слушайте|слушать|listen to|play)\s+/i, '');
  result = result.replace(/^(?:песню|трек|song|track)\s+/i, '');
  result = result.replace(/\s+-\s+(?:song and lyrics|lyrics|текст песни|песня и текст)\b.*$/i, '');
  result = result.replace(
    /\s+(?:on|в)\s+(Spotify|Apple Music|Deezer|SoundCloud|Bandcamp|Mixcloud|YouTube|Яндекс Музыка)\b.*$/i,
    ''
  );
  result = result.replace(
    /\s*[|•·—–]\s*(Spotify|Apple Music|Deezer|SoundCloud|Bandcamp|Mixcloud|YouTube|VK|Яндекс Музыка|Музыка|Трек|Песня|Аудио)\b.*$/i,
    ''
  );
  result = result.replace(/\s+(?:онлайн|здесь|бесплатно|слушайте|слушать|прослушать|скачать|музыка)(?:\s.*)?$/i, '');
  result = result.replace(/[\s—–-]+$/g, '');
  result = result.replace(/^[«"“']+|[»"”']+$/g, '').trim();

  return result.slice(0, 180);
}

function readMeta(html: string, keys: string[]): string {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const beforeContent = new RegExp(
      `<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*\\bcontent\\s*=\\s*["']([^"']*)["']`,
      'i'
    );
    const afterContent = new RegExp(
      `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*\\b(?:property|name)\\s*=\\s*["']${escaped}["']`,
      'i'
    );
    const match = html.match(beforeContent) || html.match(afterContent);
    if (match?.[1]) return decodeHtml(match[1]);
  }
  return '';
}

function readTitleTag(html: string): string {
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1] ? decodeHtml(match[1]) : '';
}

function pairFromText(text: string): TrackInfo | null {
  const patterns = [
    /(?:песню|трек)\s+(.+?)\s+(?:исполнителя|от)\s+([^.?!|]+)/i,
    /(?:слушайте|слушать)\s+(.+?)\s+(?:исполнителя|от)\s+([^.?!|]+)/i,
    /\b(?:listen to|play)\s+(.+?)\s+(?:by|от|исполнителя)\s+([^.?!|]+)/i,
    /\b(.+?)\s+by\s+([^.?!|]+)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const title = cleanMetaText(match[1]);
    const artist = cleanMetaText(match[2]);
    if (title && artist) return { title, artist };
  }
  return null;
}

/** Yandex-style descriptions: "VILLIAN • Красивое Зло • 2026". */
function artistFromSegments(description: string): string {
  const parts = description
    .split(/\s*[•·|]\s*/)
    .map((part) => cleanMetaText(part))
    .filter(Boolean);
  const artist = parts.find(
    (part) => !/^\d{4}$/.test(part) && !/^(альбом|плейлист|сборник|album|playlist|микс|mix|сингл|single)\b/i.test(part)
  );
  return artist || '';
}

/** Extract the clean title/artist from an oEmbed response or a service HTML page. */
export function parseTrackInfo(html: string, provider = ''): TrackInfo | null {
  const ogTitle = readMeta(html, ['og:title', 'twitter:title', 'title']);
  const ogDescription = readMeta(html, ['og:description', 'description', 'twitter:description']);
  const titleTag = readTitleTag(html);

  const fromDescription = pairFromText(ogDescription);
  if (fromDescription) return fromDescription;

  for (const raw of [ogTitle, titleTag]) {
    const cleaned = cleanMetaText(raw);
    if (!cleaned) continue;

    const byMatch = cleaned.match(/^(.+?)\s+by\s+(.+)$/i);
    if (byMatch) {
      const title = cleanMetaText(byMatch[1]);
      const artist = cleanMetaText(byMatch[2]);
      if (title && artist) return { title, artist };
    }

    const parts = cleaned.split(/\s+(?:-|–|—|~)\s+/).map(cleanMetaText).filter(Boolean);
    if (parts.length >= 2) {
      const artistFirst = TITLE_FIRST_PROVIDERS.has(provider)
        ? false
        : ARTIST_FIRST_PROVIDERS.has(provider) || provider === '';
      return artistFirst
        ? { title: parts[1], artist: parts[0] }
        : { title: parts[0], artist: parts[1] };
    }
    if (parts.length === 1) {
      return {
        title: parts[0],
        artist: artistFromSegments(ogDescription) || 'Неизвестный исполнитель',
      };
    }
  }

  return null;
}

function decodeJsonString(raw: string): string {
  try {
    const value = JSON.parse(`"${raw}"`);
    return cleanMetaText(typeof value === 'string' ? value : raw);
  } catch {
    return cleanMetaText(raw);
  }
}

function jsonLdArtists(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return cleanMetaText(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const name = jsonLdArtists(item);
      if (name) return name;
    }
    return '';
  }
  if (typeof value === 'object') return cleanMetaText(value.name || '');
  return '';
}

/**
 * Albums and playlists on Yandex, Apple and Deezer ship a schema.org JSON-LD
 * block with the real track list. It is far more reliable than scraping the
 * app state, so read it first.
 */
function extractTracksFromJsonLd(html: string, fallbackArtist: string, limit: number): TrackInfo[] {
  const found: TrackInfo[] = [];
  const seen = new Set<string>();
  const blocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];

  for (const block of blocks) {
    let parsed: any;
    try {
      parsed = JSON.parse(block[1].replace(/\\u002F/gi, '/').trim());
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed) ? parsed : [parsed];

    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const albumArtist = jsonLdArtists(node.byArtist || node.author) || fallbackArtist;
      const list = Array.isArray(node.tracks)
        ? node.tracks
        : Array.isArray(node.itemListElement)
          ? node.itemListElement.map((entry: any) => entry?.item || entry)
          : [];

      for (const track of list) {
        if (!track || typeof track !== 'object') continue;
        const title = cleanMetaText(track.name || track.title || '');
        if (!title) continue;
        const artist = jsonLdArtists(track.byArtist || track.author) || albumArtist;
        const key = `${artist}::${title}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ title, artist: artist || 'Неизвестный исполнитель' });
        if (found.length >= limit) return found;
      }
    }
  }

  return found;
}

/** Best-effort extraction of real track names from a service's embedded JSON. */
function extractTrackListFromHtml(html: string, fallbackArtist: string, limit: number): TrackInfo[] {
  const found: TrackInfo[] = [];
  const seen = new Set<string>();

  const add = (title: string, artist: string) => {
    const cleanTitle = cleanMetaText(title);
    const cleanArtist = cleanMetaText(artist) || fallbackArtist;
    if (!cleanTitle || !cleanArtist) return;
    if (/^(spotify|apple music|deezer|soundcloud|bandcamp|mixcloud|youtube|яндекс музыка|музыка)$/i.test(cleanTitle)) return;
    if (/^плейлист\b/i.test(cleanTitle)) return;
    const key = `${cleanArtist}::${cleanTitle}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ title: cleanTitle, artist: cleanArtist });
  };

  const patterns = [
    /"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,700}?"(?:artist|artistName)"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi,
    /"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,700}?"artists"\s*:\s*\[\s*\{[^\]]{0,200}?"name"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi,
    /"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,700}?"artists"\s*:\s*\[\s*"((?:\\.|[^"\\]){2,180})"/gi,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(html)) !== null) {
      add(decodeJsonString(match[1]), decodeJsonString(match[2]));
      if (found.length >= limit) return found;
    }
  }

  return found.slice(0, limit);
}

function hostMatches(host: string, base: string): boolean {
  return host === base || host.endsWith(`.${base}`);
}

function providerFromHost(host: string): string {
  if (host.includes('yandex')) return 'yandex';
  if (host.includes('spotify')) return 'spotify';
  if (host.includes('apple')) return 'apple';
  if (host.includes('deezer')) return 'deezer';
  if (host.includes('soundcloud')) return 'soundcloud';
  if (host.includes('bandcamp')) return 'bandcamp';
  if (host.includes('vk.')) return 'vk';
  if (host.includes('mixcloud')) return 'mixcloud';
  if (host.includes('youtube') || host.includes('youtu.be')) return 'youtube';
  return '';
}

/**
 * A link that points at one concrete song, even when the service nests songs
 * under an album route (Yandex `/album/<id>/track/<id>`) or marks Apple songs
 * with `?i=<songId>`. Such links must import a single track, not the album.
 */
function isSingleTrackUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (hostMatches(host, 'music.apple.com') && url.searchParams.has('i')) return true;
  if (/\/playlists?\//.test(path) || /\/sets\//.test(path)) return false;
  return /\/tracks?\/[^/]+/.test(path) && !/\/album\/[^/]+\/?$/.test(path);
}

function isCollectionUrl(url: URL): boolean {
  if (isSingleTrackUrl(url)) return false;
  const path = url.pathname.toLowerCase();
  return (
    url.searchParams.has('list') ||
    /\/playlists?(\/|$)/.test(path) ||
    /\/album(\/|$)/.test(path) ||
    /\/albums(\/|$)/.test(path) ||
    /\/sets(\/|$)/.test(path) ||
    /\/collection(\/|$)/.test(path)
  );
}

async function fetchSpotifyOEmbed(url: URL): Promise<TrackInfo | null> {
  const oembedUrl = new URL('https://open.spotify.com/oembed');
  oembedUrl.searchParams.set('url', url.toString());

  try {
    const raw = await fetchTextSafe(oembedUrl, 'application/json');
    const json = JSON.parse(raw);
    const title = cleanMetaText(json.title);
    const artist = cleanMetaText(json.author_name);
    if (title && artist) return { title, artist };
  } catch {
    // Fall back to the regular HTML page below.
  }
  return null;
}

async function resolveCollectionInfo(url: URL, host: string): Promise<TrackInfo> {
  let info: TrackInfo | null = null;
  if (hostMatches(host, 'open.spotify.com')) {
    info = await fetchSpotifyOEmbed(url);
  }

  if (!info) {
    const html = await fetchTextSafe(url, 'text/html,application/xhtml+xml');
    const rawTitle = readMeta(html, ['og:title', 'twitter:title', 'title']) || readTitleTag(html);
    const description = readMeta(html, ['og:description', 'description', 'twitter:description']);
    const fromDescription = pairFromText(description);
    info = {
      title: cleanMetaText(rawTitle),
      artist: fromDescription?.artist || artistFromSegments(description) || 'Неизвестный исполнитель',
    };
  }

  if (!info.title) {
    throw new MetadataError('Не удалось определить название альбома или плейлиста');
  }
  return info;
}

async function resolveTarget(query: string): Promise<WorkItem> {
  // Ordinary text search.
  if (!/^https?:\/\//i.test(query)) {
    return { target: `ytsearch1:${query}` };
  }

  let url: URL;
  try {
    url = new URL(query);
  } catch {
    throw new InvalidTargetError('Некорректная ссылка');
  }

  await assertPublicUrl(url);

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const sourceUrl = url.toString();

  // A direct audio link (one-shot file) needs no page metadata: yt-dlp's
  // generic extractor downloads it as-is.
  if (/\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|webm)$/i.test(url.pathname)) {
    const file = decodeURIComponent(url.pathname.split('/').pop() || '');
    const fromFile = file.replace(/\.[a-z0-9]+$/i, '').replace(/[_+]+/g, ' ').trim();
    // Hash-like CDN names ("mzaf_6906...") carry no meaning for a human.
    const title = fromFile && /\s/.test(fromFile) ? fromFile : '';
    return {
      target: sourceUrl,
      sourceUrl,
      hint: title ? { title, artist: 'Неизвестный исполнитель' } : undefined,
    };
  }

  // Services yt-dlp can handle directly.
  if (directHosts.some((allowed) => hostMatches(host, allowed))) {
    return { target: sourceUrl, sourceUrl };
  }

  // Closed streaming services: read clean metadata, then search yt-dlp.
  let hint: TrackInfo | null = null;
  if (hostMatches(host, 'open.spotify.com')) {
    hint = await fetchSpotifyOEmbed(url);
  }
  if (!hint) {
    const html = await fetchTextSafe(url, 'text/html,application/xhtml+xml');
    hint = parseTrackInfo(html, providerFromHost(host));
  }
  if (!hint?.title) {
    throw new MetadataError('Не удалось определить название трека по ссылке');
  }

  const search = hint.artist && hint.artist !== 'Неизвестный исполнитель'
    ? `${hint.artist} - ${hint.title}`
    : hint.title;

  return {
    target: `ytsearch1:${search.slice(0, 300)}`,
    sourceUrl,
    hint,
  };
}

// ---------------------------------------------------------------------------
// yt-dlp helpers
// ---------------------------------------------------------------------------

function parseJsonLines(stdout: string): any[] {
  // --dump-single-json may pretty-print, while --flat-playlist emits one
  // compact object per line. Support both shapes.
  try {
    const whole = JSON.parse(stdout);
    return Array.isArray(whole) ? whole : [whole];
  } catch {}

  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'))
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

function parseMetadataLine(stdout: string): any {
  const first = parseJsonLines(stdout)[0];
  if (!first) throw new Error('Не удалось получить метаданные трека');
  return first;
}

async function listFromYtDlp(target: string, limit: number): Promise<any[]> {
  const binaryPath = await ensureYtDlpBinary();
  const ytdlp = createYtDlp(binaryPath);
  const channel = await resolveNetworkChannel();
  const timer = withTimeout(60_000);
  try {
    const stdout = await ytdlp.execPromise(
      [
        target,
        '--flat-playlist',
        '--dump-json',
        '--playlist-end', String(limit),
        ...networkArgs(channel, {
          socketTimeout: 20,
          youtube: /youtube|youtu\.be/i.test(target),
        }),
      ],
      { maxBuffer: 24 * 1024 * 1024 },
      timer.signal
    );
    return parseJsonLines(stdout).slice(0, limit);
  } finally {
    timer.clear();
  }
}

function targetFromEntry(entry: any): string {
  const raw = entry?.webpage_url || entry?.url || '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (entry?.id && /youtube/i.test(entry?.extractor_key || entry?.ie_key || '')) {
    return `https://www.youtube.com/watch?v=${entry.id}`;
  }
  return '';
}

function playlistTitleFromEntries(entries: any[], fallback: string): string {
  for (const entry of entries) {
    const title = cleanMetaText(entry?.playlist_title || entry?.playlist || '');
    if (title && title.toLowerCase() !== 'undefined') return title;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Yandex Music collection parsing
// ---------------------------------------------------------------------------

function yandexArtwork(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let value = raw.trim().replace(/%%|\{size\}/g, '400x400');
  if (value.startsWith('//')) value = `https:${value}`;
  else if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  return value;
}

function yandexTrackInfo(track: any, fallbackAlbum = ''): TrackInfo | null {
  if (!track || typeof track !== 'object') return null;
  const version = cleanMetaText(track.version || '');
  let title = cleanMetaText(track.title || track.name || '');
  if (title && version && !title.toLowerCase().includes(version.toLowerCase())) {
    title = `${title} (${version})`;
  }
  if (!title) return null;
  const artist = cleanMetaText(
    track.artists?.[0]?.name || track.artists?.[0]?.title || track.artist?.name ||
    track.artist?.title || track.artist || ''
  );
  const durationMs = Number(track.durationMs ?? track.duration_ms ?? 0);
  const duration = Number.isFinite(durationMs) && durationMs > 0
    ? Math.round(durationMs / 1000)
    : undefined;
  const album = cleanMetaText(
    track.albums?.[0]?.title || track.album?.title || track.album || fallbackAlbum
  );
  return {
    title,
    artist: artist || 'Неизвестный исполнитель',
    duration,
    artwork: yandexArtwork(track.coverUri || track.cover_uri || track.artwork),
    album: album || undefined,
  };
}

function extractYandexFromJson(data: any, limit: number): TrackInfo[] {
  const found: TrackInfo[] = [];
  const seen = new Set<string>();
  const push = (track: any, album = '') => {
    const source = track?.data && typeof track.data === 'object'
      ? track.data
      : track?.track || track;
    const info = yandexTrackInfo(source, album);
    if (!info || found.length >= limit) return;
    const key = `${info.artist}::${info.title}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(info);
  };

  const playlist = data?.playlist || data?.result?.playlist;
  const albumTitle = cleanMetaText(
    playlist?.title || data?.album?.title || data?.result?.album?.title || ''
  );
  const playlistItems = Array.isArray(playlist?.tracks)
    ? playlist.tracks
    : Array.isArray(playlist?.items)
      ? playlist.items
      : [];
  for (const entry of playlistItems) push(entry?.track || entry?.data || entry, albumTitle);

  // Public API answers (`result.tracks`) and flat playlist payloads.
  for (const list of [
    data?.result?.tracks,
    data?.tracks,
    data?.result?.items,
    data?.result?.playlist?.items,
    data?.items,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) push(entry?.track || entry?.data || entry, albumTitle);
  }

  const volumes = playlist?.volumes || data?.album?.volumes || data?.result?.album?.volumes;
  if (Array.isArray(volumes)) {
    for (const volume of volumes) {
      if (!Array.isArray(volume)) continue;
      for (const track of volume) push(track?.track || track?.data || track, albumTitle);
    }
  }

  if (!found.length) {
    const stack: any[] = [data];
    let guard = 0;
    while (stack.length && found.length < limit && guard < 20000) {
      const node = stack.pop();
      guard += 1;
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (const entry of node) stack.push(entry);
        continue;
      }
      const candidate = node.data && typeof node.data === 'object' ? node.data : node;
      // New Yandex web/Next.js serialises tracks as `{ title, artists: [{ name | title }] }`
      // and may omit `durationMs`, so do not require a duration to recognise one.
      const hasTitle = typeof candidate.title === 'string' || typeof candidate.name === 'string';
      const artists = Array.isArray(candidate.artists) ? candidate.artists : null;
      const hasArtist = artists?.some(
        (a: any) => a && (typeof a.name === 'string' || typeof a.title === 'string')
      ) || typeof candidate.artist === 'string'
        || (candidate.artist && (typeof candidate.artist.name === 'string' || typeof candidate.artist.title === 'string'));
      const isContainer = Array.isArray(candidate.tracks) || Array.isArray(candidate.volumes);
      if (hasTitle && hasArtist && !isContainer) {
        push(candidate, albumTitle);
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') stack.push(value);
      }
    }
  }

  return found.slice(0, limit);
}

/** Returns the JSON literal starting at `start` (skipping whitespace), using a
 * bracket stack that is aware of strings and escape sequences. */
function extractBalancedJson(source: string, start: number): string | null {
  let index = start;
  while (index < source.length && /\s/.test(source[index])) index++;
  const open = source[index];
  if (open !== '[' && open !== '{') return null;

  const stack: string[] = [open];
  let inString = false;
  let escaped = false;

  for (let i = index + 1; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch);
      continue;
    }
    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (stack.pop() !== expected) return null;
      if (!stack.length) return source.slice(index, i + 1);
    }
  }

  return null;
}

/**
 * Last-resort parse for Yandex React markup (`data-item-id` rows) and inline
 * JSON blobs that do not sit inside a known state container.
 */
function extractYandexFromMarkup(html: string, limit: number): TrackInfo[] {
  const found: TrackInfo[] = [];
  const seen = new Set<string>();
  const push = (title: string, artist: string) => {
    const info: TrackInfo = {
      title: cleanMetaText(title),
      artist: cleanMetaText(artist) || 'Неизвестный исполнитель',
    };
    if (!info.title || found.length >= limit) return;
    const key = `${info.artist}::${info.title}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(info);
  };

  for (const block of html.split(/data-item-id=["']?/i).slice(1)) {
    if (found.length >= limit) break;
    const chunk = block.slice(0, 4000);
    const title = chunk.match(
      /class=["'][^"']*(?:d-track__title|track__title)[^"']*["'][^>]*>([\s\S]{1,200}?)<\//i
    ) || chunk.match(/class=["'][^"']*title[^"']*["'][^>]*>([\s\S]{1,200}?)<\//i);
    const artist = chunk.match(
      /class=["'][^"']*(?:d-track__artists?|track__artists?)[^"']*["'][^>]*>([\s\S]{1,300}?)<\//i
    );
    if (title && artist) {
      push(
        decodeHtml(title[1].replace(/<[^>]+>/g, ' ')),
        decodeHtml(artist[1].replace(/<[^>]+>/g, ' '))
      );
    }
  }
  if (found.length) return found;

  const text = html.replace(/\\u002F/gi, '/').replace(/\\"/g, '"');
  const titleFirst =
    /"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,400}?"artists"\s*:\s*\[\s*\{[^\]]{0,160}?"name"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi;
  const artistFirst =
    /"artists"\s*:\s*\[\s*\{[^\]]{0,160}?"name"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,400}?"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi;

  let hit: RegExpExecArray | null;
  while ((hit = titleFirst.exec(text)) !== null) {
    push(decodeJsonString(hit[1]), decodeJsonString(hit[2]));
    if (found.length >= limit) break;
  }
  if (found.length < limit) {
    while ((hit = artistFirst.exec(text)) !== null) {
      push(decodeJsonString(hit[2]), decodeJsonString(hit[1]));
      if (found.length >= limit) break;
    }
  }

  return found.slice(0, limit);
}

function extractYandexFromHtml(html: string, limit: number): TrackInfo[] {
  const candidates: string[] = [];
  const nextData = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextData) candidates.push(nextData[1]);
  for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    candidates.push(match[1]);
  }
  for (const match of html.matchAll(/<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    candidates.push(match[1]);
  }

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw.replace(/\\u002F/gi, '/').trim());
      const tracks = extractYandexFromJson(parsed, limit);
      if (tracks.length) return tracks;
    } catch {}
  }

  const state = html.match(/__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/);
  if (state) {
    try {
      const tracks = extractYandexFromJson(JSON.parse(state[1]), limit);
      if (tracks.length) return tracks;
    } catch {}
  }

  for (const match of html.matchAll(/__STATE_PATCHES__\s*=\s*/g)) {
    const literal = extractBalancedJson(html, (match.index ?? 0) + match[0].length);
    if (!literal) continue;
    try {
      const patches = JSON.parse(literal.replace(/\\u002F/gi, '/'));
      const tracks = extractYandexFromJson(patches, limit);
      if (tracks.length) return tracks;
    } catch {}
  }

  const flight = extractYandexFromNextFlight(html, limit);
  if (flight.length) return flight;

  return extractYandexFromMarkup(html, limit);
}

/**
 * Next.js App Router streams the page model as `self.__next_f.push([1,"..."])`
 * chunks. The payload is an escaped JSON string, so unescape it first and then
 * read track objects (`"title"` + `"artists"`) or parse it as plain JSON.
 */
function extractYandexFromNextFlight(html: string, limit: number): TrackInfo[] {
  const found: TrackInfo[] = [];
  const seen = new Set<string>();
  const add = (info: TrackInfo | null | undefined) => {
    if (!info || !info.title || found.length >= limit) return;
    const key = `${info.artist}::${info.title}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(info);
  };
  const addText = (title: string, artist: string) => {
    const clean = cleanMetaText(title);
    if (!clean) return;
    add({
      title: clean,
      artist: cleanMetaText(artist) || 'Неизвестный исполнитель',
    });
  };

  const payloads: string[] = [];
  for (const match of html.matchAll(/self\.__next_f\.push\(\s*\[\s*\d*\s*,\s*"((?:\\[\s\S]|[^"\\])*)"\s*\]\s*\)/g)) {
    try {
      payloads.push(JSON.parse(`"${match[1]}"`));
    } catch {}
  }
  if (!payloads.length) return found;

  const consume = (raw: string) => {
    if (found.length >= limit) return;
    const trimmed = raw.trim();
    // RSC flight rows are prefixed with a hex id, e.g. `1a:[...]` or `3:{"title":...}`.
    const row = trimmed.match(/^[0-9a-f]+:([\[{])/i);
    const body = row ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed;
    if (!body || (body[0] !== '{' && body[0] !== '[')) return;
    try {
      const parsed = JSON.parse(body);
      for (const track of extractYandexFromJson(parsed, limit - found.length)) add(track);
    } catch {}
  };

  for (const payload of payloads) {
    consume(payload);
    for (const line of payload.split(/\r?\n/)) consume(line);
  }

  // Regex over the reassembled (and possibly double-escaped) stream.
  const joined = payloads.join('');
  const variants = new Set<string>();
  variants.add(joined);
  const once = joined.replace(/\\u002F/gi, '/').replace(/\\"/g, '"');
  variants.add(once);
  variants.add(once.replace(/\\\\"/g, '"').replace(/\\\\/g, '\\'));

  const patterns = [
    /"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,400}?"artists"\s*:\s*\[\s*\{[^\]]{0,200}?"(?:name|title)"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi,
    /"(?:title|name)"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,400}?"artists"\s*:\s*\[\s*"((?:\\.|[^"\\]){2,180})"/gi,
    /"title"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,400}?"artist"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi,
    /"track"\s*:\s*\{[^}]{0,400}?"title"\s*:\s*"((?:\\.|[^"\\]){2,180})"[\s\S]{0,400}?"artists"\s*:\s*\[\s*\{[^\]]{0,200}?"(?:name|title)"\s*:\s*"((?:\\.|[^"\\]){2,180})"/gi,
  ];

  for (const text of variants) {
    if (found.length >= limit) return found.slice(0, limit);
    for (const pattern of patterns) {
      let hit: RegExpExecArray | null;
      while ((hit = pattern.exec(text)) !== null) {
        addText(decodeJsonString(hit[1]), decodeJsonString(hit[2]));
        if (found.length >= limit) return found.slice(0, limit);
      }
    }
  }

  // Last resort: pull balanced JSON objects around every `"title"`/`"name"` key.
  // This catches objects nested inside RSC rows that are not valid JSON as a whole.
  const marker = /"(?:title|name)"\s*:/g;
  let attempts = 0;
  for (const scanText of variants) {
    if (found.length >= limit) break;
    marker.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = marker.exec(scanText)) !== null && found.length < limit && attempts < 5000) {
      const open = scanText.lastIndexOf('{', hit.index);
      if (open < 0) continue;
      const literal = extractBalancedJson(scanText, open);
      if (!literal || literal.length > 20000) continue;
      attempts += 1;
      try {
        for (const track of extractYandexFromJson(JSON.parse(literal), limit - found.length)) add(track);
      } catch {}
      marker.lastIndex = open + literal.length;
    }
  }

  return found.slice(0, limit);
}

interface YandexHttpResponse {
  status: number;
  location?: string;
  body: string;
}

/**
 * One raw request to Yandex over Node's core http/https client. That client
 * never reads HTTP(S)_PROXY, so the request goes straight to Yandex even when a
 * foreign proxy is exported in the environment (which otherwise yields the
 * "Яндекс Музыка недоступна в вашем регионе" stub).
 */
function requestYandexOnce(
  url: URL,
  extraHeaders: Record<string, string>
): Promise<YandexHttpResponse> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'http:' ? http : https;
    const req = transport.request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept': 'application/json',
          'Accept-Language': 'ru,en;q=0.9',
          'Referer': 'https://music.yandex.ru/',
          'X-Retpath-Y': 'https://music.yandex.ru/',
          'Connection': 'close',
          ...extraHeaders,
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;

        if (REDIRECT_CODES.has(status) && location) {
          res.resume();
          resolve({ status, location, body: '' });
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_PAGE_BYTES) {
            req.destroy(new MetadataError('Ответ Яндекс Музыки слишком большой'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      }
    );

    req.setTimeout(PAGE_FETCH_TIMEOUT_MS, () => req.destroy(new Error('yandex-timeout')));
    req.on('error', reject);
    req.end();
  });
}

function isYandexHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === 'yandex.ru' || normalized.endsWith('.yandex.ru')
    || normalized === 'yandex.net' || normalized.endsWith('.yandex.net');
}

async function fetchYandexJson(
  url: URL,
  extraHeaders: Record<string, string> = {},
  cookies = ''
): Promise<string> {
  let current = new URL(url.toString());

  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicUrl(current);
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const headers = { ...extraHeaders };
      if (cookies && isYandexHost(current.hostname)) headers.Cookie = cookies;

      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('yandex-timeout')), PAGE_FETCH_TIMEOUT_MS);
      });
      const res = await Promise.race([requestYandexOnce(current, headers), timeout]);

      if (REDIRECT_CODES.has(res.status) && res.location) {
        current = new URL(res.location, current);
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        const code = looksLikeCaptcha(res.body) ? 'YANDEX_CAPTCHA' : yandexErrorForStatus(res.status);
        throw new MetadataError(`Яндекс Музыка ответила HTTP ${res.status}`, code);
      }
      if (looksLikeCaptcha(res.body)) {
        throw new MetadataError('Яндекс Музыка требует проверки капчи', 'YANDEX_CAPTCHA');
      }
      return res.body;
    } catch (err) {
      if (err instanceof MetadataError) throw err;
      if ((err as any)?.name === 'AbortError' || /yandex-timeout|timed? ?out|aborted/i.test(String((err as any)?.message || ''))) {
        throw new MetadataError('Яндекс Музыка не ответила за 5 секунд');
      }
      throw new MetadataError('Не удалось получить данные Яндекс Музыки');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw new MetadataError('Слишком много перенаправлений');
}

function logYandexHtmlDiagnostics(html: string): void {
  if (html.length <= 50 * 1024) return;
  const title = readTitleTag(html).replace(/\s+/g, ' ').trim().slice(0, 160);
  console.error(
    `[Import] Yandex HTML diagnostics: ${html.length} bytes, title="${title}", ` +
    `__next_f=${html.includes('__next_f')}, __NEXT_DATA__=${html.includes('__NEXT_DATA__')}, ` +
    `captcha=${/captcha/i.test(html)}, passport=${/passport/i.test(html)}`
  );
}

async function fetchYandexCollection(url: URL, cookies = ''): Promise<{ title: string; items: TrackInfo[] }> {
  const limit = MAX_PLAYLIST_TRACKS;
  let uuid = '';
  const albumMatch = url.pathname.match(/\/album\/(\d+)/i);
  // New share links: /playlists/lk.f9a9dc25-...
  const uuidMatch = url.pathname.match(/^\/playlists\/([^/?#]+)/i);

  let albumHandler: URL | null = null;
  if (albumMatch) {
    albumHandler = new URL('https://music.yandex.ru/handlers/album.jsx');
    albumHandler.searchParams.set('albumId', albumMatch[1]);
    albumHandler.searchParams.set('lang', 'ru');
  } else if (uuidMatch) {
    uuid = decodeURIComponent(uuidMatch[1]).replace(/\/+$/, '');
  }

  if (albumHandler) {
    try {
      const data = JSON.parse(await fetchYandexJson(albumHandler, {}, cookies));
      const items = extractYandexFromJson(data, limit);
      if (items.length) {
        const title = cleanMetaText(
          data?.playlist?.title || data?.album?.title || data?.result?.album?.title || ''
        );
        return { title: title || 'Яндекс Музыка', items };
      }
    } catch (err) {
      console.warn('[Import] Yandex album handler failed:', shortError(err));
    }
  }

  if (uuid) {
    const bareId = uuid.replace(/^lk\./i, '');
    // `lk.<uuid>` share links work only with the prefix, plain UUIDs only without it.
    const ids = Array.from(new Set([uuid, bareId].filter(Boolean)));
    const pageUrl = new URL(`https://music.yandex.ru/playlists/${encodeURIComponent(uuid)}`);
    // The web client only accepts playlist requests that look like they came from it.
    const webHeaders: Record<string, string> = {
      'Accept': 'application/json',
      'Accept-Language': 'ru-RU,ru;q=0.9',
      'Origin': 'https://music.yandex.ru',
      'Referer': `https://music.yandex.ru/playlists/${uuid}`,
      'X-Yandex-Music-Client': 'YandexMusicWeb/1.0.0',
      'X-Retpath-Y': `https://music.yandex.ru/playlists/${uuid}`,
    };

    // Step A: universal web API playlist lookup by UUID.
    for (const id of ids) {
      for (const host of ['api.music.yandex.net', 'api.music.yandex.ru']) {
        const endpoint = new URL(`https://${host}/playlists/${encodeURIComponent(id)}`);
        try {
          const data = JSON.parse(await fetchYandexJson(endpoint, webHeaders, cookies));
          const items = extractYandexFromJson(data, limit);
          if (items.length) {
            const title = cleanMetaText(
              data?.result?.title || data?.playlist?.title || data?.title || ''
            );
            return { title: title || 'Яндекс Музыка', items };
          }
          console.error(`[Import] Yandex web playlist API returned no tracks: ${endpoint.href}`);
        } catch (err) {
          console.error(
            `[Import] Yandex web playlist API failed: ${endpoint.href} ->`,
            (err as any)?.message || shortError(err)
          );
        }
      }
    }

    // Legacy Android client lookup (kept as an extra fallback for public playlists).
    for (const id of ids) {
      const endpoint = new URL(`https://api.music.yandex.net/playlists/${encodeURIComponent(id)}`);
      try {
        const data = JSON.parse(await fetchYandexJson(endpoint, {
          'X-Yandex-Music-Client': 'YandexMusicAndroid/24023621',
          'Accept': 'application/json',
        }, cookies));
        const items = extractYandexFromJson(data, limit);
        if (items.length) {
          const title = cleanMetaText(
            data?.result?.title || data?.playlist?.title || data?.title || ''
          );
          return { title: title || 'Яндекс Музыка', items };
        }
        console.error(`[Import] Yandex playlist API returned no tracks: ${endpoint.href}`);
      } catch (err) {
        console.error(
          `[Import] Yandex playlist API failed: ${endpoint.href} ->`,
          (err as any)?.message || shortError(err)
        );
      }
    }

    // The new web client streams tracks separately from HTML, so the page is only
    // useful for its title/uid hints here.
    let html = '';
    let pageTitle = '';
    try {
      html = await fetchTextSafe(
        pageUrl,
        'text/html,application/xhtml+xml',
        cookies,
        'ru-RU,ru;q=0.9'
      );
      const items = extractYandexFromHtml(html, limit);
      if (items.length) {
        const rawTitle = readMeta(html, ['og:title', 'twitter:title', 'title']) || readTitleTag(html);
        return { title: cleanMetaText(rawTitle) || 'Яндекс Музыка', items };
      }
      pageTitle = readMeta(html, ['og:title', 'twitter:title', 'title']) || readTitleTag(html);
      console.error(
        `[Import] Yandex playlist page contained no tracks: ${pageUrl.href} (${html.length} bytes)`
      );
      logYandexHtmlDiagnostics(html);
    } catch (err) {
      console.error(
        `[Import] Yandex playlist page failed: ${pageUrl.href} ->`,
        (err as any)?.message || shortError(err)
      );
    }

    // Step B: resolve the owner and fetch the "Мне нравится" system playlist (kind=3).
    const pageWantsLiked = /мне\s+нравится/i.test(pageTitle) || /мне\s+нравится/i.test(html);
    if (pageWantsLiked) {
      console.error('[Import] Yandex playlist page looks like "Мне нравится", trying kind=3');
    }
    let uid = '';
    for (const host of ['api.music.yandex.net', 'api.music.yandex.ru']) {
      const statusUrl = new URL(`https://${host}/account/status`);
      try {
        const data = JSON.parse(await fetchYandexJson(statusUrl, webHeaders, cookies));
        const candidate = data?.result?.account?.uid ?? data?.result?.uid ?? data?.account?.uid;
        if (candidate != null && /^\d+$/.test(String(candidate))) {
          uid = String(candidate);
          break;
        }
      } catch (err) {
        console.error(
          `[Import] Yandex account status failed: ${statusUrl.href} ->`,
          (err as any)?.message || shortError(err)
        );
      }
    }
    if (!uid) {
      const match = html.match(/"uid"\s*:\s*(\d+)/);
      if (match) uid = match[1];
    }

    // Nothing above returned tracks, so the UUID is not publicly resolvable:
    // kind=3 is the user's system "Мне нравится" playlist.
    if (uid) {
      for (const client of ['YandexMusicAndroid/24023621', 'YandexMusicWeb/1.0.0']) {
        const likedUrl = new URL(
          `https://api.music.yandex.net/users/${encodeURIComponent(uid)}/playlists/3`
        );
        try {
          const data = JSON.parse(await fetchYandexJson(likedUrl, {
            ...webHeaders,
            'X-Yandex-Music-Client': client,
          }, cookies));
          const items = extractYandexFromJson(data, limit);
          if (items.length) {
            const title = cleanMetaText(
              data?.result?.title || data?.result?.playlist?.title || data?.playlist?.title || ''
            );
            return { title: title || 'Мне нравится', items };
          }
          console.error(`[Import] Yandex liked playlist API returned no tracks: ${likedUrl.href}`);
        } catch (err) {
          console.error(
            `[Import] Yandex liked playlist API failed: ${likedUrl.href} ->`,
            (err as any)?.message || shortError(err)
          );
        }
      }
    }

    // Step C: without cookies (or with a passport-only page) Yandex hides the tracks.
    const passportOnly = /passport\.yandex/i.test(html) || /passport/i.test(html);
    if (!cookies || passportOnly) {
      throw new MetadataError(
        'Яндекс Музыка требует авторизации: передайте cookies из браузера',
        'YANDEX_AUTH_REQUIRED'
      );
    }

    throw new MetadataError('Не удалось получить треки Яндекс Музыки');
  }

  const html = await fetchTextSafe(url, 'text/html,application/xhtml+xml');
  const items = extractYandexFromHtml(html, limit);
  if (!items.length) {
    logYandexHtmlDiagnostics(html);
    throw new MetadataError('Не удалось получить треки Яндекс Музыки');
  }
  const rawTitle = readMeta(html, ['og:title', 'twitter:title', 'title']) || readTitleTag(html);
  return { title: cleanMetaText(rawTitle) || 'Яндекс Музыка', items };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

async function buildImportPlan(query: string, cookies = ''): Promise<ImportPlan> {
  // Pasted multi-line track list: build a collection plan straight away.
  const lines = query.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) {
    const tracks = parseTrackLines(query, MAX_PLAYLIST_TRACKS);
    if (!tracks.length) {
      throw new InvalidTargetError('Не удалось распознать список. Формат: Исполнитель - Название');
    }
    const now = new Date();
    return {
      kind: 'list',
      playlistTitle: `Список треков ${pad2(now.getDate())}.${pad2(now.getMonth() + 1)}`,
      items: tracks.map((info) => ({
        target: `ytsearch1:${`${info.artist} - ${info.title}`.slice(0, 300)}`,
        hint: info,
      })),
    };
  }

  // Plain text search: one track.
  if (!/^https?:\/\//i.test(query)) {
    return { items: [await resolveTarget(query)] };
  }

  let url: URL;
  try {
    url = new URL(query);
  } catch {
    throw new InvalidTargetError('Некорректная ссылка');
  }
  await assertPublicUrl(url);

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const sourceUrl = url.toString();
  const direct = directHosts.some((allowed) => hostMatches(host, allowed));

  // Yandex Music exposes full collections through its own JSON handlers.
  if (
    (hostMatches(host, 'music.yandex.ru') ||
      hostMatches(host, 'music.yandex.com') ||
      hostMatches(host, 'music.yandex.by') ||
      hostMatches(host, 'music.yandex.kz')) &&
    isCollectionUrl(url)
  ) {
    const collection = await fetchYandexCollection(url, cookies);
    const items: WorkItem[] = collection.items.slice(0, MAX_PLAYLIST_TRACKS).map((info) => ({
      target: `ytsearch1:${`${info.artist} - ${info.title}`.slice(0, 300)}`,
      sourceUrl,
      hint: info,
    }));
    return { items, playlistTitle: collection.title };
  }

  // Direct-service playlists/albums: let yt-dlp enumerate the entries.
  if (direct && isCollectionUrl(url)) {
    const entries = await listFromYtDlp(sourceUrl, MAX_PLAYLIST_TRACKS);
    if (!entries.length) {
      throw new MetadataError('Не удалось получить список треков плейлиста');
    }
    const items: WorkItem[] = [];
    for (const entry of entries) {
      const target = targetFromEntry(entry);
      if (!target) continue;
      const parsed = new URL(target);
      await assertPublicUrl(parsed);
      items.push({
        target,
        sourceUrl: entry.webpage_url || sourceUrl,
        metadata: entry,
        hint: {
          title: cleanText(entry?.title, 'Трек без названия'),
          artist: cleanText(
            entry?.artist || entry?.uploader || entry?.channel || entry?.creator,
            'Неизвестный исполнитель'
          ),
        },
      });
    }
    if (!items.length) {
      throw new MetadataError('В плейлисте не найдено поддерживаемых треков');
    }
    return {
      items: items.slice(0, MAX_PLAYLIST_TRACKS),
      playlistTitle: playlistTitleFromEntries(entries, cleanMetaText(url.pathname.split('/').filter(Boolean).pop() || 'Плейлист')),
    };
  }

  // Closed-service playlist/album: page metadata gives the collection name.
  if (!direct && isCollectionUrl(url)) {
    const collection = await resolveCollectionInfo(url, host);
    const html = await fetchTextSafe(url, 'text/html,application/xhtml+xml');
    const fallbackArtist =
      collection.artist === 'Неизвестный исполнитель' ? '' : collection.artist;
    const fromJsonLd = extractTracksFromJsonLd(html, fallbackArtist, MAX_PLAYLIST_TRACKS);
    const extracted = fromJsonLd.length
      ? fromJsonLd
      : extractTrackListFromHtml(html, fallbackArtist, MAX_PLAYLIST_TRACKS);

    let items: WorkItem[];
    if (extracted.length > 1) {
      items = extracted.map((info) => ({
        target: `ytsearch1:${`${info.artist} - ${info.title}`.slice(0, 300)}`,
        sourceUrl,
        hint: info,
      }));
    } else {
      // Fallback: search the album/playlist name and take the top results.
      const search = collection.artist && collection.artist !== 'Неизвестный исполнитель'
        ? `ytsearch${MAX_PLAYLIST_TRACKS}:${collection.artist} - ${collection.title}`
        : `ytsearch${MAX_PLAYLIST_TRACKS}:${collection.title}`;
      const entries = await listFromYtDlp(search, MAX_PLAYLIST_TRACKS);
      items = entries.map((entry) => {
        const target = targetFromEntry(entry);
        return target ? {
          target,
          sourceUrl,
          metadata: entry,
          hint: {
            title: cleanText(entry?.title, collection.title),
            artist: cleanText(
              entry?.uploader || entry?.channel || entry?.creator || collection.artist,
              'Неизвестный исполнитель'
            ),
          },
        } : null;
      }).filter(Boolean) as WorkItem[];
    }

    if (!items.length) {
      throw new MetadataError('Не удалось найти треки для этого альбома или плейлиста');
    }
    return {
      items: items.slice(0, MAX_PLAYLIST_TRACKS),
      playlistTitle: collection.title,
    };
  }

  // Single track (direct URL, closed-service track URL, or plain text).
  return { items: [await resolveTarget(query)] };
}

// ---------------------------------------------------------------------------
// Instant collection import (stream tracks)
// ---------------------------------------------------------------------------

function workItemInfo(item: WorkItem): TrackInfo {
  if (item.hint) return item.hint;
  const meta = item.metadata;
  const duration = Number(meta?.duration);
  return {
    title: cleanText(meta?.title, 'Трек без названия'),
    artist: cleanText(
      meta?.artist || meta?.uploader || meta?.channel || meta?.creator,
      'Неизвестный исполнитель'
    ),
    duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : undefined,
    artwork: typeof meta?.thumbnail === 'string' ? meta.thumbnail : undefined,
  };
}

function pickStreamMatch(base: TrackInfo, results: StreamTrack[]): StreamTrack | null {
  if (!results.length) return null;
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9а-яё]+/gi, ' ').trim();
  const wantTitle = norm(base.title);
  const wantArtist = norm(base.artist);
  for (const result of results) {
    const title = norm(result.title || '');
    const artist = norm(result.artist || '');
    if (title && wantTitle && (title === wantTitle || title.includes(wantTitle) || wantTitle.includes(title))) {
      if (!wantArtist || !artist || artist.includes(wantArtist) || wantArtist.includes(artist)) {
        return result;
      }
    }
  }
  return results[0];
}

async function enrichPlanItems(
  items: WorkItem[],
  onProgress?: (done: number, total: number) => void,
  onItem?: (info: TrackInfo, index: number) => void
): Promise<TrackInfo[]> {
  const infos: TrackInfo[] = [];

  for (let start = 0; start < items.length; start += 10) {
    const batch = items.slice(start, start + 10);
    const batchInfos = await Promise.all(batch.map(async (item, offset) => {
      const base = workItemInfo(item);
      const hasDuration = typeof base.duration === 'number' && base.duration > 0;
      const info = await (async (): Promise<TrackInfo> => {
        if (base.artwork && hasDuration) return base;
        try {
          const query = `${base.artist} - ${base.title}`.slice(0, 240);
          const results = await searchTracks(query, 3);
          const match = pickStreamMatch(base, results);
          if (!match) return base;
          return {
            title: base.title || match.title,
            artist: base.artist && base.artist !== 'Неизвестный исполнитель' ? base.artist : match.artist,
            duration: hasDuration ? base.duration : match.duration || undefined,
            artwork: base.artwork || match.coverUrl || undefined,
            album: base.album || match.album || undefined,
          } satisfies TrackInfo;
        } catch {
          return base;
        }
      })();
      // Hand the finished track over right away: the library list and the audio
      // warm queue do not wait for the rest of the playlist.
      onItem?.(info, start + offset);
      return info;
    }));
    infos.push(...batchInfos);
    onProgress?.(Math.min(start + batch.length, items.length), items.length);
  }

  items.forEach((item, index) => {
    if (infos[index]) item.hint = infos[index];
  });
  return infos;
}

function saveStreamImportTrack(info: TrackInfo, item: WorkItem, userId: string): any {
  const title = cleanText(info.title, 'Трек без названия');
  const artist = cleanText(info.artist, 'Неизвестный исполнитель');
  const s3Key = buildCacheKey(artist, title);

  const existing = db.tracks
    .findAll()
    .find((track) => track.userId === userId && track.s3Key === s3Key);
  if (existing) return existing;

  const track = {
    id: `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title,
    artist,
    filename: path.basename(s3Key),
    s3Key,
    userId,
    createdAt: new Date().toISOString(),
    source: 'stream' as const,
    externalUrl: item.sourceUrl,
    externalId: item.sourceUrl,
    duration: typeof info.duration === 'number' && info.duration > 0 ? info.duration : undefined,
    artwork: info.artwork || null,
    album: info.album,
  };
  db.tracks.create(track);
  return track;
}

const WARM_CONCURRENCY = 4;
const warmQueue: Array<() => Promise<void>> = [];
let warmActive = 0;

function pumpWarmQueue(): void {
  while (warmActive < WARM_CONCURRENCY && warmQueue.length) {
    const task = warmQueue.shift()!;
    warmActive += 1;
    void task()
      .catch(() => undefined)
      .finally(() => {
        warmActive -= 1;
        pumpWarmQueue();
      });
  }
}

/** Queue one audio cache job. The queue is FIFO, so the first playlist tracks
 * start downloading before later ones and become playable within seconds. */
function enqueueWarmAudio(info: TrackInfo): void {
  warmQueue.push(async () => {
    try {
      await cacheTrackToS3({
        artist: info.artist,
        title: info.title,
        duration: info.duration,
        coverUrl: info.artwork,
        album: info.album,
      });
    } catch (err: any) {
      console.warn(`[Import] Audio warm failed for ${info.artist} - ${info.title}:`, shortError(err));
    }
  });
  pumpWarmQueue();
}

async function fetchMetadata(target: string): Promise<any> {
  const binaryPath = await ensureYtDlpBinary();
  const ytdlp = createYtDlp(binaryPath);
  const channel = await resolveNetworkChannel();
  const timer = withTimeout(45_000);
  try {
    const stdout = await ytdlp.execPromise(
      [
        target,
        '--dump-single-json',
        '--skip-download',
        '--no-playlist',
        ...networkArgs(channel, {
          socketTimeout: 20,
          youtube: /youtube|youtu\.be/i.test(target),
        }),
      ],
      { maxBuffer: 12 * 1024 * 1024 },
      timer.signal
    );
    return parseMetadataLine(stdout);
  } finally {
    timer.clear();
  }
}

/** Containers Chromium/Electron can play as-is, so no re-encode is needed. */
const PLAYBACK_AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'opus', 'ogg', 'webm']);

async function downloadAndPersistTrack(
  item: WorkItem,
  userId: string,
  sequence: number
): Promise<any> {
  const importId = `imp_${Date.now()}_${sequence}_${Math.random().toString(36).slice(2, 7)}`;
  let uploadedKey: string | null = null;
  const downloadedFiles: string[] = [];

  try {
    // Metadata is a nice-to-have: for blocked YouTube URLs yt-dlp cannot read
    // the page, but the SoundCloud/YouTube search fallback can still deliver.
    let metadata: any = item.metadata || null;
    if (!metadata) {
      try {
        metadata = await fetchMetadata(item.target);
      } catch (err: any) {
        console.warn(`[Import ${importId}] Metadata lookup failed: ${String(err?.message || err).split('\n')[0]}`);
      }
    }
    const searchText = item.target
      .replace(/^(?:yt|sc)search\d+:/i, '')
      .replace(/^https?:\/\/\S+/i, '')
      .trim();
    const query = item.hint?.artist && item.hint.artist !== 'Неизвестный исполнитель'
      ? `${item.hint.artist} - ${item.hint.title}`.slice(0, 240)
      : cleanText(item.hint?.title || searchText, 'Импортированный трек');
    const streamedTitle = cleanText(metadata?.title, cleanText(query, 'Импортированный трек'));
    const streamedArtist = cleanText(
      metadata?.artist || metadata?.uploader || metadata?.channel || metadata?.creator,
      'Неизвестный исполнитель'
    );

    const title = item.hint?.title ? cleanText(item.hint.title, streamedTitle) : streamedTitle;
    const artist = item.hint?.artist && item.hint.artist !== 'Неизвестный исполнитель'
      ? cleanText(item.hint.artist, streamedArtist)
      : streamedArtist;

    const duration = typeof metadata?.duration === 'number' && Number.isFinite(metadata.duration)
      ? Math.round(metadata.duration)
      : undefined;

    fs.mkdirSync(tempDir, { recursive: true });

    // Prefer already-encoded M4A/AAC or MP3 so Electron/Chromium can play the
    // file without ffmpeg or DRM tooling. Only supported containers are kept.
    // Cascade: the given link/SoundCloud first, then YouTube resilient flags.
    const channel = await resolveNetworkChannel();
    const directTarget = /^https?:\/\//i.test(item.target) ? item.target : undefined;
    const attempts = searchCandidates(query, directTarget);
    const failures: string[] = [];
    let fileName: string | null = null;

    for (let index = 0; index < attempts.length && !fileName; index += 1) {
      const attempt = attempts[index];
      const prefix = `${importId}_${index}`;
      const outputTemplate = path.join(tempDir, `${prefix}.%(ext)s`);
      const downloadTimer = withTimeout(90_000);
      try {
        const binaryPath = await ensureYtDlpBinary();
        const ytdlp = createYtDlp(binaryPath);
        await ytdlp.execPromise(
          [
            attempt.target,
            '-f', 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[acodec=opus]/bestaudio',
            '--no-playlist',
            '--playlist-items', '1',
            '--no-progress',
            ...networkArgs(channel, { youtube: attempt.kind === 'youtube' }),
            '-o', outputTemplate,
          ],
          { maxBuffer: 12 * 1024 * 1024 },
          downloadTimer.signal
        );
        const files = fs.readdirSync(tempDir).filter(
          (name) => name.startsWith(`${prefix}.`) && !name.endsWith('.part')
        );
        downloadedFiles.push(...files);
        const found = files.find((name) =>
          PLAYBACK_AUDIO_EXTS.has(path.extname(name).slice(1).toLowerCase())
        );
        if (found) fileName = found;
        else throw new Error('нет пригодного для браузера аудио в ответе');
      } catch (err: any) {
        const reason = shortError(err);
        failures.push(`${attempt.label}: ${reason}`);
        console.warn(`[Import ${importId}] ${attempt.label} failed: ${reason}`);
      } finally {
        downloadTimer.clear();
      }
    }

    if (!fileName) {
      throw new Error(`Ни один источник не отдал аудио — ${failures.join(' | ')}`);
    }

    const ext = path.extname(fileName).slice(1).toLowerCase();
    if (!PLAYBACK_AUDIO_EXTS.has(ext)) {
      throw new Error('Доступен только аудиопоток, который играет браузер (M4A/MP3/Opus/WebM)');
    }

    const filePath = path.join(tempDir, fileName);
    const stat = await fs.promises.stat(filePath);
    if (stat.size < 10 * 1024) {
      throw new Error('Скачанный файл слишком мал и не похож на аудио');
    }
    if (stat.size > 100 * 1024 * 1024) {
      throw new Error('Файл превышает лимит 100 МБ');
    }

    const header = Buffer.alloc(16);
    const handle = await fs.promises.open(filePath, 'r');
    try {
      await handle.read(header, 0, header.length, 0);
    } finally {
      await handle.close();
    }
    if (!checkAudioMagicBytes(header)) {
      throw new Error('Скачанный файл не является допустимым аудио');
    }

    const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    const safeBase = title.replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 80) || 'track';
    const safeFilename = `${safeBase}.${ext}`;
    const s3Key = `tracks/${trackId}_${safeFilename}`;
    uploadedKey = s3Key;

    // Use a Buffer rather than a stream: AWS SDK v3 adds aws-chunked framing
    // to streamed bodies, and the bundled S3 emulator stores those bytes as-is,
    // which makes Chromium see "10000\r\nID3..." instead of a valid MP3/M4A.
    const audioBuffer = await fs.promises.readFile(filePath);
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: s3Key,
      Body: audioBuffer,
      ContentLength: audioBuffer.length,
      ContentType: audioContentType(ext),
    }));

    const newTrack = {
      id: trackId,
      title,
      artist,
      filename: safeFilename,
      s3Key,
      userId,
      createdAt: new Date().toISOString(),
      source: 'import' as const,
      externalUrl: item.sourceUrl,
      externalId: item.sourceUrl,
      duration,
    };

    db.tracks.create(newTrack);
    uploadedKey = null;
    return newTrack;
  } catch (err) {
    if (uploadedKey) {
      try {
        await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: uploadedKey }));
      } catch {}
    }
    throw err;
  } finally {
    await Promise.all(
      downloadedFiles.map((name) => fs.promises.unlink(path.join(tempDir, name)).catch(() => {}))
    );
  }
}

// ---------------------------------------------------------------------------
// Progress endpoint (mounted before the global /api limiter)
// ---------------------------------------------------------------------------

progressRouter.get('/:id', authenticateToken, (req: AuthRequest, res: Response) => {
  pruneJobs();
  const job = jobs.get(req.params.id);
  if (!job || job.userId !== req.user!.userId) {
    return res.status(404).json({ error: 'Задача импорта не найдена' });
  }
  return res.json({
    id: job.id,
    status: job.status,
    stage: job.stage,
    current: job.current,
    total: job.total,
    message: job.message,
    imported: job.tracks.length,
    failed: job.failed,
    playlist: job.playlist,
    error: job.error,
    errorCode: job.errorCode,
  });
});

// ---------------------------------------------------------------------------
// Import endpoint
// ---------------------------------------------------------------------------

router.post('/import', authenticateToken, importLimiter, async (req: AuthRequest, res: Response) => {
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  const cookies = typeof req.body?.cookies === 'string' ? req.body.cookies.trim().slice(0, 8000) : '';
  const isTrackList = query.includes('\n');
  if (query.length < 3 || query.length > (isTrackList ? 20_000 : 300)) {
    return res.status(400).json({
      error: isTrackList
        ? 'Список слишком длинный (до 250 строк)'
        : 'Укажите название трека или ссылку (3–300 символов)',
    });
  }

  pruneJobs();
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const job: ImportJob = {
    id: jobId,
    userId: req.user!.userId,
    status: 'running',
    stage: 'meta',
    current: 0,
    total: 1,
    message: 'Получаем метаданные трека...',
    tracks: [],
    failed: 0,
    createdAt: Date.now(),
  };
  jobs.set(jobId, job);

  // Respond immediately so the UI can poll real progress while yt-dlp works.
  res.status(202).json({ jobId, message: 'Импорт начат' });

  void (async () => {
    try {
      const plan = await buildImportPlan(query, cookies);
      const collectionWord = plan.kind === 'list' ? 'Список' : 'Альбом';
      job.total = plan.items.length;
      job.stage = 'download';
      setProgress(job, {
        message: plan.playlistTitle
          ? `${collectionWord} «${plan.playlistTitle}» · 0 из ${plan.items.length} треков`
          : `Загружаем аудио в S3-облако...`,
      });

      // Collections are saved instantly as stream tracks: metadata is enriched
      // in parallel batches, while audio caching continues in the background.
      if (plan.items.length > 1 || plan.kind === 'list') {
        const savedIds = new Set<string>();
        const warmed = new Set<string>();

        const saveItem = (info: TrackInfo, index: number) => {
          const item = plan.items[index];
          if (!item) return undefined;
          const track = saveStreamImportTrack(info, item, job.userId);
          if (track && !savedIds.has(track.id)) {
            savedIds.add(track.id);
            job.tracks.push(track);
          }
          const warmKey = `${info.artist}::${info.title}`.toLowerCase();
          if (!warmed.has(warmKey)) {
            warmed.add(warmKey);
            enqueueWarmAudio(info);
          }
          // Report every finished track immediately instead of at the very end.
          setProgress(job, {
            current: job.tracks.length,
            message: plan.playlistTitle
              ? `${collectionWord} «${plan.playlistTitle}» · готово ${job.tracks.length} из ${plan.items.length}`
              : `Треки готовы: ${job.tracks.length} из ${plan.items.length}`,
          });
          return track;
        };

        const infos = await enrichPlanItems(
          plan.items,
          (done, total) => {
            setProgress(job, {
              current: done,
              message: plan.playlistTitle
                ? `${collectionWord} «${plan.playlistTitle}» · ${done} из ${total} треков`
                : `Обогащаем метаданные · ${done} из ${total}`,
            });
          },
          saveItem
        );

        // Final pass keeps the original playlist order (saves are idempotent).
        job.tracks = infos
          .map((info, index) => saveItem(info, index))
          .filter((track): track is any => Boolean(track));

        if (plan.playlistTitle && job.tracks.length > 0) {
          const playlist = {
            id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            title: plan.playlistTitle,
            userId: job.userId,
            trackIds: job.tracks.map((t) => t.id),
            createdAt: new Date().toISOString(),
          };
          db.playlists.create(playlist);
          job.playlist = playlist;
        }

        setProgress(job, {
          status: 'done',
          current: job.total,
          message: `Импортировано ${job.tracks.length} треков`,
        });

        return;
      }

      // 4 downloads in parallel, dispatched in playlist order, so the first
      // tracks (the ones a user starts playing) finish within seconds.
      const results: any[] = new Array(plan.items.length);
      let nextIndex = 0;
      const downloadWorker = async () => {
        while (true) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= plan.items.length) return;
          try {
            results[index] = await downloadAndPersistTrack(plan.items[index], job.userId, index + 1);
          } catch (err: any) {
            job.failed += 1;
            console.error(`[Import ${jobId}] Track ${index + 1} failed:`, err?.message || err);
          }
          // Refresh the library and progress after every single track.
          job.tracks = results.filter(Boolean);
          setProgress(job, {
            current: job.tracks.length + job.failed,
            message: plan.playlistTitle
              ? `Импортировано ${job.tracks.length} из ${plan.items.length} треков${job.failed ? ` (ошибок: ${job.failed})` : ''}...`
              : `Загружаем аудио в S3-облако...`,
          });
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(4, plan.items.length) }, () => downloadWorker())
      );

      if (!job.tracks.length) {
        throw new Error('Не удалось импортировать ни одного трека');
      }

      if (plan.playlistTitle && job.tracks.length > 0) {
        const playlist = {
          id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          title: plan.playlistTitle,
          userId: job.userId,
          trackIds: job.tracks.map((t) => t.id),
          createdAt: new Date().toISOString(),
        };
        db.playlists.create(playlist);
        job.playlist = playlist;
      }

      setProgress(job, {
        status: 'done',
        current: job.total,
        message: job.failed
          ? `Импортировано ${job.tracks.length} из ${job.total} треков (ошибок: ${job.failed})`
          : `Импортировано ${job.tracks.length} из ${job.total} треков`,
      });
    } catch (err: any) {
      console.error(`[Import ${jobId}] Failed:`, err?.message || err);
      setProgress(job, {
        status: 'error',
        errorCode: err instanceof MetadataError ? err.errorCode : undefined,
        error: publicError(err),
        message: publicError(err),
      });
    }
  })();
});

export default router;
