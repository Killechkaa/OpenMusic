import fs from 'fs';
import path from 'path';
import YTDlpWrap from 'yt-dlp-wrap';

const binaryName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
const binDir = path.resolve(
  process.env.YTDLP_BIN_DIR || path.join(process.cwd(), 'backend', 'bin')
);

/**
 * Explicit override is useful for packaged builds and tests. Otherwise the
 * binary is kept in backend/bin (or YTDLP_BIN_DIR when the desktop app sets it).
 */
export const YTDLP_BINARY_PATH = process.env.YTDLP_BINARY_PATH
  ? path.resolve(process.env.YTDLP_BINARY_PATH)
  : path.join(binDir, binaryName);

let pendingDownload: Promise<string> | null = null;

function isUsableBinary(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).size > 1024 * 1024;
  } catch {
    return false;
  }
}

/** Download the latest yt-dlp release once, reusing a concurrent download. */
export async function ensureYtDlpBinary(): Promise<string> {
  // Always join an in-flight download before trusting an existing file: a
  // partially written binary can already exceed the size threshold.
  if (pendingDownload) return pendingDownload;
  if (isUsableBinary(YTDLP_BINARY_PATH)) return YTDLP_BINARY_PATH;

  if (process.env.YTDLP_BINARY_PATH) {
    throw new Error('Configured YTDLP_BINARY_PATH is missing or invalid');
  }

  if (!pendingDownload) {
    pendingDownload = (async () => {
      fs.mkdirSync(binDir, { recursive: true });
      await YTDlpWrap.downloadFromGithub(YTDLP_BINARY_PATH);
      if (!isUsableBinary(YTDLP_BINARY_PATH)) {
        throw new Error('Downloaded yt-dlp binary is invalid');
      }
      return YTDLP_BINARY_PATH;
    })().catch((err) => {
      pendingDownload = null;
      try {
        if (fs.existsSync(YTDLP_BINARY_PATH)) fs.unlinkSync(YTDLP_BINARY_PATH);
      } catch {}
      throw err;
    });
  }

  return pendingDownload;
}

export function createYtDlp(binaryPath: string = YTDLP_BINARY_PATH): YTDlpWrap {
  return new YTDlpWrap(binaryPath);
}
