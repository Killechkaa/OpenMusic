import fs from 'fs';
import path from 'path';

const dbFile = process.env.DB_FILE
  ? path.resolve(process.env.DB_FILE)
  : path.resolve(process.cwd(), 'database.json');

// Ensure the parent directory exists (desktop app stores data in userData)
const dbDir = path.dirname(dbFile);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

export interface VerificationState {
  codeHash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  /** Older records without this field are treated as already verified. */
  verified?: boolean;
  verification?: VerificationState;
}

export interface Track {
  id: string;
  title: string;
  artist: string;
  filename: string;
  s3Key: string;
  userId: string;
  createdAt: string;
  source?: 'local' | 'demo' | 'catalog' | 'import' | 'stream';
  externalUrl?: string;
  externalId?: string;
  duration?: number;
  artwork?: string | null;
  artworkKey?: string | null;
  album?: string;
  genre?: string;
  /** Metadata provider for catalog tracks: "itunes" | "deezer". */
  provider?: string;
  /** True when the cached S3 object is the 30s store preview, not a full track. */
  preview?: boolean;
}

interface Playlist {
  id: string;
  title: string;
  userId: string;
  trackIds: string[];
  createdAt: string;
}

interface DatabaseSchema {
  users: User[];
  tracks: Track[];
  playlists: Playlist[];
}

function readDb(): DatabaseSchema {
  if (!fs.existsSync(dbFile)) {
    const initial: DatabaseSchema = { users: [], tracks: [], playlists: [] };
    fs.writeFileSync(dbFile, JSON.stringify(initial, null, 2));
    return initial;
  }
  try {
    const data = fs.readFileSync(dbFile, 'utf-8');
    return JSON.parse(data);
  } catch {
    return { users: [], tracks: [], playlists: [] };
  }
}

function writeDb(data: DatabaseSchema) {
  fs.writeFileSync(dbFile, JSON.stringify(data, null, 2));
}

export const db = {
  users: {
    findByEmail(email: string): User | undefined {
      const data = readDb();
      const needle = email.trim().toLowerCase();
      return data.users.find(u => u.email.toLowerCase() === needle);
    },
    findById(id: string): User | undefined {
      const data = readDb();
      return data.users.find(u => u.id === id);
    },
    create(user: User) {
      const data = readDb();
      data.users.push(user);
      writeDb(data);
    },
    update(user: User) {
      const data = readDb();
      const index = data.users.findIndex(u => u.id === user.id);
      if (index !== -1) {
        data.users[index] = user;
        writeDb(data);
      }
    },
    delete(id: string) {
      const data = readDb();
      data.users = data.users.filter(u => u.id !== id);
      writeDb(data);
    }
  },
  tracks: {
    findAll(): Track[] {
      // Never surface half-written / broken records left by failed imports.
      return readDb().tracks.filter(t =>
        !!t && typeof t.id === 'string' && !!t.id &&
        typeof t.title === 'string' && !!t.title.trim() &&
        typeof t.artist === 'string' && !!t.artist.trim() &&
        typeof t.s3Key === 'string' && !!t.s3Key
      );
    },
    findById(id: string): Track | undefined {
      return this.findAll().find(t => t.id === id);
    },
    create(track: Track) {
      const data = readDb();
      data.tracks.push(track);
      writeDb(data);
    },
    update(track: Track) {
      const data = readDb();
      const index = data.tracks.findIndex(t => t.id === track.id);
      if (index !== -1) {
        data.tracks[index] = track;
        writeDb(data);
      }
    },
    /** Physically removes half-written records left by failed imports. */
    purgeInvalid() {
      const data = readDb();
      const valid = data.tracks.filter(t =>
        !!t && typeof t.id === 'string' && !!t.id &&
        typeof t.title === 'string' && !!t.title.trim() &&
        typeof t.artist === 'string' && !!t.artist.trim() &&
        typeof t.s3Key === 'string' && !!t.s3Key
      );
      if (valid.length === data.tracks.length) return 0;

      const removedIds = new Set(
        data.tracks.filter(t => !valid.includes(t)).map(t => t.id)
      );
      data.tracks = valid;
      data.playlists = (data.playlists || []).map(pl => ({
        ...pl,
        trackIds: (pl.trackIds || []).filter((id: string) => !removedIds.has(id)),
      }));
      writeDb(data);
      return removedIds.size;
    }
  },
  playlists: {
    findAll(): Playlist[] {
      return readDb().playlists;
    },
    findById(id: string): Playlist | undefined {
      const data = readDb();
      return data.playlists.find(p => p.id === id);
    },
    create(playlist: Playlist) {
      const data = readDb();
      data.playlists.push(playlist);
      writeDb(data);
    },
    update(playlist: Playlist) {
      const data = readDb();
      const index = data.playlists.findIndex(p => p.id === playlist.id);
      if (index !== -1) {
        data.playlists[index] = playlist;
        writeDb(data);
      }
    },
    delete(id: string) {
      const data = readDb();
      data.playlists = data.playlists.filter(p => p.id !== id);
      writeDb(data);
    }
  }
};
