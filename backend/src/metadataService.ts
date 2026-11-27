import { fetchJsonThroughCatalogProxy } from './catalogProxy.js';

/**
 * Public metadata layer: iTunes Search API (primary) and Deezer (fallback).
 * Everything is normalized into a single lightweight "stream card" shape and
 * cached in memory for 30 minutes, so charts open instantly and the upstream
 * rate limits are never hit by a busy player.
 */

const ITUNES = 'https://itunes.apple.com';
const DEEZER = 'https://api.deezer.com';
const UA = 'OpenMusic/2.0 catalog';
const REQUEST_TIMEOUT = 15_000;
const CACHE_TTL = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

export interface StreamTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationMs: number;
  /** Duration in seconds — kept for the existing player contract. */
  duration: number;
  coverUrl: string | null;
  source: 'stream';
  provider: 'itunes' | 'deezer';
  externalId: string;
  genre?: string;
  externalUrl?: string;
  previewUrl?: string;
}

interface CacheEntry {
  expiresAt: number;
  value: Promise<unknown>;
}

const cache = new Map<string, CacheEntry>();

function pruneCache(): void {
  if (cache.size <= CACHE_MAX_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function cached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;

  const value = loader().catch((err) => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL, value });
  pruneCache();
  return value;
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function cleanText(value: unknown, fallback = '', max = 220): string {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : fallback;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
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

async function fetchJson(url: string, timeoutMs = REQUEST_TIMEOUT): Promise<any> {
  // Metadata providers may be blocked from a direct connection. Reuse the
  // same auto-detected local proxy as yt-dlp (10808 / YTDLP_PROXY).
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

/** iTunes artwork is served in many sizes; always request the 600x600 cover. */
function hiResArtwork(url: unknown): string | null {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  return url.replace(/\/\d+x\d+bb\.(jpg|jpeg|png|webp)$/i, '/600x600bb.$1');
}

function makeId(provider: string, externalId: string): string {
  return `${provider}_${externalId}`;
}

/* ------------------------------------------------------------------ *
 * iTunes
 * ------------------------------------------------------------------ */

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
  rnb: 15,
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

function genreKey(genre: string): string {
  return cleanText(genre, '', 80).toLowerCase().replace(/\s*\/\s*/g, '/');
}

function fromItunes(raw: any): StreamTrack | null {
  if (!raw || raw.trackId === undefined || raw.trackId === null) return null;
  const title = cleanText(raw.trackName, '');
  const artist = cleanText(raw.artistName, '');
  if (!title || !artist) return null;
  const durationMs = Number(raw.trackTimeMillis) > 0 ? Math.round(Number(raw.trackTimeMillis)) : 0;
  const externalId = String(raw.trackId);
  return {
    id: makeId('itunes', externalId),
    title,
    artist,
    album: cleanText(raw.collectionName, '') || undefined,
    durationMs,
    duration: Math.round(durationMs / 1000),
    coverUrl: hiResArtwork(raw.artworkUrl100 || raw.artworkUrl60 || raw.artworkUrl30),
    source: 'stream',
    provider: 'itunes',
    externalId,
    genre: cleanText(raw.primaryGenreName, '') || undefined,
    externalUrl: cleanText(raw.trackViewUrl, '') || undefined,
    previewUrl: cleanText(raw.previewUrl, '') || undefined,
  };
}

function fromItunesRss(entry: any, fallbackGenre = ''): StreamTrack | null {
  const rawId = entry?.id?.attributes?.['im:id']
    || String(entry?.id?.label || '').match(/[?&]i=(\d+)/)?.[1];
  const title = cleanText(entry?.['im:name']?.label, '');
  const artist = cleanText(entry?.['im:artist']?.label, '');
  if (!rawId || !title || !artist) return null;
  const images = Array.isArray(entry?.['im:image']) ? entry['im:image'] : [];
  const externalId = String(rawId);
  return {
    id: makeId('itunes', externalId),
    title,
    artist,
    album: cleanText(entry?.['im:collection']?.['im:name']?.label, '') || undefined,
    durationMs: 0,
    duration: 0,
    coverUrl: hiResArtwork(images[images.length - 1]?.label),
    source: 'stream',
    provider: 'itunes',
    externalId,
    genre: cleanText(entry?.category?.attributes?.label, fallbackGenre) || undefined,
    externalUrl: cleanText(entry?.id?.label, '') || undefined,
  };
}

function rssEntries(feed: any): any[] {
  const entries = feed?.feed?.entry;
  if (!entries) return [];
  return Array.isArray(entries) ? entries : [entries];
}

async function itunesSearch(query: string, limit = 60, country = 'ru'): Promise<StreamTrack[]> {
  const q = cleanText(query, '', 200);
  if (!q) return [];
  const url = `${ITUNES}/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=${clampInt(limit, 1, 100, 60)}&country=${country}`;
  const data = await fetchJson(url);
  const list: any[] = Array.isArray(data?.results) ? data.results : [];
  return list.map(fromItunes).filter((item): item is StreamTrack => !!item);
}

/** Merge batches, keeping the first (Russian storefront) batch on top. */
function mergeTracks(batches: StreamTrack[][], limit: number): StreamTrack[] {
  const seen = new Set<string>();
  const merged: StreamTrack[] = [];
  for (const batch of batches) {
    for (const track of batch) {
      const key = normalize(`${track.artist} ${track.title}`);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(track);
      if (merged.length >= limit) return merged;
    }
  }
  return merged;
}

async function itunesSearchPrimary(query: string, limit = 30): Promise<StreamTrack[]> {
  const ru = await itunesSearch(query, limit, 'ru').catch(() => []);
  if (ru.length >= Math.min(5, limit)) return ru.slice(0, limit);
  const us = await itunesSearch(query, limit, 'us').catch(() => []);
  return mergeTracks([ru, us], limit);
}

async function itunesTrending(limit: number): Promise<StreamTrack[]> {
  const n = clampInt(limit, 1, 100, 60);

  try {
    const feed = await fetchJson(`${ITUNES}/ru/rss/topsongs/limit=${n}/json`);
    const tracks = rssEntries(feed)
      .map((entry) => fromItunesRss(entry))
      .filter((item): item is StreamTrack => !!item);
    if (tracks.length) return tracks.slice(0, n);
  } catch {
    /* marketing-tools feed below is the backup */
  }

  try {
    const feed = await fetchJson(
      `https://rss.applemarketingtools.com/api/v2/ru/music/most-played/${n}/songs.json`,
    );
    const results: any[] = Array.isArray(feed?.feed?.results) ? feed.feed.results : [];
    const tracks = results
      .map((raw): StreamTrack | null => {
        const externalId = String(raw?.url || '').match(/[?&]i=(\d+)/)?.[1];
        if (!externalId) return null;
        return {
          id: makeId('itunes', externalId),
          title: cleanText(raw?.name, ''),
          artist: cleanText(raw?.artistName, ''),
          album: cleanText(raw?.collectionName, '') || undefined,
          durationMs: 0,
          duration: 0,
          coverUrl: hiResArtwork(raw?.artworkUrl100),
          source: 'stream' as const,
          provider: 'itunes' as const,
          externalId,
          genre: cleanText(raw?.genres?.[0]?.name, '') || undefined,
          externalUrl: cleanText(raw?.url, '') || undefined,
        };
      })
      .filter((item): item is StreamTrack => !!item && !!item.title && !!item.artist);
    if (tracks.length) return tracks;
  } catch {
    /* US chart below is the last iTunes fallback */
  }

  const feed = await fetchJson(`${ITUNES}/us/rss/topsongs/limit=${n}/json`);
  return rssEntries(feed)
    .map((entry) => fromItunesRss(entry))
    .filter((item): item is StreamTrack => !!item);
}

/** Global chart: US/GB storefronts first, Deezer chart as the fallback. */
async function itunesWorldChart(limit: number): Promise<StreamTrack[]> {
  const n = clampInt(limit, 1, 100, 60);
  for (const country of ['us', 'gb']) {
    try {
      const feed = await fetchJson(`${ITUNES}/${country}/rss/topsongs/limit=${n}/json`);
      const tracks = rssEntries(feed)
        .map((entry) => fromItunesRss(entry))
        .filter((item): item is StreamTrack => !!item);
      if (tracks.length) return tracks.slice(0, n);
    } catch {
      /* next storefront / Deezer below */
    }
  }
  return deezerChart(n);
}

async function itunesGenre(genre: string, limit: number): Promise<StreamTrack[]> {
  const key = genreKey(genre);
  const n = clampInt(limit, 1, 100, 50);
  const genreId = ITUNES_GENRES[key];

  if (genreId) {
    for (const country of ['ru', 'us']) {
      try {
        const feed = await fetchJson(
          `${ITUNES}/${country}/rss/topsongs/genre=${genreId}/limit=${n}/json`,
        );
        const tracks = rssEntries(feed)
          .map((entry) => fromItunesRss(entry, genre))
          .filter((item): item is StreamTrack => !!item);
        if (tracks.length >= 6) return tracks.slice(0, n);
      } catch {
        /* fall through to text search */
      }
    }
  }

  const terms = GENRE_SEARCH_TERMS[key] || [genre, `${genre} music`];
  const batches = await Promise.allSettled(
    terms.slice(0, 3).map((term) => itunesSearch(term, Math.ceil(n / 2), 'ru')),
  );
  const merged: StreamTrack[] = [];
  for (const batch of batches) {
    if (batch.status !== 'fulfilled') continue;
    for (const track of batch.value) {
      merged.push({ ...track, genre: track.genre || genre });
    }
  }
  return mergeTracks([merged], n);
}

/* ------------------------------------------------------------------ *
 * Deezer fallback
 * ------------------------------------------------------------------ */

function fromDeezer(raw: any): StreamTrack | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  const title = cleanText(raw.title, '');
  const artist = cleanText(raw.artist?.name, '');
  if (!title || !artist) return null;
  const duration = Number(raw.duration) > 0 ? Math.round(Number(raw.duration)) : 0;
  const externalId = String(raw.id);
  return {
    id: makeId('deezer', externalId),
    title,
    artist,
    album: cleanText(raw.album?.title, '') || undefined,
    durationMs: duration * 1000,
    duration,
    coverUrl: hiResArtwork(raw.album?.cover_xl || raw.album?.cover_big || raw.album?.cover_medium),
    source: 'stream',
    provider: 'deezer',
    externalId,
    genre: cleanText(raw.genre || '', '') || undefined,
    externalUrl: cleanText(raw.link, '') || undefined,
    previewUrl: cleanText(raw.preview, '') || undefined,
  };
}

async function deezerSearch(query: string, limit = 60): Promise<StreamTrack[]> {
  const data = await fetchJson(
    `${DEEZER}/search?q=${encodeURIComponent(query)}&limit=${clampInt(limit, 1, 100, 60)}`,
  );
  const list: any[] = Array.isArray(data?.data) ? data.data : [];
  return list.map(fromDeezer).filter((item): item is StreamTrack => !!item);
}

async function deezerChart(limit: number): Promise<StreamTrack[]> {
  const data = await fetchJson(`${DEEZER}/chart/0/tracks?limit=${clampInt(limit, 1, 100, 50)}`);
  const list: any[] = Array.isArray(data?.data) ? data.data : [];
  return list.map(fromDeezer).filter((item): item is StreamTrack => !!item);
}

/* ------------------------------------------------------------------ *
 * Public API (all results cached for 30 minutes)
 * ------------------------------------------------------------------ */

export function trendingTracks(limit = 60): Promise<StreamTrack[]> {
  const n = clampInt(limit, 1, 100, 60);
  return cached(`trending:${n}`, async () => {
    try {
      const tracks = await itunesTrending(n);
      if (tracks.length) return tracks;
    } catch {
      /* Deezer chart below */
    }
    return deezerChart(n).catch(() => []);
  });
}

export function genreTracks(genre: string, limit = 50): Promise<StreamTrack[]> {
  const name = cleanText(genre, '', 60);
  const n = clampInt(limit, 1, 100, 50);
  if (!name) return Promise.resolve([]);
  return cached(`genre:${genreKey(name)}:${n}`, async () => {
    try {
      const tracks = await itunesGenre(name, n);
      if (tracks.length) return tracks;
    } catch {
      /* Deezer search below */
    }
    return deezerSearch(name, n).catch(() => []);
  });
}

export function searchTracks(query: string, limit = 60): Promise<StreamTrack[]> {
  const q = cleanText(query, '', 200);
  const n = clampInt(limit, 1, 100, 60);
  if (q.length < 2) return Promise.resolve([]);
  return cached(`search:${normalize(q)}:${n}`, async () => {
    const settled = await Promise.allSettled([
      itunesSearchPrimary(q, n),
      deezerSearch(q, n),
    ]);
    const batches: StreamTrack[][] = [];
    for (const batch of settled) {
      if (batch.status === 'fulfilled' && batch.value.length) {
        batches.push(batch.value);
      }
    }
    return mergeTracks(batches, n);
  });
}

/* ------------------------------------------------------------------ *
 * Home / catalog sections (8 rich categories, 50 tracks each)
 * ------------------------------------------------------------------ */

export interface CatalogSection {
  id: string;
  title: string;
  tracks: StreamTrack[];
}

const CATALOG_SECTIONS: Array<{
  id: string;
  title: string;
  load: (limit: number) => Promise<StreamTrack[]>;
}> = [
  { id: 'ru-popular', title: 'Популярное в России', load: (n) => trendingTracks(n) },
  { id: 'world-hits', title: 'Мировые хиты', load: (n) => itunesWorldChart(n) },
  { id: 'hip-hop', title: 'Хип-хоп / Рэп', load: (n) => genreTracks('hip-hop/rap', n) },
  { id: 'pop', title: 'Поп', load: (n) => genreTracks('pop', n) },
  { id: 'rock', title: 'Рок', load: (n) => genreTracks('rock', n) },
  { id: 'electronic', title: 'Электроника', load: (n) => genreTracks('electronic', n) },
  { id: 'phonk', title: 'Фонк', load: (n) => genreTracks('phonk', n) },
  { id: 'indie', title: 'Инди', load: (n) => genreTracks('indie', n) },
];

export function catalogSections(limit = 50): Promise<CatalogSection[]> {
  const n = clampInt(limit, 1, 100, 50);
  return cached(`sections:${n}`, async () => {
    const settled = await Promise.allSettled(
      CATALOG_SECTIONS.map(async (section) => ({
        id: section.id,
        title: section.title,
        tracks: (await section.load(n)).slice(0, n),
      })),
    );
    const sections: CatalogSection[] = [];
    for (const result of settled) {
      if (result.status !== 'fulfilled') continue;
      if (!result.value.tracks.length) continue;
      sections.push(result.value);
    }
    return sections;
  });
}
