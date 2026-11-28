import type { CustomTheme } from './themes';

export interface Track {
  id: string;
  title: string;
  artist: string;
  filename: string;
  s3Key: string;
  userId: string;
  createdAt: string;
  // Catalog / external tracks
  source?: 'local' | 'catalog' | 'stream' | 'demo' | 'import';
  externalUrl?: string;
  externalId?: string;
  artwork?: string | null;
  artworkKey?: string | null;
  /** Cover returned by the streaming/catalog metadata endpoint. */
  coverUrl?: string;
  /** Duration in milliseconds (streaming API shape). */
  durationMs?: number;
  duration?: number;
  genre?: string;
  album?: string;
  /** Metadata provider: "itunes" | "deezer". */
  provider?: string;
  previewUrl?: string;
  /** True when the cached file is a short store preview instead of a full track. */
  preview?: boolean;
  /** Set on the client after the metadata card has been cached in S3. */
  resolved?: boolean;
}

export interface Playlist {
  id: string;
  title: string;
  userId: string;
  trackIds: string[];
  createdAt: string;
}

export interface User {
  id: string;
  email: string;
}

export interface AppSettings {
  /** Legacy accent used by older clients; kept in sync with the active theme. */
  accentColor: string;
  compactMode: boolean;
  /** Built-in theme id or a custom theme id. */
  themeId: string;
  customThemes: CustomTheme[];
  /** Base URL of the backend for the mobile app (empty = same origin). */
  backendUrl: string;
  s3Endpoint: string;
  s3Bucket: string;
  s3Region: string;
  s3AccessKey: string;
  s3SecretKey: string;
  skipLocalS3: boolean;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  smtpSecure: boolean;
  /** Downloader proxy URL (SOCKS5/HTTP). Empty = auto-detect a local proxy. */
  ytdlpProxy: string;
  /** Track transition engine: off / equal-power crossfade / DJ beat+EQ blend. */
  transitionMode: 'off' | 'crossfade' | 'dj';
  /** Crossfade length in seconds (2–10). */
  transitionDuration: number;
}
