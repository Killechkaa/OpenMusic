import { Router } from 'express';

const router = Router();

const LRCLIB = 'https://lrclib.net/api';
const TIMEOUT = 12000;
const CACHE_TTL = 1000 * 60 * 60 * 12;
const cache = new Map<string, { at: number; payload: unknown }>();

async function fetchJson(url: string): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'OpenMusic/1.0 (lyrics proxy)' },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`lrclib HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function clean(value: unknown, max = 160): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function pick(payload: any): unknown {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.syncedLyrics === 'string' || typeof payload.plainLyrics === 'string') {
    return {
      trackName: payload.trackName,
      artistName: payload.artistName,
      albumName: payload.albumName,
      duration: payload.duration,
      instrumental: !!payload.instrumental,
      syncedLyrics: payload.syncedLyrics || '',
      plainLyrics: payload.plainLyrics || '',
    };
  }
  return null;
}

/**
 * GET /api/lyrics?artist=...&title=...&duration=...
 * Free karaoke lyrics via lrclib.net with a small in-memory cache.
 */
router.get('/', async (req, res) => {
  const artist = clean(req.query.artist || req.query.artist_name);
  const title = clean(req.query.title || req.query.track_name);
  const duration = Math.round(Number(req.query.duration) || 0);

  if (!artist || !title) {
    return res.status(400).json({ error: 'Нужны параметры artist и title' });
  }

  const key = `${artist.toLowerCase()}|${title.toLowerCase()}|${duration}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    return res.json(cached.payload);
  }

  try {
    const params = new URLSearchParams({ artist_name: artist, track_name: title });
    if (duration > 0) params.set('duration', String(duration));

    let payload = pick(await fetchJson(`${LRCLIB}/get?${params.toString()}`));

    if (!payload) {
      const searchParams = new URLSearchParams({ artist_name: artist, track_name: title });
      const list = await fetchJson(`${LRCLIB}/search?${searchParams.toString()}`);
      if (Array.isArray(list) && list.length) {
        const withSync = list.find((item: any) => typeof item?.syncedLyrics === 'string' && item.syncedLyrics.trim());
        payload = pick(withSync || list[0]);
      }
    }

    if (!payload) {
      return res.status(404).json({ error: 'Текст не найден' });
    }

    cache.set(key, { at: Date.now(), payload });
    if (cache.size > 500) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    return res.json(payload);
  } catch (err: any) {
    console.error('[Lyrics] Error:', err?.message || err);
    return res.status(502).json({ error: 'Не удалось получить текст песни' });
  }
});

export default router;
