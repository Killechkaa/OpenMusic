import type { Track } from './types';
import { syncFavoriteRecords } from './offlineStore';

// ---------------------------------------------------------------------------
// Backend base URL + resilient API helpers
//
// On the desktop build the frontend is served by the Express backend, so a
// relative "/api/..." URL is enough. In the Android APK the UI is bundled into
// the WebView and the user can point it at any server from Settings.
// ---------------------------------------------------------------------------

let apiBase = '';

export function normalizeBackendUrl(raw: string | null | undefined): string {
  let value = String(raw || '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  value = value.replace(/\/+$/, '');
  value = value.replace(/\/api$/i, '');
  return value;
}

export function setApiBase(url: string | null | undefined): string {
  apiBase = normalizeBackendUrl(url);
  return apiBase;
}

export function getApiBase(): string {
  return apiBase;
}

export function hasCustomBackend(): boolean {
  return apiBase.length > 0;
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${apiBase}${suffix}`;
}

export function isNativeApp(): boolean {
  const w = window as any;
  if (w.Capacitor?.isNativePlatform) {
    try {
      return !!w.Capacitor.isNativePlatform();
    } catch {
      /* ignore */
    }
  }
  return /capacitor/i.test(window.location.protocol) || /localhost/.test(window.location.hostname) && !/:\d{4,5}$/.test(window.location.host);
}

export async function apiFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = 15000,
): Promise<Response> {
  if (isNativeApp() && !apiBase) {
    throw new Error('Укажите адрес сервера OpenMusic в настройках');
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const external = init.signal;
  const forwardAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', forwardAbort, { once: true });
  }
  try {
    return await fetch(apiUrl(path), { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
    external?.removeEventListener('abort', forwardAbort);
  }
}

export async function probeBackend(url: string, timeoutMs = 6000): Promise<{ ok: boolean; message: string; tracks?: number }> {
  const base = normalizeBackendUrl(url);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}/api/catalog/trending?limit=1`, { signal: controller.signal });
    if (!response.ok) return { ok: false, message: `Сервер ответил HTTP ${response.status}` };
    const data = await response.json().catch(() => ({}));
    const tracks = Array.isArray(data?.tracks) ? data.tracks.length : 0;
    return {
      ok: true,
      message: tracks
        ? `Сервер доступен · чарты и yt-dlp-кэш готовы`
        : 'Сервер доступен, но чарты временно пусты',
      tracks,
    };
  } catch (err: any) {
    const message = err?.name === 'AbortError' ? 'Превышено время ожидания' : 'Нет соединения с сервером';
    return { ok: false, message };
  } finally {
    window.clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Offline-friendly cache (localStorage). Keeps the last known catalog/library
// so the app remains usable without the home PC.
// ---------------------------------------------------------------------------

const CACHE_PREFIX = 'openmusic_cache:';
const CACHE_MAX_ENTRIES = 80;

// In-memory mirror of the localStorage LRU. A repeated catalog/search request
// is served synchronously, before any network work starts.
const memoryCache = new Map<string, { at: number; value: unknown }>();

function memorySet(key: string, entry: { at: number; value: unknown }): void {
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, entry);
  while (memoryCache.size > CACHE_MAX_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

function memoryGet(key: string): { at: number; value: unknown } | null {
  return memoryCache.get(key) || null;
}

function cacheStamp(raw: string | null): number {
  try {
    return Number(JSON.parse(raw || '')?.at) || 0;
  } catch {
    return 0;
  }
}

/** Trim a localStorage namespace, dropping the oldest entries first (LRU). */
function pruneNamespace(prefix: string, keep: number): void {
  try {
    const entries: Array<{ key: string; at: number }> = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      entries.push({ key, at: cacheStamp(localStorage.getItem(key)) });
    }
    if (entries.length <= keep) return;
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries.slice(0, entries.length - keep)) {
      localStorage.removeItem(entry.key);
    }
  } catch {
    /* storage unavailable */
  }
}

/**
 * Bounded write into a localStorage namespace. On QuotaExceededError the
 * oldest half of the namespace is evicted and the write is retried once.
 */
export function storeCachedItem(
  key: string,
  prefix: string,
  payload: string,
  maxEntries = CACHE_MAX_ENTRIES,
): void {
  try {
    localStorage.setItem(key, payload);
  } catch {
    pruneNamespace(prefix, Math.floor(maxEntries / 2));
    try {
      localStorage.setItem(key, payload);
    } catch {
      return;
    }
  }
  pruneNamespace(prefix, maxEntries);
}

export function cacheSet<T>(key: string, value: T): void {
  const fullKey = `${CACHE_PREFIX}${key}`;
  const entry = { at: Date.now(), value };
  memorySet(fullKey, entry);
  storeCachedItem(
    fullKey,
    CACHE_PREFIX,
    JSON.stringify(entry),
  );
}

export function cacheGet<T>(key: string): { at: number; value: T } | null {
  const fullKey = `${CACHE_PREFIX}${key}`;
  const fromMemory = memoryGet(fullKey);
  if (fromMemory) return { at: fromMemory.at, value: fromMemory.value as T };
  try {
    const raw = localStorage.getItem(fullKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('value' in parsed)) return null;
    const entry = { at: Number(parsed.at) || 0, value: parsed.value as T };
    memorySet(fullKey, entry);
    return entry;
  } catch {
    return null;
  }
}

export function cacheGetValue<T>(key: string): T | null {
  return cacheGet<T>(key)?.value ?? null;
}

// ---------------------------------------------------------------------------
// Catalog: metadata only (iTunes / Deezer) + instant yt-dlp streaming
//
// The home screen receives lightweight cards with cover art from the public
// metadata APIs. Playback goes straight through /api/stream/play: the backend
// proxies yt-dlp (or serves the S3 cache with HTTP Range 206) while saving the
// file in the background. The next queue item can be warmed with /prefetch.
// ---------------------------------------------------------------------------

export type CatalogSource = 'backend' | 'cache';

async function requestCatalog(path: string, timeoutMs = 20000): Promise<Track[]> {
  const response = await apiFetch(path, {}, timeoutMs);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(String(data?.error || `Каталог ответил HTTP ${response.status}`));
  }
  if (!Array.isArray(data?.tracks)) throw new Error('Некорректный ответ каталога');
  return data.tracks as Track[];
}

export async function fetchCatalogTrending(limit = 50): Promise<Track[]> {
  return requestCatalog(`/api/catalog/trending?limit=${Math.min(Math.max(limit, 1), 100)}`);
}

export async function fetchCatalogGenre(genre: string, limit = 50): Promise<Track[]> {
  return requestCatalog(
    `/api/catalog/genre/${encodeURIComponent(genre)}?limit=${Math.min(Math.max(limit, 1), 100)}`,
  );
}

export async function searchCatalog(query: string, limit = 50): Promise<Track[]> {
  return requestCatalog(
    `/api/catalog/search?q=${encodeURIComponent(query)}&limit=${Math.min(Math.max(limit, 1), 100)}`,
  );
}

export interface CatalogSection {
  id: string;
  title: string;
  tracks: Track[];
}

const CATALOG_CACHE_TTL = 5 * 60 * 1000;
const SEARCH_CACHE_TTL = 10 * 60 * 1000;

function cacheIsFresh(at: number, ttl: number): boolean {
  return at > 0 && Date.now() - at < ttl;
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && !navigator.onLine;
}

export async function fetchCatalogSections(limit = 50): Promise<CatalogSection[]> {
  const response = await apiFetch(`/api/catalog/sections?limit=${Math.min(Math.max(limit, 1), 100)}`, {}, 25000);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(String(data?.error || `Каталог ответил HTTP ${response.status}`));
  }
  if (!Array.isArray(data?.sections)) throw new Error('Некорректный ответ подборок каталога');
  return (data.sections as CatalogSection[]).map((section) => ({
    id: String(section.id),
    title: String(section.title),
    tracks: Array.isArray(section.tracks) ? section.tracks : [],
  }));
}

/**
 * Loads the live showcase. Always goes through the backend (the metadata
 * providers are called server-side and can be cached/proxied there), then
 * falls back to the last successful response for offline browsing.
 */
export async function loadCatalog(options: {
  limit?: number;
  genre?: string;
  cacheKey?: string;
} = {}): Promise<{ tracks: Track[]; source: CatalogSource; cachedAt?: number }> {
  const limit = options.limit ?? 50;
  const cacheKey = options.cacheKey || `catalog:${options.genre || 'trending'}:${limit}`;

  // Instant repeat: a fresh memory/localStorage entry wins over the network.
  const cached = cacheGet<Track[]>(cacheKey);
  if (cached?.value?.length && (cacheIsFresh(cached.at, CATALOG_CACHE_TTL) || isOffline())) {
    return { tracks: cached.value, source: 'cache', cachedAt: cached.at };
  }

  try {
    const tracks = options.genre
      ? await fetchCatalogGenre(options.genre, limit)
      : await fetchCatalogTrending(limit);
    if (tracks.length) {
      cacheSet(cacheKey, tracks);
      return { tracks, source: 'backend' };
    }
  } catch (err) {
    console.warn('Catalog request failed:', err);
  }

  const fallback = cached
    || cacheGet<Track[]>('catalog:trending:50')
    || cacheGet<Track[]>('catalog:trending:40');
  if (fallback?.value) {
    return { tracks: fallback.value, source: 'cache', cachedAt: fallback.at };
  }
  return { tracks: [], source: 'cache' };
}

export async function loadCatalogSections(
  limit = 50
): Promise<{ sections: CatalogSection[]; source: CatalogSource; cachedAt?: number }> {
  const cacheKey = `catalog:sections:${limit}`;
  const cached = cacheGet<CatalogSection[]>(cacheKey);
  if (cached?.value?.length && (cacheIsFresh(cached.at, CATALOG_CACHE_TTL) || isOffline())) {
    return { sections: cached.value, source: 'cache', cachedAt: cached.at };
  }
  try {
    const sections = await fetchCatalogSections(limit);
    if (sections.length) {
      cacheSet(cacheKey, sections);
      return { sections, source: 'backend' };
    }
  } catch (err) {
    console.warn('Catalog sections request failed:', err);
  }
  if (cached?.value) {
    return { sections: cached.value, source: 'cache', cachedAt: cached.at };
  }
  return { sections: [], source: 'cache' };
}

/**
 * Extra tracks whose cached lyrics contain the query. The lyrics cache keeps
 * entries under `openmusic_lyrics_fast:<artist - title>`, so we can turn a
 * matched line into a playable streaming track without any network call.
 */
function searchCachedLyrics(query: string): Track[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < 4 || typeof localStorage === 'undefined') return [];
  const matches: Track[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const storageKey = localStorage.key(i);
      if (!storageKey || !storageKey.startsWith(LYRICS_CACHE_PREFIX)) continue;
      const raw = localStorage.getItem(storageKey);
      if (!raw) continue;
      let entry: any;
      try { entry = JSON.parse(raw); } catch { continue; }
      const result = entry?.result || entry;
      const plain = typeof result?.plain === 'string' ? result.plain : '';
      const lines = Array.isArray(result?.lines)
        ? result.lines.map((line: any) => String(line?.text || '')).join('\n')
        : '';
      if (!`${plain}\n${lines}`.toLowerCase().includes(needle)) continue;

      const name = storageKey.slice(LYRICS_CACHE_PREFIX.length);
      const sep = name.indexOf(' - ');
      const artist = sep > 0 ? name.slice(0, sep) : 'Неизвестный исполнитель';
      const title = sep > 0 ? name.slice(sep + 3) : name;
      matches.push({
        id: `lyrics:${name}`,
        title,
        artist,
        filename: '',
        s3Key: '',
        userId: '',
        createdAt: '',
        source: 'stream',
        lyricsMatch: true,
      } as unknown as Track);
    }
  } catch {
    return [];
  }
  return matches.slice(0, 12);
}

export async function searchCatalogCached(
  query: string,
  limit = 50
): Promise<{ tracks: Track[]; source: CatalogSource }> {
  const cacheKey = `search:${query.toLowerCase()}:${limit}`;
  const cached = cacheGet<Track[]>(cacheKey);
  const localMatches = searchCachedLyrics(query);
  const mergeLocal = (tracks: Track[]): Track[] => {
    if (!localMatches.length) return tracks;
    const seen = new Set(tracks.map((track) => `${track.artist} - ${track.title}`.toLowerCase()));
    return [
      ...tracks,
      ...localMatches.filter((track) => {
        const key = `${track.artist} - ${track.title}`.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    ].slice(0, limit);
  };

  if (cached?.value?.length && (cacheIsFresh(cached.at, SEARCH_CACHE_TTL) || isOffline())) {
    return { tracks: mergeLocal(cached.value), source: 'cache' };
  }
  try {
    const tracks = await searchCatalog(query, limit);
    if (tracks.length) cacheSet(cacheKey, tracks);
    return { tracks: mergeLocal(tracks), source: 'backend' };
  } catch (err) {
    console.warn('Catalog search failed:', err);
  }
  if (cached?.value) return { tracks: mergeLocal(cached.value), source: 'cache' };
  return { tracks: localMatches, source: 'cache' };
}

/** Track that is played through the streaming endpoint (metadata card). */
export function isStreamTrack(track: Track): boolean {
  return track.source === 'stream' || track.source === 'catalog';
}

function trackDurationSec(track: Track): number | null {
  if (typeof track.duration === 'number' && track.duration > 0) return Math.round(track.duration);
  if (typeof track.durationMs === 'number' && track.durationMs > 0) return Math.round(track.durationMs / 1000);
  return null;
}

/** Instant streaming URL: S3 cache (206 Range) or a live yt-dlp proxy. */
export function getStreamPlayUrl(track: Track): string {
  const params = new URLSearchParams();
  params.set('artist', track.artist || '');
  params.set('title', track.title || '');
  const duration = trackDurationSec(track);
  if (duration) params.set('duration', String(duration));
  const cover = track.coverUrl || track.artwork || '';
  if (cover) params.set('coverUrl', cover);
  if (track.album) params.set('album', track.album);
  return apiUrl(`/api/stream/play?${params.toString()}`);
}

/** Warm the S3 cache for an upcoming track (fire-and-forget). */
export async function prefetchStreamTrack(track: Track): Promise<void> {
  try {
    await apiFetch('/api/stream/prefetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artist: track.artist,
        title: track.title,
        duration: trackDurationSec(track) ?? undefined,
      }),
    }, 20000);
  } catch {
    /* prefetch is best-effort */
  }
}

/** Persists a streamed track in the user's library (JWT required). */
export async function saveStreamTrack(track: Track): Promise<Track> {
  const token = localStorage.getItem('token');
  if (!token) throw new Error('Требуется вход в аккаунт');

  const response = await apiFetch('/api/stream/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: trackDurationSec(track) ?? undefined,
      durationMs: track.durationMs,
      coverUrl: track.coverUrl || track.artwork || undefined,
      artwork: track.artwork || track.coverUrl || undefined,
      genre: track.genre,
      externalId: track.externalId,
      provider: track.provider,
    }),
  }, 60000);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.track) {
    throw new Error(String(data?.error || 'Не удалось сохранить трек'));
  }
  return data.track as Track;
}

/** Range-capable S3 stream for a resolved track. */
export function localStreamUrl(track: Track): string {
  return apiUrl(`/api/tracks/${encodeURIComponent(track.id)}/stream`);
}

/** Cached cover stored in S3 next to the audio (resolved tracks only). */
export function trackArtworkUrl(track: Track): string | null {
  if (track.artworkKey) return apiUrl(`/api/catalog/artwork/${encodeURIComponent(track.id)}`);
  return track.coverUrl || track.artwork || null;
}

export function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// ---------------------------------------------------------------------------
// "Моя волна": locally stored taste profile used by POST /api/catalog/wave
// ---------------------------------------------------------------------------

const TASTE_KEY = 'openmusic_taste_v1';
const TASTE_SEED_LIMIT = 15;
const TASTE_EXCLUDE_LIMIT = 100;
const TASTE_DISLIKE_LIMIT = 100;
const TASTE_SKIP_LIMIT = 300;

export interface TasteProfile {
  seedArtists: string[];
  seedGenres: string[];
  excludeIds: string[];
  dislikedArtists: string[];
  skipCounts: Record<string, number>;
}

function emptyTasteProfile(): TasteProfile {
  return { seedArtists: [], seedGenres: [], excludeIds: [], dislikedArtists: [], skipCounts: {} };
}

function uniqueStrings(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function sanitizeSkipCounts(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  let kept = 0;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key || typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) continue;
    out[key.slice(0, 120)] = Math.floor(raw);
    kept += 1;
    if (kept >= TASTE_SKIP_LIMIT) break;
  }
  return out;
}

export function loadTasteProfile(): TasteProfile {
  try {
    const raw = localStorage.getItem(TASTE_KEY);
    if (!raw) return emptyTasteProfile();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyTasteProfile();
    return {
      seedArtists: uniqueStrings(parsed.seedArtists, TASTE_SEED_LIMIT),
      seedGenres: uniqueStrings(parsed.seedGenres, TASTE_SEED_LIMIT),
      excludeIds: uniqueStrings(parsed.excludeIds, TASTE_EXCLUDE_LIMIT),
      dislikedArtists: uniqueStrings(parsed.dislikedArtists, TASTE_DISLIKE_LIMIT),
      skipCounts: sanitizeSkipCounts(parsed.skipCounts),
    };
  } catch {
    return emptyTasteProfile();
  }
}

function saveTasteProfile(profile: TasteProfile): void {
  try {
    localStorage.setItem(TASTE_KEY, JSON.stringify(profile));
  } catch {
    /* storage unavailable */
  }
}

function pushUnique(list: string[], value: string, max: number): string[] {
  const key = value.toLowerCase();
  return [value, ...list.filter((item) => item.toLowerCase() !== key)].slice(0, max);
}

// ---------------------------------------------------------------------------
// "Любимое": full track snapshots stored locally, so the collection survives
// offline and does not depend on the backend library.
// ---------------------------------------------------------------------------

const FAVORITES_KEY = 'openmusic_favorites_v1';

export function loadFavorites(): Track[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: Track[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const track = item as Track;
      if (typeof track.id !== 'string' || !track.id) continue;
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      out.push(track);
    }
    return out;
  } catch {
    return [];
  }
}

export function saveFavorites(tracks: Track[]): void {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(tracks));
  } catch {
    /* storage unavailable */
  }
  // Mirrored into IndexedDB (unlimited, survives the localStorage quota).
  void syncFavoriteRecords(tracks).catch(() => undefined);
}

/** Toggle a track in the local "Любимое" collection and persist it. */
export function toggleFavoriteTrack(track: Track): Track[] {
  const current = loadFavorites();
  const exists = current.some((item) => item.id === track.id);
  const next = exists ? current.filter((item) => item.id !== track.id) : [track, ...current];
  saveFavorites(next);
  return next;
}

/** Remember a liked/saved track's artist and genre as wave seeds. */
export function addTasteSeed(track: Track): TasteProfile {
  const profile = loadTasteProfile();
  const artist = String(track.artist || '').trim();
  const genre = String(track.genre || '').trim();
  if (artist) profile.seedArtists = pushUnique(profile.seedArtists, artist, TASTE_SEED_LIMIT);
  if (genre) profile.seedGenres = pushUnique(profile.seedGenres, genre, TASTE_SEED_LIMIT);
  // A liked track must never stay excluded from the wave.
  if (track.id) profile.excludeIds = profile.excludeIds.filter((id) => id !== track.id);
  saveTasteProfile(profile);
  return profile;
}

/**
 * Drop a seed when no remaining favourite still needs it, and un-exclude the
 * track so it can return to "Моя волна" and recommendations.
 */
export function removeTasteSeed(track: Track, remainingFavorites: Track[]): TasteProfile {
  const profile = loadTasteProfile();
  const artist = String(track.artist || '').trim();
  const genre = String(track.genre || '').trim();
  const stillUsed = (value: string, field: 'artist' | 'genre'): boolean =>
    remainingFavorites.some(
      (item) => String(item[field] || '').trim().toLowerCase() === value.toLowerCase(),
    );
  if (artist && !stillUsed(artist, 'artist')) {
    profile.seedArtists = profile.seedArtists.filter(
      (item) => item.toLowerCase() !== artist.toLowerCase(),
    );
  }
  if (genre && !stillUsed(genre, 'genre')) {
    profile.seedGenres = profile.seedGenres.filter(
      (item) => item.toLowerCase() !== genre.toLowerCase(),
    );
  }
  if (track.id) profile.excludeIds = profile.excludeIds.filter((id) => id !== track.id);
  saveTasteProfile(profile);
  return profile;
}

/** Record an early skip: excludes the track and flags an artist after 2 skips. */
export function recordTasteSkip(track: Track): TasteProfile {
  const profile = loadTasteProfile();
  const artist = String(track.artist || '').trim();
  if (track.id) {
    profile.excludeIds = pushUnique(profile.excludeIds, track.id, TASTE_EXCLUDE_LIMIT);
  }
  if (artist) {
    const key = artist.toLowerCase();
    const count = (profile.skipCounts[key] || 0) + 1;
    profile.skipCounts[key] = count;
    if (count >= 2) {
      profile.dislikedArtists = pushUnique(profile.dislikedArtists, artist, TASTE_DISLIKE_LIMIT);
    }
    const entries = Object.entries(profile.skipCounts);
    if (entries.length > TASTE_SKIP_LIMIT) {
      entries.sort((a, b) => b[1] - a[1]);
      profile.skipCounts = Object.fromEntries(entries.slice(0, TASTE_SKIP_LIMIT));
    }
  }
  saveTasteProfile(profile);
  return profile;
}

/** Ask the backend for the next portion of "Моя волна". */
export async function fetchWave(profile: TasteProfile, limit = 30): Promise<Track[]> {
  const response = await apiFetch('/api/catalog/wave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      seedArtists: profile.seedArtists,
      seedGenres: profile.seedGenres,
      excludeIds: profile.excludeIds,
      dislikedArtists: profile.dislikedArtists,
      limit,
    }),
  }, 30000);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(String(data?.error || `Волна ответила HTTP ${response.status}`));
  }
  if (!Array.isArray(data?.tracks)) throw new Error('Некорректный ответ волны');
  return data.tracks as Track[];
}

// ---------------------------------------------------------------------------
// Lyrics: memory + bounded localStorage cache (60 tracks) and instant prefetch
// ---------------------------------------------------------------------------

export interface LyricLine {
  time: number;
  text: string;
}

export interface LyricsResult {
  lines: LyricLine[];
  plain: string;
  instrumental: boolean;
  source: 'lrclib' | 'backend' | 'none';
}

const LYRICS_CACHE_PREFIX = 'openmusic_lyrics_fast:';
const LYRICS_CACHE_MAX = 60;
const LYRICS_REQUEST_TIMEOUT = 7000;
const LRC_TIME_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

const EMPTY_LYRICS: LyricsResult = { lines: [], plain: '', instrumental: false, source: 'none' };
const lyricsMemo = new Map<string, LyricsResult>();
const lyricsInflight = new Map<string, Promise<LyricsResult>>();

function lyricsCacheKey(track: Track): string {
  return `${String(track.artist || 'unknown').trim()} - ${String(track.title || 'untitled').trim()}`
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function parseLrcText(raw: string): LyricLine[] {
  if (!raw) return [];
  const lines: LyricLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const stamps: number[] = [];
    LRC_TIME_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LRC_TIME_RE.exec(rawLine))) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const fraction = match[3] ? parseInt(match[3].padEnd(3, '0'), 10) / 1000 : 0;
      stamps.push(minutes * 60 + seconds + fraction);
    }
    if (!stamps.length) continue;
    const text = rawLine.replace(LRC_TIME_RE, '').trim();
    if (!text) continue;
    for (const time of stamps) lines.push({ time, text });
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

function normalizeLyrics(result: Partial<LyricsResult> | null | undefined): LyricsResult | null {
  if (!result) return null;
  const lines = Array.isArray(result.lines)
    ? result.lines
        .filter((line) => line && Number.isFinite(line.time) && typeof line.text === 'string')
        .map((line) => ({ time: Number(line.time), text: String(line.text) }))
        .sort((a, b) => a.time - b.time)
    : [];
  const plain = typeof result.plain === 'string' ? result.plain : '';
  if (!lines.length && !plain && !result.instrumental) return null;
  return {
    lines,
    plain,
    instrumental: !!result.instrumental,
    source: result.source === 'lrclib' || result.source === 'backend' ? result.source : 'none',
  };
}

function parseLyricsPayload(data: any, source: 'lrclib' | 'backend'): LyricsResult | null {
  if (!data || typeof data !== 'object') return null;
  const synced = String(
    data.syncedLyrics || data.synced_lyrics || data.synced || '',
  );
  const plain = String(data.plainLyrics || data.plain_lyrics || data.plain || '');
  const lines = Array.isArray(data.lines)
    ? normalizeLyrics({
        lines: data.lines,
        plain,
        instrumental: !!data.instrumental,
        source,
      })
    : normalizeLyrics({
        lines: parseLrcText(synced),
        plain,
        instrumental: !!data.instrumental,
        source,
      });
  return lines;
}

function readLyricsCache(key: string): LyricsResult | null {
  try {
    const raw = localStorage.getItem(`${LYRICS_CACHE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return normalizeLyrics(parsed?.result);
  } catch {
    return null;
  }
}

function rememberLyrics(key: string, result: LyricsResult): void {
  if (lyricsMemo.has(key)) lyricsMemo.delete(key);
  lyricsMemo.set(key, result);
  while (lyricsMemo.size > LYRICS_CACHE_MAX) {
    const oldest = lyricsMemo.keys().next().value;
    if (oldest === undefined) break;
    lyricsMemo.delete(oldest);
  }
  try {
    storeCachedItem(
      `${LYRICS_CACHE_PREFIX}${key}`,
      LYRICS_CACHE_PREFIX,
      JSON.stringify({ at: Date.now(), result }),
      LYRICS_CACHE_MAX,
    );
  } catch {
    /* storage is full — memory cache still works */
  }
}

/** Return lyrics synchronously if they are already cached (0 ms path). */
export function getCachedLyrics(track: Track | null | undefined): LyricsResult | null {
  if (!track) return null;
  const key = lyricsCacheKey(track);
  const inMemory = lyricsMemo.get(key);
  if (inMemory) return inMemory;
  const stored = readLyricsCache(key);
  if (stored) {
    if (lyricsMemo.has(key)) lyricsMemo.delete(key);
    lyricsMemo.set(key, stored);
    return stored;
  }
  return null;
}

/**
 * Load lyrics with an instant cache hit, then the backend proxy, then the
 * direct lrclib fallback. Concurrent calls for one track share a promise.
 */
export async function fetchTrackLyrics(track: Track): Promise<LyricsResult> {
  const cached = getCachedLyrics(track);
  if (cached) return cached;

  const key = lyricsCacheKey(track);
  const pending = lyricsInflight.get(key);
  if (pending) return pending;

  const job = (async (): Promise<LyricsResult> => {
    const params = new URLSearchParams({
      artist: track.artist || '',
      title: track.title || '',
    });
    if (typeof track.duration === 'number' && track.duration > 5) {
      params.set('duration', String(Math.round(track.duration)));
    }

    let parsed: LyricsResult | null = null;
    try {
      const response = await apiFetch(`/api/lyrics?${params.toString()}`, {}, LYRICS_REQUEST_TIMEOUT);
      if (response.ok) {
        parsed = parseLyricsPayload(await response.json().catch(() => null), 'backend');
      }
    } catch {
      /* backend unreachable — use the public database below */
    }

    if (!parsed) {
      try {
        const direct = await import('./lyrics');
        parsed = normalizeLyrics(await direct.fetchLyrics(track));
      } catch {
        /* ignore */
      }
    }

    const final = parsed || EMPTY_LYRICS;
    rememberLyrics(key, final);
    return final;
  })().finally(() => lyricsInflight.delete(key));

  lyricsInflight.set(key, job);
  return job;
}

/** Fire-and-forget warm-up started as soon as the track starts playing. */
export function prefetchLyrics(track: Track | null | undefined): void {
  if (!track) return;
  if (getCachedLyrics(track)) return;
  void fetchTrackLyrics(track).catch(() => {});
}
