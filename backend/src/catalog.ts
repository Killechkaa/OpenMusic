import { Router } from 'express';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from './s3.js';
import { db } from './db.js';
import {
  catalogSections,
  genreTracks,
  searchTracks,
  trendingTracks,
  waveTracks,
  type StreamTrack,
} from './metadataService.js';

const router = Router();

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Cards keep the legacy `artwork` alias so existing UI code keeps working,
 * while `coverUrl` stays the canonical field for the stream player.
 */
function toCard(track: StreamTrack) {
  return { ...track, artwork: track.coverUrl, cover: track.coverUrl };
}

function sourceOf(tracks: StreamTrack[]): string {
  return tracks[0]?.provider || 'none';
}

/* ------------------------------------------------------------------ *
 * Lyrics search (lrclib.net): find tracks by a line from the song
 * ------------------------------------------------------------------ */

interface LrcLibRow {
  id?: number;
  trackName?: string;
  artistName?: string;
  albumName?: string;
  duration?: number;
}

interface GeniusHit {
  result?: {
    id?: number;
    title?: string;
    primary_artist?: { name?: string };
    song_art_image_thumbnail_url?: string;
  };
}

interface GeniusSection {
  type?: string;
  hits?: GeniusHit[];
}

async function searchLyricsTracks(query: string, limit: number): Promise<StreamTrack[]> {
  if (query.trim().length < 4) return [];
  const seen = new Set<string>();
  const out: StreamTrack[] = [];

  try {
    const response = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
      {
        headers: { 'User-Agent': 'OpenMusic/1.0 (https://github.com/openmusic)' },
        signal: AbortSignal.timeout(4500),
      }
    );
    if (response.ok) {
      const rows = (await response.json()) as LrcLibRow[];
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const title = String(row.trackName || '').trim();
          const artist = String(row.artistName || '').trim();
          if (!title || !artist) continue;
          const dedupe = `${artist} - ${title}`.toLowerCase();
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          const duration = Math.max(0, Math.round(Number(row.duration) || 0));
          const externalId = String(row.id ?? dedupe);
          out.push({
            id: `lyrics-${externalId}`,
            title,
            artist,
            album: row.albumName || undefined,
            durationMs: duration * 1000,
            duration,
            coverUrl: null,
            source: 'stream',
            provider: 'itunes',
            externalId,
            lyricsMatch: true,
          } as StreamTrack & { lyricsMatch: true });
          if (out.length >= limit) break;
        }
      }
    }
  } catch (err: any) {
    console.warn('[Catalog] lyrics search failed:', err?.message || err);
  }

  // Fallback: Genius public multi-search finds matches for free-form lyric
  // phrases (including Russian) that lrclib may not index.
  if (out.length < limit) {
    try {
      const response = await fetch(
        `https://genius.com/api/search/multi?per_page=5&q=${encodeURIComponent(query)}`,
        {
          headers: {
            'User-Agent': 'OpenMusic/1.0 (https://github.com/openmusic)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(4500),
        }
      );
      if (response.ok) {
        const payload = (await response.json()) as { response?: { sections?: GeniusSection[] } };
        const sections = Array.isArray(payload?.response?.sections) ? payload.response!.sections! : [];
        for (const section of sections) {
          const type = String(section?.type || '');
          if (type !== 'lyric' && type !== 'song') continue;
          for (const hit of section.hits || []) {
            const result = hit?.result;
            const title = String(result?.title || '').trim();
            const artist = String(result?.primary_artist?.name || '').trim();
            if (!title || !artist) continue;
            const dedupe = `${artist} - ${title}`.toLowerCase();
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            const externalId = String(result?.id ?? dedupe);
            out.push({
              id: `lyrics-genius-${externalId}`,
              title,
              artist,
              durationMs: 0,
              duration: 0,
              coverUrl: result?.song_art_image_thumbnail_url || null,
              source: 'stream',
              provider: 'itunes',
              externalId,
              lyricsMatch: true,
            } as StreamTrack & { lyricsMatch: true });
            if (out.length >= limit) break;
          }
          if (out.length >= limit) break;
        }
      }
    } catch (err: any) {
      console.warn('[Catalog] genius lyrics search failed:', err?.message || err);
    }
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * GET metadata endpoints (backed by metadataService)
 * ------------------------------------------------------------------ */

router.get('/trending', async (req, res) => {
  const limit = clampInt(req.query.limit, 1, 100, 50);
  try {
    const tracks = await trendingTracks(limit);
    if (!tracks.length) {
      return res.status(502).json({ error: 'Не удалось загрузить чарты. Проверьте подключение к интернету.' });
    }
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
      tracks: tracks.map(toCard),
      total: tracks.length,
      source: sourceOf(tracks),
      country: 'ru',
      updatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[Catalog] trending failed:', err?.message || err);
    return res.status(502).json({ error: 'Не удалось загрузить чарты. Проверьте подключение к интернету.' });
  }
});

router.get('/genre/:genre', async (req, res) => {
  const genre = String(req.params.genre || '').trim().slice(0, 60);
  if (!genre) return res.status(400).json({ error: 'Не указан жанр' });
  const limit = clampInt(req.query.limit, 1, 100, 50);
  try {
    const tracks = await genreTracks(genre, limit);
    if (!tracks.length) {
      return res.status(502).json({ error: `Не удалось загрузить жанр «${genre}»` });
    }
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
      tracks: tracks.map(toCard),
      total: tracks.length,
      source: sourceOf(tracks),
      genre,
      country: 'ru',
      updatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[Catalog] genre failed:', err?.message || err);
    return res.status(502).json({ error: `Не удалось загрузить жанр «${genre}»` });
  }
});

router.get('/search', async (req, res) => {
  const query = String(req.query.q || req.query.query || '').trim().slice(0, 200);
  const limit = clampInt(req.query.limit, 1, 100, 40);
  if (query.length < 2) return res.json({ tracks: [], total: 0, source: 'none', query });
  try {
    const [catalogTracks, lyricTracks] = await Promise.all([
      searchTracks(query, limit).catch((err: any) => {
        console.warn('[Catalog] metadata search failed:', err?.message || err);
        return [] as StreamTrack[];
      }),
      searchLyricsTracks(query, Math.min(12, limit)),
    ]);

    // Lyrics matches go first so they are never truncated by the catalog fill.
    const seen = new Set(
      lyricTracks.map((track) => `${track.artist} - ${track.title}`.toLowerCase())
    );
    const tracks = [
      ...lyricTracks,
      ...catalogTracks.filter((track) => {
        const key = `${track.artist} - ${track.title}`.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    ].slice(0, limit);

    res.set('Cache-Control', 'public, max-age=120');
    return res.json({
      tracks: tracks.map(toCard),
      total: tracks.length,
      source: sourceOf(tracks),
      country: 'ru',
      query,
    });
  } catch (err: any) {
    console.error('[Catalog] search failed:', err?.message || err);
    return res.status(502).json({ error: 'Не удалось выполнить поиск по каталогу' });
  }
});

router.get('/sections', async (req, res) => {
  const limit = clampInt(req.query.limit, 1, 100, 50);
  try {
    const sections = await catalogSections(limit);
    if (!sections.length) {
      return res.status(502).json({ error: 'Не удалось загрузить подборки каталога' });
    }
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
      sections: sections.map((section) => ({
        ...section,
        tracks: section.tracks.map(toCard),
      })),
      total: sections.reduce((sum, section) => sum + section.tracks.length, 0),
      updatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[Catalog] sections failed:', err?.message || err);
    return res.status(502).json({ error: 'Не удалось загрузить подборки каталога' });
  }
});

router.post('/wave', async (req, res) => {
  const body = req.body || {};
  const limit = clampInt(body.limit, 1, 100, 30);
  try {
    const tracks = await waveTracks({
      seedArtists: body.seedArtists,
      seedGenres: body.seedGenres,
      excludeIds: body.excludeIds,
      dislikedArtists: body.dislikedArtists,
      limit,
    });
    return res.json({
      tracks: tracks.map(toCard),
      total: tracks.length,
      source: sourceOf(tracks),
    });
  } catch (err: any) {
    console.error('[Catalog] wave failed:', err?.message || err);
    return res.status(502).json({ error: 'Не удалось собрать волну' });
  }
});

/* ------------------------------------------------------------------ *
 * Cached cover art (stored in S3 next to the audio)
 * ------------------------------------------------------------------ */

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
