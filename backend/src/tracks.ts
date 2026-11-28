import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import { PutObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from './s3.js';
import { db } from './db.js';
import { authenticateToken, AuthRequest } from './authMiddleware.js';
import { audioContentType, checkAudioMagicBytes } from './audio.js';

const router = Router();

// Configure multer for memory storage for security and stream handling
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB max
  },
  fileFilter: (req, file, cb) => {
    // Basic extension check
    const allowedExtensions = ['.mp3', '.wav', '.ogg', '.m4a'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowedExtensions.includes(ext)) {
      return cb(new Error('Only audio files (.mp3, .wav, .ogg, .m4a) are allowed!'));
    }
    cb(null, true);
  },
});

function cleanMeta(value: unknown, fallback: string, max = 180): string {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : fallback;
}

function safeDuration(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n < 86400 ? Math.round(n) : undefined;
}

// 1. Upload Track
router.post('/upload', authenticateToken, upload.single('audio'), async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No audio file provided' });
    }

    const { title, artist } = req.body;
    if (!title || !artist) {
      return res.status(400).json({ error: 'Title and artist are required' });
    }

    // Protection against Path Traversal in filename
    const safeFilename = path.basename(req.file.originalname).replace(/[^a-zA-Z0-9_\-\.]/g, '_');
    const ext = path.extname(safeFilename).slice(1).toLowerCase();

    // Verify magic bytes
    if (!checkAudioMagicBytes(req.file.buffer)) {
      return res.status(400).json({ error: 'Invalid file format: Magic bytes do not match valid audio files' });
    }
    if (req.file.buffer.length < 10 * 1024) {
      return res.status(400).json({ error: 'Audio file is too small' });
    }

    const trackId = 'trk_' + Date.now() + Math.random().toString(36).substr(2, 5);
    const s3Key = `tracks/${trackId}_${safeFilename}`;

    // Always send an explicit browser-friendly audio content type. multer's
    // mimetype comes from the browser and is often empty or application/octet-stream.
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: s3Key,
      Body: req.file.buffer,
      ContentLength: req.file.buffer.length,
      ContentType: audioContentType(ext),
    }));

    const newTrack = {
      id: trackId,
      title,
      artist,
      filename: safeFilename,
      s3Key,
      userId: req.user!.userId,
      createdAt: new Date().toISOString(),
      source: 'local' as const,
      duration: safeDuration(req.body.duration),
    };

    db.tracks.create(newTrack);

    return res.status(201).json({
      message: 'Track uploaded successfully to cloud storage',
      track: newTrack,
    });
  } catch (err: any) {
    console.error('Upload error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error during upload' });
  }
});

// 2. Get All Tracks
router.get('/', (req, res) => {
  try {
    const tracks = db.tracks.findAll();
    return res.json(tracks);
  } catch (err) {
    console.error('Get tracks error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Update real audio duration once the browser has loaded metadata.
router.patch('/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const track = db.tracks.findById(req.params.id);
    if (!track) {
      return res.status(404).json({ error: 'Track not found' });
    }
    if (track.userId !== 'system' && track.userId !== req.user!.userId && track.source !== 'catalog') {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const duration = safeDuration(req.body?.duration);
    if (!duration) {
      return res.status(400).json({ error: 'Invalid duration' });
    }

    const updated = { ...track, duration };
    db.tracks.update(updated);
    return res.json({ track: updated });
  } catch (err) {
    console.error('Update track error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 3. Stream Track with Range 206 Partial Content support
router.get('/:id/stream', async (req, res) => {
  try {
    const trackId = req.params.id;
    const track = db.tracks.findById(trackId);

    if (!track) {
      return res.status(404).json({ error: 'Track not found' });
    }

    // HEAD gives metadata without opening a body stream. The old implementation
    // fetched the whole object first and discarded that stream for range requests,
    // which leaked S3 sockets on every seek.
    let head;
    try {
      head = await s3Client.send(new HeadObjectCommand({
        Bucket: BUCKET_NAME,
        Key: track.s3Key,
      }));
    } catch (err: any) {
      if (
        err?.name === 'NoSuchKey' ||
        err?.name === 'NotFound' ||
        err?.$metadata?.httpStatusCode === 404
      ) {
        return res.status(404).json({ error: 'Audio file not found' });
      }
      throw err;
    }

    const contentLength = Number(head.ContentLength) || 0;
    const contentType = head.ContentType || 'audio/mpeg';
    const rangeHeader = req.headers.range;

    if (contentLength === 0) {
      return res.status(404).json({ error: 'Audio file not found' });
    }

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      let start = 0;
      let end = contentLength - 1;

      if (match && match[1] === '' && match[2]) {
        // Suffix range: bytes=-500
        start = Math.max(0, contentLength - parseInt(match[2], 10));
      } else if (match && match[1]) {
        start = parseInt(match[1], 10);
        if (match[2]) end = parseInt(match[2], 10);
      } else {
        res.status(416).setHeader('Content-Range', `bytes */${contentLength}`);
        return res.end();
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= contentLength || end < start) {
        res.status(416).setHeader('Content-Range', `bytes */${contentLength}`);
        return res.end();
      }
      end = Math.min(end, contentLength - 1);

      const rangeS3Obj = await s3Client.send(new GetObjectCommand({
        Bucket: BUCKET_NAME,
        Key: track.s3Key,
        Range: `bytes=${start}-${end}`,
      }));

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${contentLength}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType,
      });

      const stream = rangeS3Obj.Body as any;
      res.on('close', () => stream?.destroy?.());
      stream.pipe(res);
    } else {
      const s3Obj = await s3Client.send(new GetObjectCommand({
        Bucket: BUCKET_NAME,
        Key: track.s3Key,
      }));

      res.writeHead(200, {
        'Content-Length': contentLength,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
      });

      const stream = s3Obj.Body as any;
      res.on('close', () => stream?.destroy?.());
      stream.pipe(res);
    }
  } catch (err: any) {
    console.error('Stream error:', err);
    return res.status(500).json({ error: 'Internal server error during streaming' });
  }
});

export default router;
