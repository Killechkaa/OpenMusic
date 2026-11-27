import type { Track } from './types';
import { apiFetch, apiUrl, hasCustomBackend, storeCachedItem } from './api';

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

const LRC_TIME = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRCLIB_TIMEOUT = 3500;
const CACHE_PREFIX = 'openmusic_lyrics_v1:';

export function parseLrc(raw: string): LyricLine[] {
  if (!raw) return [];
  const lines: LyricLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const stamps: number[] = [];
    LRC_TIME.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LRC_TIME.exec(rawLine))) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const fraction = match[3] ? parseInt(match[3].padEnd(3, '0'), 10) / 1000 : 0;
      stamps.push(minutes * 60 + seconds + fraction);
    }
    if (!stamps.length) continue;
    const text = rawLine.replace(LRC_TIME, '').trim();
    if (!text) continue;
    for (const time of stamps) lines.push({ time, text });
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** Strip "(feat. …)", "[Official Video]" and other release noise before searching. */
function cleanTitle(title: string): string {
  return title
    .replace(/\((?:feat|ft|with|prod|official|remaster|remix|live|radio|video|audio|lyrics?)[^)]*\)/gi, ' ')
    .replace(/\[(?:feat|ft|official|video|audio|lyrics?|remaster|remix)[^\]]*\]/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanArtist(artist: string): string {
  return artist
    .replace(/\s*(?:feat|ft|with)\..*$/i, '')
    .replace(/\s*\((?:feat|ft|with)[^)]*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Stable localStorage key: "artist - title" (case-insensitive, cleaned). */
function cacheKey(artist: string, title: string): string {
  const a = cleanArtist(artist).toLowerCase();
  const t = cleanTitle(title).toLowerCase();
  return `${CACHE_PREFIX}${a || 'unknown'} - ${t || 'untitled'}`;
}

function readCache(key: string): LyricsResult | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.result) return null;
    const result = parsed.result as LyricsResult;
    return {
      lines: Array.isArray(result.lines) ? result.lines : [],
      plain: typeof result.plain === 'string' ? result.plain : '',
      instrumental: !!result.instrumental,
      source: result.source === 'lrclib' || result.source === 'backend' ? result.source : 'none',
    };
  } catch {
    return null;
  }
}

function writeCache(key: string, result: LyricsResult): void {
  // Bounded LRU: keeps the newest 80 lyric entries and evicts the oldest.
  storeCachedItem(key, CACHE_PREFIX, JSON.stringify({ at: Date.now(), result }));
}

function parsePayload(data: any, source: 'lrclib' | 'backend'): LyricsResult | null {
  if (!data || typeof data !== 'object') return null;
  const syncedRaw = typeof data.syncedLyrics === 'string' ? data.syncedLyrics : '';
  const plainRaw = typeof data.plainLyrics === 'string' ? data.plainLyrics : '';
  const lines = parseLrc(syncedRaw);
  if (!lines.length && !plainRaw) return null;
  return {
    lines,
    plain: plainRaw,
    instrumental: !!data.instrumental,
    source,
  };
}

async function fetchWithTimeout(url: string, timeoutMs = LRCLIB_TIMEOUT): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
  } finally {
    window.clearTimeout(timer);
  }
}

async function lrclibGet(params: URLSearchParams): Promise<any | null> {
  const response = await fetchWithTimeout(`https://lrclib.net/api/get?${params.toString()}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`lrclib HTTP ${response.status}`);
  return response.json();
}

async function lrclibSearch(params: URLSearchParams): Promise<any | null> {
  const response = await fetchWithTimeout(`https://lrclib.net/api/search?${params.toString()}`);
  if (!response.ok) return null;
  const list = await response.json().catch(() => null);
  if (!Array.isArray(list) || !list.length) return null;
  const withSync = list.find((item) => typeof item?.syncedLyrics === 'string' && item.syncedLyrics.trim());
  return withSync || list[0];
}

const memo = new Map<string, LyricsResult>();
const inflight = new Map<string, Promise<LyricsResult>>();

const EMPTY_LYRICS: LyricsResult = { lines: [], plain: '', instrumental: false, source: 'none' };

export async function fetchLyrics(track: Track): Promise<LyricsResult> {
  const key = cacheKey(track.artist, track.title);
  const memCached = memo.get(key);
  if (memCached) return memCached;

  const cached = readCache(key);
  if (cached) {
    memo.set(key, cached);
    return cached;
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const job = (async (): Promise<LyricsResult> => {
    const duration = track.duration && track.duration > 5 ? String(Math.round(track.duration)) : '';
    const attempts: Array<{ artist: string; title: string }> = [
      { artist: cleanArtist(track.artist), title: cleanTitle(track.title) },
      { artist: track.artist, title: track.title },
      { artist: cleanArtist(track.artist).split(/,|&/)[0].trim(), title: cleanTitle(track.title) },
    ];

    for (const attempt of attempts) {
      if (!attempt.title || !attempt.artist) continue;
      const params = new URLSearchParams({
        artist_name: attempt.artist,
        track_name: attempt.title,
      });
      if (duration) params.set('duration', duration);
      try {
        const data = await lrclibGet(params);
        const parsed = parsePayload(data, 'lrclib');
        if (parsed) {
          memo.set(key, parsed);
          writeCache(key, parsed);
          return parsed;
        }
      } catch {
        /* network issue — try search below */
      }
      try {
        const searchParams = new URLSearchParams({
          artist_name: attempt.artist,
          track_name: attempt.title,
        });
        const found = await lrclibSearch(searchParams);
        const parsed = parsePayload(found, 'lrclib');
        if (parsed) {
          memo.set(key, parsed);
          writeCache(key, parsed);
          return parsed;
        }
      } catch {
        /* ignore */
      }
    }

    // Last resort: the backend proxy (useful when the client cannot reach
    // lrclib directly but can reach the local server).
    if (hasCustomBackend()) {
      try {
        const params = new URLSearchParams({ artist: track.artist, title: track.title });
        if (duration) params.set('duration', duration);
        const response = await apiFetch(`/api/lyrics?${params.toString()}`, {}, LRCLIB_TIMEOUT + 1500);
        if (response.ok) {
          const data = await response.json();
          const parsed = parsePayload(data, 'backend');
          if (parsed) {
            memo.set(key, parsed);
            writeCache(key, parsed);
            return parsed;
          }
        }
      } catch {
        /* ignore */
      }
    }

    // Negative cache: reopening the same track is instant even when no text exists.
    memo.set(key, EMPTY_LYRICS);
    writeCache(key, EMPTY_LYRICS);
    return EMPTY_LYRICS;
  })().finally(() => inflight.delete(key));

  inflight.set(key, job);
  return job;
}

/** Fire-and-forget warm-up started as soon as the track starts playing. */
export function prefetchLyrics(track: Track | null | undefined): void {
  if (!track) return;
  const key = cacheKey(track.artist, track.title);
  if (memo.has(key)) return;
  try {
    if (localStorage.getItem(key)) return;
  } catch {
    /* ignore */
  }
  void fetchLyrics(track).catch(() => {});
}

export function lyricsBackendUrl(track: Track): string {
  const params = new URLSearchParams({ artist: track.artist, title: track.title });
  if (track.duration) params.set('duration', String(Math.round(track.duration)));
  return apiUrl(`/api/lyrics?${params.toString()}`);
}
