import { Router, Response } from 'express';
import { db } from './db.js';
import { authenticateToken, AuthRequest } from './authMiddleware.js';

const router = Router();

// Get all playlists
router.get('/', (req, res) => {
  try {
    const playlists = db.playlists.findAll();
    return res.json(playlists);
  } catch (err) {
    console.error('Get playlists error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Create playlist
router.post('/', authenticateToken, (req: AuthRequest, res: Response) => {
  try {
    const { title, trackIds } = req.body;
    if (!title) {
      return res.status(400).json({ error: 'Playlist title is required' });
    }

    const newPlaylist = {
      id: 'pl_' + Date.now() + Math.random().toString(36).substr(2, 5),
      title,
      userId: req.user!.userId,
      trackIds: Array.isArray(trackIds) ? trackIds : [],
      createdAt: new Date().toISOString(),
    };

    db.playlists.create(newPlaylist);
    return res.status(201).json({ message: 'Playlist created successfully', playlist: newPlaylist });
  } catch (err) {
    console.error('Create playlist error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Update playlist (with IDOR protection)
router.put('/:id', authenticateToken, (req: AuthRequest, res: Response) => {
  try {
    const playlistId = req.params.id;
    const playlist = db.playlists.findById(playlistId);

    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    // IDOR Protection: verify owner
    if (playlist.userId !== req.user!.userId) {
      return res.status(403).json({ error: 'Forbidden: You do not own this playlist' });
    }

    const { title, trackIds } = req.body;
    if (title) playlist.title = title;
    if (Array.isArray(trackIds)) playlist.trackIds = trackIds;

    db.playlists.update(playlist);
    return res.json({ message: 'Playlist updated successfully', playlist });
  } catch (err) {
    console.error('Update playlist error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete playlist (with IDOR protection)
router.delete('/:id', authenticateToken, (req: AuthRequest, res: Response) => {
  try {
    const playlistId = req.params.id;
    const playlist = db.playlists.findById(playlistId);

    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    // IDOR Protection: verify owner
    if (playlist.userId !== req.user!.userId) {
      return res.status(403).json({ error: 'Forbidden: You do not own this playlist' });
    }

    db.playlists.delete(playlistId);
    return res.json({ message: 'Playlist deleted successfully' });
  } catch (err) {
    console.error('Delete playlist error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
