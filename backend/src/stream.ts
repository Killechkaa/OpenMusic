import { Router } from 'express';
import type { Request, Response } from 'express';
import { authenticateToken } from './authMiddleware.js';
import type { AuthRequest } from './authMiddleware.js';
import {
  StreamNotFoundError,
  playStreamTrack,
  prefetchTrack,
  saveStreamTrackToLibrary,
} from './streamService.js';
import type { StreamTrackMeta } from './streamService.js';

const router = Router();

function readString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0].trim();
  }
  return '';
}

function readDuration(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function readMeta(source: Record<string, unknown>): StreamTrackMeta {
  const artist = readString(source.artist);
  const title = readString(source.title);
  return {
    artist,
    title,
    duration: readDuration(source.duration),
    coverUrl: readString(source.coverUrl) || undefined,
    album: readString(source.album) || undefined,
  };
}

router.get('/play', async (req: Request, res: Response): Promise<void> => {
  const meta = readMeta(req.query as Record<string, unknown>);

  if (!meta.artist || !meta.title) {
    res.status(400).json({ error: 'artist and title are required' });
    return;
  }

  const rangeHeader =
    typeof req.headers.range === 'string' ? req.headers.range : undefined;

  try {
    await playStreamTrack(res, meta, rangeHeader);
  } catch (err) {
    console.error('[stream] /play failed:', err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof StreamNotFoundError) {
      res.status(404).json({ error: 'Track not found' });
      return;
    }
    res.status(502).json({ error: 'Failed to stream track' });
  }
});

router.post('/prefetch', (req: Request, res: Response): void => {
  const meta = readMeta((req.body ?? {}) as Record<string, unknown>);

  if (!meta.artist || !meta.title) {
    res.status(400).json({ error: 'artist and title are required' });
    return;
  }

  void prefetchTrack(meta).catch((err) => {
    console.error('[stream] /prefetch failed:', err);
  });

  res.json({ ok: true });
});

router.post(
  '/save',
  authenticateToken,
  async (req: AuthRequest, res: Response): Promise<void> => {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Access token required' });
      return;
    }

    const meta = readMeta((req.body ?? {}) as Record<string, unknown>);
    if (!meta.artist || !meta.title) {
      res.status(400).json({ error: 'artist and title are required' });
      return;
    }

    try {
      const track = await saveStreamTrackToLibrary({ ...meta, userId });
      res.status(201).json({ ok: true, track });
    } catch (err) {
      console.error('[stream] /save failed:', err);
      if (err instanceof StreamNotFoundError) {
        res.status(404).json({ error: 'Track not found' });
        return;
      }
      res.status(502).json({ error: 'Failed to save track' });
    }
  }
);

export default router;
