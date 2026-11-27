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
  storeCachedItem(
    `${CACHE_PREFIX}${key}`,
    CACHE_PREFIX,
    JSON.stringify({ at: Date.now(), value }),
  );
}

export function cacheGet<T>(key: string): { at: number; value: T } | null {
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('value' in parsed)) return null;
    return { at: Number(parsed.at) || 0, value: parsed.value as T };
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

  const cached = cacheGet<Track[]>(cacheKey)
    || cacheGet<Track[]>('catalog:trending:50')
    || cacheGet<Track[]>('catalog:trending:40');
  if (cached) return { tracks: cached.value, source: 'cache', cachedAt: cached.at };
  return { tracks: [], source: 'cache' };
}

export async function loadCatalogSections(
  limit = 50
): Promise<{ sections: CatalogSection[]; source: CatalogSource; cachedAt?: number }> {
  const cacheKey = `catalog:sections:${limit}`;
  try {
    const sections = await fetchCatalogSections(limit);
    if (sections.length) {
      cacheSet(cacheKey, sections);
      return { sections, source: 'backend' };
    }
  } catch (err) {
    console.warn('Catalog sections request failed:', err);
  }
  const cached = cacheGet<CatalogSection[]>(cacheKey);
  if (cached) return { sections: cached.value, source: 'cache', cachedAt: cached.at };
  return { sections: [], source: 'cache' };
}

export async function searchCatalogCached(
  query: string,
  limit = 50
): Promise<{ tracks: Track[]; source: CatalogSource }> {
  const cacheKey = `search:${query.toLowerCase()}:${limit}`;
  try {
    const tracks = await searchCatalog(query, limit);
    if (tracks.length) cacheSet(cacheKey, tracks);
    return { tracks, source: 'backend' };
  } catch (err) {
    console.warn('Catalog search failed:', err);
  }
  const cached = cacheGet<Track[]>(cacheKey);
  if (cached) return { tracks: cached.value, source: 'cache' };
  return { tracks: [], source: 'cache' };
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
