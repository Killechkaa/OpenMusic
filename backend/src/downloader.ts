import net from 'net';
import { getConfig } from './config.js';
import { ensureYtDlpBinary, createYtDlp } from './ytdlp.js';

/**
 * Local ports used by popular background proxy clients:
 * 1080 — generic SOCKS5 (Shadowsocks, SSH), 10808 — v2rayN/Xray,
 * 2080 — Nekoray, 7890 — Clash/Verge, 40000 — Cloudflare WARP.
 */
export const LOCAL_PROXY_PORTS = [1080, 10808, 2080, 7890, 40000];
const LOCAL_PROXY_HOST = '127.0.0.1';
const DETECT_TIMEOUT_MS = 150;
const DETECT_CACHE_MS = 15_000;

export type ProxySource = 'env' | 'config' | 'auto' | 'none';
export type ChannelMode = 'direct' | 'auto-proxy' | 'manual-proxy';

export interface NetworkChannel {
  mode: ChannelMode;
  /** Proxy URL passed to yt-dlp, or null for a direct connection. */
  proxy: string | null;
  source: ProxySource;
  /** Ports that answered the probe (auto mode only). */
  detectedPorts?: number[];
}

/** Accept "127.0.0.1:1080", "socks5h://host:port" and "http://host:port". */
export function normalizeProxy(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `socks5://${value}`;
}

function isPortOpen(port: number, timeoutMs = DETECT_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, LOCAL_PROXY_HOST);
  });
}

export async function detectLocalProxyPorts(ports = LOCAL_PROXY_PORTS): Promise<number[]> {
  const checks = await Promise.all(ports.map(async (port) => ((await isPortOpen(port)) ? port : 0)));
  return checks.filter(Boolean);
}

let cached: { at: number; channel: NetworkChannel } | null = null;

/**
 * Resolve the channel yt-dlp should use: an explicit proxy (env or saved
 * setting) wins, otherwise a local proxy client is auto-detected.
 */
export async function resolveNetworkChannel(force = false): Promise<NetworkChannel> {
  const fromEnv = normalizeProxy(
    process.env.YTDLP_PROXY ||
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      ''
  );
  if (fromEnv) {
    return { mode: 'manual-proxy', proxy: fromEnv, source: 'env' };
  }

  const fromConfig = normalizeProxy(getConfig().ytdlpProxy || '');
  if (fromConfig) {
    return { mode: 'manual-proxy', proxy: fromConfig, source: 'config' };
  }

  if (!force && cached && Date.now() - cached.at < DETECT_CACHE_MS) {
    return cached.channel;
  }

  const openPorts = await detectLocalProxyPorts();
  const channel: NetworkChannel = openPorts.length
    ? {
        mode: 'auto-proxy',
        proxy: `socks5://${LOCAL_PROXY_HOST}:${openPorts[0]}`,
        source: 'auto',
        detectedPorts: openPorts,
      }
    : { mode: 'direct', proxy: null, source: 'none' };

  cached = { at: Date.now(), channel };
  return channel;
}

export interface NetworkArgOptions {
  socketTimeout?: number;
  retries?: number;
  /** Adds YouTube extractor tweaks (android + web clients). */
  youtube?: boolean;
}

/**
 * Resilience flags that survive connection resets and DPI: IPv4 only, short
 * socket timeout, a couple of retries and the proxy when one is available.
 */
export function networkArgs(channel: NetworkChannel, options: NetworkArgOptions = {}): string[] {
  const args = [
    '--force-ipv4',
    '--socket-timeout', String(options.socketTimeout ?? 10),
    '--retries', String(options.retries ?? 2),
    '--no-warnings',
    '--no-check-certificates',
    '--geo-bypass',
    '--concurrent-fragments', '4',
  ];
  if (channel.proxy) args.push('--proxy', channel.proxy);
  if (options.youtube) args.push('--extractor-args', 'youtube:player_client=android,web');
  return args;
}

export type SourceKind = 'soundcloud' | 'youtube' | 'direct';

export interface SourceAttempt {
  kind: SourceKind;
  label: string;
  target: string;
}

/**
 * Cascade: SoundCloud first (usually reachable when YouTube is throttled),
 * then YouTube with resilient flags, and finally whatever the caller had.
 */
export function searchCandidates(query: string, directTarget?: string): SourceAttempt[] {
  const search = query.slice(0, 240);
  const attempts: SourceAttempt[] = [];

  if (directTarget) {
    attempts.push({
      kind: isYouTubeUrl(directTarget) ? 'youtube' : 'direct',
      label: isYouTubeUrl(directTarget) ? 'YouTube (ссылка)' : 'ссылка',
      target: directTarget,
    });
  }

  attempts.push({ kind: 'soundcloud', label: 'SoundCloud', target: `scsearch1:${search}` });
  attempts.push({ kind: 'youtube', label: 'YouTube', target: `ytsearch1:${search}` });
  return attempts;
}

function isYouTubeUrl(target: string): boolean {
  return /^https?:\/\/(?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be)\//i.test(target);
}

/** One readable line from a yt-dlp failure (its message starts with newlines). */
export function shortError(err: unknown): string {
  const anyErr = err as { stderr?: string; message?: string } | undefined;
  const raw = String(anyErr?.stderr || anyErr?.message || err || '');
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const picked = lines.find((line) => /^ERROR:/i.test(line))
    || lines.find((line) => !/^Error code: Error: Command failed/i.test(line))
    || lines[0]
    || 'неизвестная ошибка';

  // Explain common network failures instead of showing a garbled Python trace.
  if (/10054|ConnectionReset|ECONNRESET|reset by peer/i.test(raw)) {
    return 'соединение сброшено (сеть блокирует запрос)';
  }
  if (/timed? ?out|ETIMEDOUT|ReadTimeout/i.test(raw)) return 'таймаут соединения';
  if (/HTTP Error 403/i.test(raw)) return 'источник отклонил запрос (403)';
  if (/Unable to download (?:webpage|API page)/i.test(raw) && /certificate|SSL|TLS/i.test(raw)) {
    return 'TLS-соединение подменено или заблокировано';
  }

  const readable = picked
    .replace(/^ERROR:\s*/i, '')
    .replace(/[^\x20-\x7E\u0400-\u04FF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (readable || 'источник недоступен').slice(0, 180);
}

export interface ProbeResult {
  ok: boolean;
  label: string;
  ms: number;
  detail?: string;
}

export interface DownloaderTestResult {
  ok: boolean;
  version: string | null;
  channel: NetworkChannel;
  probes: ProbeResult[];
  error?: string;
}

function withTimeout(timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

async function probeSource(
  ytdlp: ReturnType<typeof createYtDlp>,
  channel: NetworkChannel,
  attempt: SourceAttempt
): Promise<ProbeResult> {
  const started = Date.now();
  const timer = withTimeout(18_000);
  try {
    const stdout = await ytdlp.execPromise(
      [
        attempt.target,
        '--flat-playlist',
        '--dump-json',
        '--playlist-end', '1',
        '--skip-download',
        ...networkArgs(channel, { socketTimeout: 8, retries: 1, youtube: attempt.kind === 'youtube' }),
      ],
      { maxBuffer: 4 * 1024 * 1024 },
      timer.signal
    );
    const found = stdout.trim().length > 0;
    return {
      ok: found,
      label: attempt.label,
      ms: Date.now() - started,
      detail: found ? 'источник отвечает' : 'пустой ответ',
    };
  } catch (err: any) {
    return {
      ok: false,
      label: attempt.label,
      ms: Date.now() - started,
      detail: shortError(err),
    };
  } finally {
    timer.clear();
  }
}

/** Version, active channel and a quick reachability probe for the settings UI. */
export async function testDownloader(): Promise<DownloaderTestResult> {
  const channel = await resolveNetworkChannel(true);
  let version: string | null = null;
  let ytdlp: ReturnType<typeof createYtDlp>;

  try {
    const binaryPath = await ensureYtDlpBinary();
    ytdlp = createYtDlp(binaryPath);
    const timer = withTimeout(10_000);
    try {
      version = (await ytdlp.execPromise(['--version'], { maxBuffer: 1024 * 1024 }, timer.signal))
        .trim()
        .split('\n')[0];
    } finally {
      timer.clear();
    }
  } catch (err: any) {
    return {
      ok: false,
      version: null,
      channel,
      probes: [],
      error: `yt-dlp не запускается: ${shortError(err)}`,
    };
  }

  const probes = await Promise.all([
    probeSource(ytdlp, channel, {
      kind: 'soundcloud',
      label: 'SoundCloud',
      target: 'scsearch1:daft punk get lucky',
    }),
    probeSource(ytdlp, channel, {
      kind: 'youtube',
      label: 'YouTube',
      target: 'ytsearch1:daft punk get lucky',
    }),
  ]);

  return {
    ok: probes.some((probe) => probe.ok),
    version,
    channel,
    probes,
  };
}
