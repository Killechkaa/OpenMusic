import { Router, type Request, type Response } from 'express';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from './s3.js';
import { db, type Track } from './db.js';
import { ensureYtDlpBinary, createYtDlp } from './ytdlp.js';
import { resolveNetworkChannel, networkArgs, searchCandidates, shortError } from './downloader.js';
import { fetchJsonThroughCatalogProxy } from './catalogProxy.js';
import { audioContentType, checkAudioMagicBytes } from './audio.js';

const router = Router();

const tempDir = path.resolve(
  process.env.IMPORT_TEMP_DIR || path.join(process.cwd(), 'backend', 'temp')
);
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 24 * 1024 * 1024;
const MAX_ARTWORK_BYTES = 8 * 1024 * 1024;
const CATALOG_TIMEOUT = 12_000;
const RESOLVE_TIMEOUT = 95_000;

const ITUNES = 'https://itunes.apple.com';
const DEEZER = 'https://api.deezer.com';
const UA = 'OpenMusic/2.0 catalog';
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'mp4', 'aac', 'ogg', 'oga', 'opus', 'webm']);

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function cleanText(value: unknown, fallback = '', max = 220): string {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : fallback;
}

function safeDuration(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n < 86_400 ? Math.round(n) : undefined;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9а-яё]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function withTimeout(timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function fetchJson(url: string, timeoutMs = CATALOG_TIMEOUT): Promise<any> {
  // The Russian storefront is often unreachable directly. Reuse the same
  // auto-detected local proxy as yt-dlp (127.0.0.1:10808 / YTDLP_PROXY).
  if (/itunes\.apple\.com|applemarketingtools\.com|api\.deezer\.com/i.test(url)) {
    try {
      return await fetchJsonThroughCatalogProxy(url, timeoutMs);
    } catch {
      /* no local proxy or proxy failed — fall back to a direct request */
    }
  }
  const timer = withTimeout(timeoutMs);
  try {
    const response = await fetch(url, {
      signal: timer.signal,
      headers: { Accept: 'application/json', 'User-Agent': UA },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    timer.clear();
  }
}

function hiResArtwork(url: unknown): string | null {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  return url.replace(/\/\d+x\d+bb\.(jpg|jpeg|png|webp)$/i, '/600x600bb.$1');
}

/* ------------------------------------------------------------------ *
 * Metadata layer — iTunes (primary), Deezer (fallback)
 * ------------------------------------------------------------------ */

interface CatalogMeta {
  provider: string;
  externalId: string;
  title: string;
  artist: string;
  album?: string;
  artwork?: string | null;
  duration?: number;
  genre?: string;
  externalUrl?: string;
  previewUrl?: string;
}

interface CatalogCard extends CatalogMeta {
  id: string;
  filename: string;
  s3Key: string;
  userId: string;
  createdAt: string;
  source: 'catalog';
  resolved: false;
}

const ITUNES_GENRES: Record<string, number> = {
  'русский рэп': 18,
  'русский рэп / гиперпоп': 18,
  'russian rap': 18,
  русский: 18,
  гиперпоп: 18,
  hyperpop: 18,
  phonk: 18,
  фонк: 18,
  electronic: 7,
  electro: 7,
  edm: 7,
  dance: 17,
  house: 17,
  techno: 7,
  'hip-hop': 18,
  'hip hop': 18,
  'hip-hop/rap': 18,
  rap: 18,
  pop: 14,
  rock: 21,
  'r&b': 15,
  'r&b/soul': 15,
  'rnb': 15,
  soul: 15,
  jazz: 11,
  classical: 5,
  alternative: 20,
  indie: 20,
  metal: 21,
  country: 6,
  latin: 12,
  reggae: 24,
  soundtrack: 16,
  'singer/songwriter': 10,
  acoustic: 10,
  ambient: 20,
  'lo-fi': 20,
  lofi: 20,
};

const GENRE_SEARCH_TERMS: Record<string, string[]> = {
  'русский рэп': ['madk1d', 'Платина', 'Saluki'],
  'русский рэп / гиперпоп': ['madk1d', '9mice', 'Kai Angel'],
  'russian rap': ['madk1d', 'Платина', 'Saluki'],
  русский: ['madk1d', 'Платина', 'Saluki'],
  гиперпоп: ['madk1d', '9mice', 'CUPSIZE'],
  hyperpop: ['madk1d', '9mice', 'CUPSIZE'],
  phonk: ['фонк', 'shadowraze', 'madk1d'],
  фонк: ['фонк', 'shadowraze', 'madk1d'],
  electronic: ['electronic music mix', 'Daft Punk', 'Fred again'],
  'hip-hop/rap': ['hip hop hits', 'Kendrick Lamar', 'Drake'],
  pop: ['pop hits', 'Dua Lipa', 'Taylor Swift'],
  rock: ['rock anthems', 'Arctic Monkeys', 'Foo Fighters'],
  'r&b/soul': ['r&b soul', 'SZA', 'Frank Ocean'],
  jazz: ['jazz classics', 'Miles Davis', 'John Coltrane'],
  classical: ['classical piano', 'Bach', 'Beethoven'],
  ambient: ['ambient music', 'Brian Eno', 'Olafur Arnalds'],
  'lo-fi': ['lofi hip hop', 'Nujabes', 'Jinsang'],
  acoustic: ['acoustic songs', 'Bon Iver', 'Ed Sheeran acoustic'],
};

/**
 * Reliable seed for the Russian showcase. Apple's RU storefront and RSS are
 * sometimes rate-limited or unreachable, so these real tracks (with real
 * iTunes ids and covers) are always merged into the trend/genre results.
 * Playback still goes through yt-dlp → S3 like any other catalog card.
 */
const STARTER_TRACKS: CatalogMeta[] = [
  {
    provider: 'itunes', externalId: '1745309962', title: 'питер паркер', artist: 'madk1d',
    album: 'питер паркер - Single', genre: 'Альтернатива',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/6a/e6/7a/6ae67ab4-e390-376b-ea1e-4603dac0d823/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1786242915', title: '1 мая', artist: 'madk1d & CUPSIZE',
    album: 'Он сказал поехали!', genre: 'Гранж',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/d3/0f/d1/d30fd149-6546-e71e-f5e7-45a50a56cbb0/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1694212885', title: 'VULCAN', artist: '9mice',
    album: 'SOLOIST', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/63/62/f2/6362f2e4-448b-964b-48d9-574856ba1eb4/0.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1689253531', title: 'ALASKA', artist: '9mice',
    album: 'ASPHALT', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/b0/b9/8a/b0b98af3-8f8a-b54f-c95b-8c4c406269e3/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1821399325', title: 'Москва - Владивосток', artist: '9mice',
    album: 'Москва - Владивосток - Single', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/55/d0/17/55d0179f-ac25-746d-b355-de80a4ecd44a/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1889509012', title: 'Limousine Music', artist: 'Kai Angel',
    album: 'Limousine Music - Single', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/aa/63/2d/aa632d45-3871-33c8-0c76-2987e64333a8/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1736964156', title: 'GOD SYSTEM', artist: 'Kai Angel',
    album: 'GOD SYSTEM', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/4c/70/63/4c70635c-3987-4ca2-158a-99013c13fa41/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1595625748', title: 'DreamKeeperc', artist: 'FRIENDLY THUG 52 NGG',
    album: 'DreamKeeperc - Single', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/23/9d/6a/239d6ade-6837-a8d8-485f-b6af9727afaa/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1883086606', title: 'Maestro', artist: 'FRIENDLY THUG 52 NGG',
    album: 'Graf Monte-Cristo / Most Valuable Pirate', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/27/f5/cf/27f5cf6c-75fc-5fbc-84ae-a57b69bc2d44/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1765726956', title: 'Случайна', artist: 'Платина',
    album: 'Опиаты Круг', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/90/c9/4a/90c94af7-2b0d-3339-30e0-dca7d91cebf3/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1765726945', title: 'Все цветы вокруг меня цветут (feat. 104)', artist: 'Платина',
    album: 'Опиаты Круг', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/90/c9/4a/90c94af7-2b0d-3339-30e0-dca7d91cebf3/cover.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '1570312708', title: 'Стресс', artist: 'SALUKI & ЛСП',
    album: 'Стресс - Single', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/d5/96/e8d59670-164e-cab1-80b6-cc152e1e9656/3616405445178.jpg/100x100bb.jpg',
  },
  {
    provider: 'itunes', externalId: '6778730169', title: 'Лагерная', artist: 'FRIENDLY THUG 52 NGG & SALUKI',
    album: 'Лагерная - Single', genre: 'Хип-хоп',
    artwork: 'https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/2e/4c/a1/2e4ca176-3424-42fe-6274-f26a92093a48/0.jpg/100x100bb.jpg',
  },
];

function starterCatalog(limit: number): CatalogCard[] {
  return STARTER_TRACKS.slice(0, Math.max(1, Math.min(limit, STARTER_TRACKS.length)))
    .map((meta) => catalogCard(meta));
}

function starterSearch(query: string, limit: number): CatalogCard[] {
  const tokens = normalize(query).split(' ').filter((token) => token.length > 1);
  if (!tokens.length) return [];
  return STARTER_TRACKS
    .map((meta) => catalogCard(meta))
    .filter((card) => {
      const haystack = normalize(`${card.artist} ${card.title} ${card.album || ''}`);
      return tokens.some((token) => haystack.includes(token));
    })
    .slice(0, limit);
}

function genreKey(genre: string): string {
  return cleanText(genre, '', 80).toLowerCase().replace(/\s*\/\s*/g, '/');
}

function catalogCard(meta: CatalogMeta): CatalogCard {
  const provider = meta.provider || 'itunes';
  const title = cleanText(meta.title, 'Без названия');
  const artist = cleanText(meta.artist, 'Неизвестный исполнитель');
  const externalId = cleanText(meta.externalId, createHash('sha1').update(`${artist}|${title}`).digest('hex').slice(0, 16), 120);
  const safeBase = normalize(`${artist} ${title}`).slice(0, 60) || 'track';
  return {
    id: `${provider === 'itunes' ? 'itunes' : 'dz'}_${externalId}`,
    provider,
    externalId,
    title,
    artist,
    album: meta.album ? cleanText(meta.album, '', 200) : undefined,
    artwork: hiResArtwork(meta.artwork) || null,
    duration: safeDuration(meta.duration) || 0,
    genre: cleanText(meta.genre, '', 80) || undefined,
    externalUrl: meta.externalUrl,
    previewUrl: meta.previewUrl,
    filename: `${safeBase}.m4a`,
    s3Key: `catalog/${provider}/${externalId}`,
    userId: 'catalog',
    createdAt: new Date().toISOString(),
    source: 'catalog',
    resolved: false,
  };
}

function fromItunes(raw: any): CatalogCard | null {
  if (!raw || raw.trackId === undefined || raw.trackId === null) return null;
  const title = cleanText(raw.trackName, '');
  const artist = cleanText(raw.artistName, '');
  if (!title || !artist) return null;
  return catalogCard({
    provider: 'itunes',
    externalId: String(raw.trackId),
    title,
    artist,
    album: cleanText(raw.collectionName, ''),
    artwork: hiResArtwork(raw.artworkUrl100 || raw.artworkUrl60 || raw.artworkUrl30),
    duration: raw.trackTimeMillis ? Math.round(Number(raw.trackTimeMillis) / 1000) : 0,
    genre: cleanText(raw.primaryGenreName, ''),
    externalUrl: cleanText(raw.trackViewUrl, ''),
    previewUrl: cleanText(raw.previewUrl, ''),
  });
}

function rssEntries(feed: any): any[] {
  const entries = feed?.feed?.entry;
  if (!entries) return [];
  return Array.isArray(entries) ? entries : [entries];
}

function fromItunesRss(entry: any, fallbackGenre = ''): CatalogCard | null {
  const rawId = entry?.id?.attributes?.['im:id'] || String(entry?.id?.label || '').match(/[?&]i=(\d+)/)?.[1];
  const title = cleanText(entry?.['im:name']?.label, '');
  const artist = cleanText(entry?.['im:artist']?.label, '');
  if (!rawId || !title || !artist) return null;
  const images = Array.isArray(entry?.['im:image']) ? entry['im:image'] : [];
  return catalogCard({
    provider: 'itunes',
    externalId: String(rawId),
    title,
    artist,
    album: cleanText(entry?.['im:collection']?.['im:name']?.label, ''),
    artwork: hiResArtwork(images[images.length - 1]?.label),
    genre: cleanText(entry?.category?.attributes?.label, fallbackGenre),
    externalUrl: cleanText(entry?.id?.label, ''),
  });
}

async function itunesSearch(query: string, limit = 30, country = 'ru'): Promise<CatalogCard[]> {
  const q = cleanText(query, '', 200);
  if (!q) return [];
  const url = `${ITUNES}/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=${clampInt(limit, 1, 100, 30)}&country=${country}`;
  const data = await fetchJson(url, 15_000);
  const list: any[] = Array.isArray(data?.results) ? data.results : [];
  return list.map(fromItunes).filter((item): item is CatalogCard => !!item);
}

/** Merge metadata batches, keeping the first (Russian) batch on top. */
function mergeCatalog(batches: CatalogCard[][], limit: number): CatalogCard[] {
  const seen = new Set<string>();
  const merged: CatalogCard[] = [];
  for (const batch of batches) {
    for (const track of batch) {
      if (seen.has(track.externalId)) continue;
      seen.add(track.externalId);
      merged.push(track);
      if (merged.length >= limit) return merged;
    }
  }
  return merged;
}

/**
 * Russian storefront first (finds madk1d, 9mice, Kai Angel, Платина, Saluki…),
 * topped up from the US storefront when the RU catalogue is thin.
 */
async function itunesSearchPrimary(query: string, limit = 30): Promise<CatalogCard[]> {
  const ru = await itunesSearch(query, limit, 'ru').catch(() => []);
  if (ru.length >= Math.min(5, limit)) return ru.slice(0, limit);
  const us = await itunesSearch(query, limit, 'us').catch(() => []);
  return mergeCatalog([ru, us], limit);
}

async function itunesTrending(limit: number): Promise<CatalogCard[]> {
  const n = clampInt(limit, 1, 100, 50);

  try {
    const feed = await fetchJson(`${ITUNES}/ru/rss/topsongs/limit=${n}/json`, 15_000);
    const tracks = rssEntries(feed)
      .map((entry) => fromItunesRss(entry))
      .filter((item): item is CatalogCard => !!item);
    if (tracks.length) return tracks.slice(0, n);
  } catch {
    /* US chart below is the backup */
  }

  try {
    const feed = await fetchJson(
      `https://rss.applemarketingtools.com/api/v2/ru/music/most-played/${n}/songs.json`,
      15_000
    );
    const results: any[] = Array.isArray(feed?.feed?.results) ? feed.feed.results : [];
    const tracks = results
      .map((raw) => {
        const externalId = String(raw?.url || '').match(/[?&]i=(\d+)/)?.[1];
        if (!externalId) return null;
        return catalogCard({
          provider: 'itunes',
          externalId,
          title: cleanText(raw?.name, ''),
          artist: cleanText(raw?.artistName, ''),
          album: cleanText(raw?.collectionName, ''),
          artwork: hiResArtwork(raw?.artworkUrl100),
          genre: cleanText(raw?.genres?.[0]?.name, ''),
          externalUrl: cleanText(raw?.url, ''),
        });
      })
      .filter((item): item is CatalogCard => !!item);
    if (tracks.length) return tracks;
  } catch {
    /* global chart below */
  }

  const feed = await fetchJson(`${ITUNES}/us/rss/topsongs/limit=${n}/json`, 15_000);
  return rssEntries(feed)
    .map((entry) => fromItunesRss(entry))
    .filter((item): item is CatalogCard => !!item);
}

async function itunesGenre(genre: string, limit: number): Promise<CatalogCard[]> {
  const key = genreKey(genre);
  const n = clampInt(limit, 1, 100, 50);
  const genreId = ITUNES_GENRES[key];

  if (genreId) {
    for (const country of ['ru', 'us']) {
      try {
        const feed = await fetchJson(
          `${ITUNES}/${country}/rss/topsongs/genre=${genreId}/limit=${n}/json`,
          15_000
        );
        const tracks = rssEntries(feed)
          .map((entry) => fromItunesRss(entry, genre))
          .filter((item): item is CatalogCard => !!item);
        if (tracks.length >= 6) return tracks;
      } catch {
        /* fall through to text search */
      }
    }
  }

  const terms = GENRE_SEARCH_TERMS[key] || [genre, `${genre} music`];
  const batches = await Promise.allSettled(
    terms.slice(0, 3).map((term) => itunesSearch(term, Math.ceil(n / 2), 'ru'))
  );
  const merged: CatalogCard[] = [];
  for (const batch of batches) {
    if (batch.status !== 'fulfilled') continue;
    for (const track of batch.value) merged.push({ ...track, genre: track.genre || genre });
  }
  return mergeCatalog([merged], n);
}

function fromDeezer(raw: any): CatalogCard | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  const title = cleanText(raw.title, '');
  const artist = cleanText(raw.artist?.name, '');
  if (!title || !artist) return null;
  return catalogCard({
    provider: 'deezer',
    externalId: String(raw.id),
    title,
    artist,
    album: cleanText(raw.album?.title, ''),
    artwork: hiResArtwork(raw.album?.cover_xl || raw.album?.cover_big || raw.album?.cover_medium),
    duration: safeDuration(raw.duration),
    genre: cleanText(raw.genre || '', ''),
    externalUrl: cleanText(raw.link, ''),
    previewUrl: cleanText(raw.preview, ''),
  });
}

async function deezerSearch(query: string, limit = 30): Promise<CatalogCard[]> {
  const data = await fetchJson(
    `${DEEZER}/search?q=${encodeURIComponent(query)}&limit=${clampInt(limit, 1, 100, 30)}`,
    10_000
  );
  const list: any[] = Array.isArray(data?.data) ? data.data : [];
  return list.map(fromDeezer).filter((item): item is CatalogCard => !!item);
}

/* ------------------------------------------------------------------ *
 * GET metadata endpoints
 * ------------------------------------------------------------------ */

router.get('/trending', async (req, res) => {
  const limit = clampInt(req.query.limit, 1, 100, 50);
  try {
    let chart: CatalogCard[] = [];
    try {
      chart = await itunesTrending(limit);
    } catch (err: any) {
      console.warn('[Catalog] live chart unavailable:', err?.message || err);
    }
    let tracks = mergeCatalog([starterCatalog(limit), chart], limit);
    let source = chart.length ? 'itunes-ru+starter' : 'starter';
    if (!tracks.length) {
      tracks = await deezerSearch('top hits', limit);
      source = 'deezer';
    }
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
      tracks,
      total: tracks.length,
      source,
      country: 'ru',
      updatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[Catalog] trending failed:', err?.message || err);
    const fallback = starterCatalog(limit);
    if (fallback.length) {
      return res.json({ tracks: fallback, total: fallback.length, source: 'starter', country: 'ru' });
    }
    return res.status(502).json({ error: 'Не удалось загрузить чарты. Проверьте подключение к интернету.' });
  }
});

router.get('/genre/:genre', async (req, res) => {
  const genre = cleanText(req.params.genre, '', 60);
  if (!genre) return res.status(400).json({ error: 'Не указан жанр' });
  const limit = clampInt(req.query.limit, 1, 100, 50);
  try {
    const key = genreKey(genre);
    const russian = /рус|russian|rap|рэп|хип|hip|hyper|гипер|phonk|фонк/.test(key);
    let live: CatalogCard[] = [];
    try {
      live = await itunesGenre(genre, limit);
    } catch (err: any) {
      console.warn('[Catalog] live genre unavailable:', err?.message || err);
    }
    let tracks = russian
      ? mergeCatalog([starterCatalog(limit), live], limit)
      : live;
    let source = russian ? (live.length ? 'itunes-ru+starter' : 'starter') : 'itunes-ru';
    if (!tracks.length) {
      tracks = await deezerSearch(genre, limit);
      source = 'deezer';
    }
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
      tracks,
      total: tracks.length,
      source,
      genre,
      country: 'ru',
      updatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[Catalog] genre failed:', err?.message || err);
    const fallback = starterCatalog(limit);
    if (fallback.length) {
      return res.json({ tracks: fallback, total: fallback.length, source: 'starter', genre, country: 'ru' });
    }
    return res.status(502).json({ error: `Не удалось загрузить жанр «${genre}»` });
  }
});

router.get('/search', async (req, res) => {
  const query = cleanText(req.query.q || req.query.query, '', 200);
  const limit = clampInt(req.query.limit, 1, 100, 40);
  if (query.length < 2) return res.json({ tracks: [], total: 0, source: 'none', query });
  const seed = starterSearch(query, limit);
  try {
    let live: CatalogCard[] = [];
    try {
      live = await itunesSearchPrimary(query, limit);
    } catch (err: any) {
      console.warn('[Catalog] live search unavailable:', err?.message || err);
    }
    let tracks = mergeCatalog([seed, live], limit);
    let source = live.length ? 'itunes-ru+starter' : 'starter';
    if (!tracks.length) {
      tracks = await deezerSearch(query, limit);
      source = 'deezer';
    }
    res.set('Cache-Control', 'public, max-age=120');
    return res.json({ tracks, total: tracks.length, source, country: 'ru', query });
  } catch (err: any) {
    console.error('[Catalog] search failed:', err?.message || err);
    if (seed.length) return res.json({ tracks: seed, total: seed.length, source: 'starter', query });
    return res.status(502).json({ error: 'Не удалось выполнить поиск по каталогу' });
  }
});

/* ------------------------------------------------------------------ *
 * yt-dlp → S3 cache
 * ------------------------------------------------------------------ */

function resolveKey(meta: CatalogMeta): string {
  if (meta.provider && meta.externalId) return `${meta.provider}:${meta.externalId}`;
  const digest = createHash('sha1').update(`${normalize(meta.artist)}|${normalize(meta.title)}`).digest('hex');
  return `query:${digest.slice(0, 24)}`;
}

function findCached(key: string): Track | undefined {
  const tracks = db.tracks.findAll();
  for (let i = tracks.length - 1; i >= 0; i -= 1) {
    const track = tracks[i];
    if (track.source === 'catalog' && track.externalId === key && track.s3Key?.startsWith('tracks/')) {
      return track;
    }
  }
  return undefined;
}

async function objectExists(key: string): Promise<boolean> {
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
    return true;
  } catch {
    return false;
  }
}

async function enrichMeta(meta: CatalogMeta): Promise<CatalogMeta> {
  const result: CatalogMeta = { ...meta };

  if (meta.provider === 'itunes' && meta.externalId) {
    try {
      const data = await fetchJson(
        `${ITUNES}/lookup?id=${encodeURIComponent(meta.externalId)}&entity=song&country=ru`,
        10_000
      );
      const raw = (data?.results || []).find((item: any) => String(item?.trackId) === meta.externalId)
        || data?.results?.[0];
      if (raw) {
        result.title = cleanText(raw.trackName, result.title);
        result.artist = cleanText(raw.artistName, result.artist);
        result.album = result.album || cleanText(raw.collectionName, '');
        result.artwork = result.artwork || hiResArtwork(raw.artworkUrl100);
        result.duration = result.duration || (raw.trackTimeMillis ? Math.round(Number(raw.trackTimeMillis) / 1000) : undefined);
        result.genre = result.genre || cleanText(raw.primaryGenreName, '');
        result.previewUrl = cleanText(raw.previewUrl, '') || undefined;
        result.externalUrl = result.externalUrl || cleanText(raw.trackViewUrl, '');
      }
    } catch {
      /* search fallback below */
    }
  }

  if (meta.provider === 'deezer' && meta.externalId) {
    try {
      const raw = await fetchJson(`${DEEZER}/track/${encodeURIComponent(meta.externalId)}`, 10_000);
      if (raw && raw.id) {
        result.album = result.album || cleanText(raw.album?.title, '');
        result.artwork = result.artwork || hiResArtwork(raw.album?.cover_xl || raw.album?.cover_big);
        result.duration = result.duration || safeDuration(raw.duration);
        result.previewUrl = cleanText(raw.preview, '') || undefined;
        result.externalUrl = result.externalUrl || cleanText(raw.link, '');
      }
    } catch {
      /* search fallback below */
    }
  }

  if (!result.previewUrl || !result.artwork) {
    try {
      const found = await itunesSearch(`${result.artist} ${result.title}`, 6);
      const needle = normalize(result.title);
      const exact = found.find((item) => normalize(item.title) === needle) || found[0];
      if (exact) {
        result.artwork = result.artwork || exact.artwork;
        result.previewUrl = result.previewUrl || exact.previewUrl;
        result.duration = result.duration || exact.duration;
        result.album = result.album || exact.album;
        result.genre = result.genre || exact.genre;
        result.externalUrl = result.externalUrl || exact.externalUrl;
      }
    } catch {
      /* preview fallback will report a clear error */
    }
  }

  return result;
}

/** Only cache covers that come from the two metadata providers. */
const ARTWORK_HOST = /(^|\.)(mzstatic\.com|dzcdn\.net)$/i;

async function cacheArtwork(track: Track, url?: string | null): Promise<string | null> {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !ARTWORK_HOST.test(parsed.hostname)) return null;
  } catch {
    return null;
  }
  const timer = withTimeout(12_000);
  try {
    const response = await fetch(url, {
      signal: timer.signal,
      headers: { Accept: 'image/*', 'User-Agent': UA },
      redirect: 'follow',
    });
    if (!response.ok) return null;
    try {
      if (!ARTWORK_HOST.test(new URL(response.url).hostname)) return null;
    } catch {
      return null;
    }
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_ARTWORK_BYTES) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 512 || buffer.length > MAX_ARTWORK_BYTES) return null;
    const type = String(response.headers.get('content-type') || '');
    const ext = /png/i.test(type) ? 'png' : /webp/i.test(type) ? 'webp' : 'jpg';
    const key = `artwork/${track.id}.${ext}`;
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentLength: buffer.length,
      ContentType: type.startsWith('image/') ? type.split(';')[0] : `image/${ext}`,
    }));
    return key;
  } catch {
    return null;
  } finally {
    timer.clear();
  }
}

interface DownloadedAudio {
  buffer: Buffer;
  ext: string;
  preview: boolean;
}

function removeTempFiles(prefix: string) {
  try {
    for (const name of fs.readdirSync(tempDir)) {
      if (name.startsWith(`${prefix}.`)) {
        fs.promises.unlink(path.join(tempDir, name)).catch(() => {});
      }
    }
  } catch {
    /* temp dir is best effort */
  }
}

async function downloadWithYtDlp(meta: CatalogMeta): Promise<DownloadedAudio> {
  const binaryPath = await ensureYtDlpBinary();
  const ytdlp = createYtDlp(binaryPath);
  const channel = await resolveNetworkChannel();
  const search = `${meta.artist} - ${meta.title}`.slice(0, 240);
  const attempts = searchCandidates(search);
  const failures: string[] = [];

  fs.mkdirSync(tempDir, { recursive: true });

  for (const attempt of attempts) {
    const jobId = `cat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const outputTemplate = path.join(tempDir, `${jobId}.%(ext)s`);
    const timer = withTimeout(RESOLVE_TIMEOUT);

    try {
      await ytdlp.execPromise(
        [
          attempt.target,
          '-f', 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[acodec=aac]/bestaudio',
          '--no-playlist',
          ...networkArgs(channel, { youtube: attempt.kind === 'youtube' }),
          '-o', outputTemplate,
        ],
        { maxBuffer: 16 * 1024 * 1024 },
        timer.signal
      );

      const file = fs.readdirSync(tempDir).find((name) => {
        if (!name.startsWith(`${jobId}.`) || name.endsWith('.part')) return false;
        return AUDIO_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase());
      });
      if (!file) throw new Error('yt-dlp не нашёл аудиофайл');

      const filePath = path.join(tempDir, file);
      const stat = await fs.promises.stat(filePath);
      if (stat.size < 10 * 1024) throw new Error('Скачанный файл слишком мал');
      if (stat.size > MAX_AUDIO_BYTES) throw new Error('Файл превышает лимит 100 МБ');

      const buffer = await fs.promises.readFile(filePath);
      if (!checkAudioMagicBytes(buffer.subarray(0, 32))) {
        throw new Error('Скачанный файл не является аудио');
      }
      return { buffer, ext: path.extname(file).slice(1).toLowerCase(), preview: false };
    } catch (err: any) {
      const reason = shortError(err);
      failures.push(`${attempt.label}: ${reason}`);
      console.warn(`[Catalog] ${attempt.label} failed for "${search}": ${reason}`);
    } finally {
      timer.clear();
      removeTempFiles(jobId);
    }
  }

  throw new Error(`Ни один источник не отдал аудио — ${failures.join(' | ')}`.slice(0, 600));
}

async function downloadPreview(meta: CatalogMeta): Promise<DownloadedAudio> {
  let previewUrl = meta.previewUrl;
  if (!previewUrl) {
    const enriched = await enrichMeta(meta);
    previewUrl = enriched.previewUrl;
  }
  if (!previewUrl) throw new Error('Для этого трека недоступен аудиопоток');

  const timer = withTimeout(30_000);
  try {
    const response = await fetch(previewUrl, {
      signal: timer.signal,
      headers: { Accept: 'audio/*', 'User-Agent': UA },
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`Превью ответило HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_PREVIEW_BYTES) throw new Error('Превью слишком большое');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 10 * 1024) throw new Error('Превью пустое');
    if (buffer.length > MAX_PREVIEW_BYTES) throw new Error('Превью слишком большое');
    if (!checkAudioMagicBytes(buffer.subarray(0, 32))) {
      throw new Error('Превью не является аудио');
    }
    return { buffer, ext: 'm4a', preview: true };
  } finally {
    timer.clear();
  }
}

function persistResolvedTrack(
  meta: CatalogMeta,
  key: string,
  audio: DownloadedAudio,
  existing?: Track
): { record: Track; s3Key: string; audio: DownloadedAudio } {
  const trackId = existing?.id || `trk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const safeBase = normalize(`${meta.artist} ${meta.title}`).slice(0, 70) || 'catalog-track';
  const filename = `${safeBase}.${audio.ext}`;
  const s3Key = existing?.s3Key?.startsWith('tracks/')
    ? existing.s3Key
    : `tracks/${trackId}_${filename}`;

  const record: Track = {
    id: trackId,
    title: cleanText(meta.title, 'Трек из каталога'),
    artist: cleanText(meta.artist, 'Неизвестный исполнитель'),
    album: meta.album ? cleanText(meta.album, '', 200) : undefined,
    filename,
    s3Key,
    userId: 'catalog',
    createdAt: new Date().toISOString(),
    source: 'catalog',
    provider: meta.provider,
    externalId: key,
    externalUrl: meta.externalUrl,
    artwork: meta.artwork || null,
    duration: meta.duration,
    genre: meta.genre,
    preview: audio.preview,
  };

  return { record, s3Key, audio };
}

async function resolveRemoteTrack(meta: CatalogMeta): Promise<{ track: Track; cached: boolean }> {
  const key = resolveKey(meta);
  const cachedTrack = findCached(key);
  if (cachedTrack && await objectExists(cachedTrack.s3Key)) {
    return { track: cachedTrack, cached: true };
  }

  const enriched = await enrichMeta(meta);
  let audio: DownloadedAudio | null = null;
  let ytDlpError: any = null;

  try {
    audio = await downloadWithYtDlp(enriched);
  } catch (err: any) {
    ytDlpError = err;
    console.warn('[Catalog] yt-dlp failed, using preview fallback:', err?.message || err);
    audio = await downloadPreview(enriched);
  }

  const pending = persistResolvedTrack(enriched, key, audio, cachedTrack);
  const { record, s3Key } = pending;

  try {
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: s3Key,
      Body: audio.buffer,
      ContentLength: audio.buffer.length,
      ContentType: audioContentType(audio.ext),
    }));

    const artworkKey = await cacheArtwork(record, enriched.artwork);
    const finalRecord: Track = { ...record, artworkKey };
    if (cachedTrack) db.tracks.update(finalRecord);
    else db.tracks.create(finalRecord);
    return { track: finalRecord, cached: false };
  } catch (err: any) {
    try {
      await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: s3Key }));
    } catch {}
    throw new Error(
      ytDlpError
        ? `Не удалось ни скачать трек через yt-dlp, ни сохранить превью: ${err?.message || err}`
        : `Не удалось сохранить аудио в S3: ${err?.message || err}`
    );
  }
}

const inflight = new Map<string, Promise<{ track: Track; cached: boolean }>>();

async function resolveWithLock(meta: CatalogMeta) {
  const key = resolveKey(meta);
  const running = inflight.get(key);
  if (running) return running;
  const promise = resolveRemoteTrack(meta).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

function metaFromInput(raw: any): CatalogMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanText(raw.title, '', 200);
  if (!title) return null;
  let provider = raw.provider === 'deezer' ? 'deezer' : raw.provider === 'itunes' ? 'itunes' : '';
  let externalId = cleanText(
    raw.externalId ?? String(raw.id || '').replace(/^(itunes|dz)_/, ''),
    '',
    120
  );

  // Records stored in the DB keep the resolve key ("itunes:123"), while
  // metadata cards use the bare provider id. Accept both shapes so a cached
  // track is never downloaded twice.
  const prefixed = externalId.match(/^(itunes|deezer|dz):(.+)$/i);
  if (prefixed) {
    if (!provider) provider = prefixed[1].toLowerCase() === 'itunes' ? 'itunes' : 'deezer';
    externalId = prefixed[2];
  }

  return {
    provider,
    externalId,
    title,
    artist: cleanText(raw.artist, 'Неизвестный исполнитель', 200),
    album: cleanText(raw.album, '', 200) || undefined,
    artwork: hiResArtwork(raw.artwork),
    duration: safeDuration(raw.duration),
    genre: cleanText(raw.genre, '', 80) || undefined,
    externalUrl: typeof raw.externalUrl === 'string' && /^https?:\/\//i.test(raw.externalUrl)
      ? raw.externalUrl.slice(0, 500)
      : undefined,
  };
}

export const playRemoteHandler = async (req: Request, res: Response) => {
  const meta = metaFromInput(req.body || {});
  if (!meta) return res.status(400).json({ error: 'Не переданы метаданные трека' });

  try {
    const { track, cached } = await resolveWithLock(meta);
    return res.json({
      track,
      streamUrl: `/api/tracks/${encodeURIComponent(track.id)}/stream`,
      cached,
      preview: !!track.preview,
      provider: track.provider,
    });
  } catch (err: any) {
    const message = String(err?.message || err);
    console.error('[Catalog] resolve failed:', message);
    if (/aborted|timeout/i.test(message)) {
      return res.status(504).json({ error: 'Загрузка трека заняла слишком много времени. Попробуйте ещё раз.' });
    }
    return res.status(502).json({ error: message || 'Не удалось подготовить аудиопоток' });
  }
};

router.post('/play', playRemoteHandler);

router.post('/resolve', playRemoteHandler);

/** GET alias that resolves and then hands the player a Range-capable stream. */
router.get('/stream', async (req, res) => {
  const meta = metaFromInput(req.query || {});
  if (!meta) return res.status(400).json({ error: 'Не переданы метаданные трека' });
  try {
    const { track } = await resolveWithLock(meta);
    return res.redirect(302, `/api/tracks/${encodeURIComponent(track.id)}/stream`);
  } catch (err: any) {
    return res.status(502).json({ error: String(err?.message || err) });
  }
});

/** Cached cover art (stored in S3 next to the audio). */
router.get('/artwork/:trackId', async (req, res) => {
  const track = db.tracks.findById(String(req.params.trackId || ''));
  if (!track?.artworkKey) return res.status(404).json({ error: 'Обложка не найдена' });
  try {
    const object = await s3Client.send(new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: track.artworkKey,
    }));
    if (!object.Body) return res.status(404).end();
    res.set({
      'Content-Type': object.ContentType || 'image/jpeg',
      'Cache-Control': 'public, max-age=604800',
    });
    const stream = object.Body as any;
    res.on('close', () => stream?.destroy?.());
    stream.pipe(res);
  } catch {
    return res.status(404).json({ error: 'Обложка не найдена' });
  }
});

export default router;
