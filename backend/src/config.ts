import fs from 'fs';
import path from 'path';

export interface AppConfig {
  // External S3-compatible storage (Cloudflare R2 / Supabase / MinIO / B2)
  s3Endpoint?: string;
  s3Bucket?: string;
  s3Region?: string;
  s3AccessKey?: string;
  s3SecretKey?: string;
  skipLocalS3?: boolean;
  // Outgoing mail for registration verification. Empty values use Ethereal locally.
  smtpHost?: string;
  smtpPort?: string;
  smtpUser?: string;
  smtpPass?: string;
  smtpFrom?: string;
  smtpSecure?: boolean;
  // Downloader proxy (SOCKS5 / HTTP). Empty = auto-detect a local proxy client.
  ytdlpProxy?: string;
  // Theme defaults (overridable per-client in localStorage)
  accentColor?: string;
  compactMode?: boolean;
}

const DEFAULT_CONFIG: AppConfig = {
  s3Endpoint: undefined,
  s3Bucket: undefined,
  s3Region: 'auto',
  s3AccessKey: undefined,
  s3SecretKey: undefined,
  skipLocalS3: false,
  smtpHost: undefined,
  smtpPort: '587',
  smtpUser: undefined,
  smtpPass: undefined,
  smtpFrom: undefined,
  smtpSecure: false,
  ytdlpProxy: '',
  accentColor: '#34d399',
  compactMode: false,
};

let configPath: string | null = null;
let cachedConfig: AppConfig = { ...DEFAULT_CONFIG };

export function setConfigPath(file: string) {
  configPath = file;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {}
  loadConfig();
}

export function loadConfig(): AppConfig {
  if (!configPath) return { ...DEFAULT_CONFIG };
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      cachedConfig = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
    }
  } catch {
    cachedConfig = { ...DEFAULT_CONFIG };
  }
  return { ...cachedConfig };
}

export function getConfig(): AppConfig {
  return { ...cachedConfig };
}

/** Keep only known, bounded fields — never persist arbitrary request bodies. */
function sanitizeConfig(partial: Partial<AppConfig>): Partial<AppConfig> {
  const clean: Partial<AppConfig> = {};
  const stringKeys = [
    's3Endpoint', 's3Bucket', 's3Region', 's3AccessKey', 's3SecretKey',
    'smtpHost', 'smtpPort', 'smtpUser', 'smtpPass', 'smtpFrom', 'accentColor',
    'ytdlpProxy',
  ] as const;

  for (const key of stringKeys) {
    const value = partial[key];
    if (typeof value === 'string') {
      (clean as Record<string, unknown>)[key] = value.slice(0, 500);
    }
  }
  if (clean.accentColor && !/^#[0-9a-fA-F]{6}$/.test(clean.accentColor)) {
    delete clean.accentColor;
  }
  if (typeof partial.skipLocalS3 === 'boolean') clean.skipLocalS3 = partial.skipLocalS3;
  if (typeof partial.compactMode === 'boolean') clean.compactMode = partial.compactMode;
  if (typeof partial.smtpSecure === 'boolean') clean.smtpSecure = partial.smtpSecure;

  return clean;
}

export function saveConfig(partial: Partial<AppConfig>): AppConfig {
  if (!configPath) throw new Error('Config path not set');
  cachedConfig = { ...cachedConfig, ...sanitizeConfig(partial) };
  try {
    fs.writeFileSync(configPath, JSON.stringify(cachedConfig, null, 2));
  } catch (err) {
    console.error('[Config] Failed to write config file:', err);
  }
  return { ...cachedConfig };
}

/** Non-blocking atomic write used by POST /api/settings for a fast 200 OK. */
export async function saveConfigAsync(partial: Partial<AppConfig>): Promise<AppConfig> {
  if (!configPath) throw new Error('Config path not set');
  cachedConfig = { ...cachedConfig, ...sanitizeConfig(partial) };
  const tempPath = `${configPath}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(cachedConfig, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.promises.rename(tempPath, configPath);
  return { ...cachedConfig };
}

export function applyConfigToEnv(config: AppConfig) {
  if (config.skipLocalS3 || config.s3Endpoint) {
    process.env.SKIP_LOCAL_S3 = '1';
    process.env.S3_ENDPOINT = config.s3Endpoint || process.env.S3_ENDPOINT || 'http://127.0.0.1:4569';
    process.env.S3_BUCKET = config.s3Bucket || process.env.S3_BUCKET || 'music-bucket';
    process.env.S3_REGION = config.s3Region || process.env.S3_REGION || 'auto';
    if (config.s3AccessKey) process.env.S3_ACCESS_KEY = config.s3AccessKey;
    if (config.s3SecretKey) process.env.S3_SECRET_KEY = config.s3SecretKey;
    console.log('[Config] External S3 storage enabled:', process.env.S3_ENDPOINT);
  } else {
    process.env.SKIP_LOCAL_S3 = '0';
    process.env.S3_ENDPOINT = process.env.S3_ENDPOINT || 'http://127.0.0.1:4569';
    process.env.S3_BUCKET = process.env.S3_BUCKET || 'music-bucket';
    process.env.S3_REGION = process.env.S3_REGION || 'us-east-1';
    process.env.S3_ACCESS_KEY = process.env.S3_ACCESS_KEY || 'S3RVER';
    process.env.S3_SECRET_KEY = process.env.S3_SECRET_KEY || 'S3RVER';
    console.log('[Config] Using local S3 emulator:', process.env.S3_ENDPOINT);
  }

  // Mail settings are applied independently from S3. Empty saved values keep
  // the process/.env value so a server configured by env keeps working.
  if (config.smtpHost) process.env.SMTP_HOST = config.smtpHost;
  if (config.smtpPort) process.env.SMTP_PORT = config.smtpPort;
  if (config.smtpUser) process.env.SMTP_USER = config.smtpUser;
  if (config.smtpPass) process.env.SMTP_PASS = config.smtpPass;
  if (config.smtpFrom) process.env.SMTP_FROM = config.smtpFrom;
  if (typeof config.smtpSecure === 'boolean') {
    process.env.SMTP_SECURE = config.smtpSecure ? 'true' : 'false';
  }
}
