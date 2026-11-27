import net from 'net';
import tls from 'tls';
import zlib from 'zlib';
import { resolveNetworkChannel } from './downloader.js';

/**
 * Metadata requests (itunes.apple.com/ru, Apple RSS, Deezer) may be blocked
 * from a direct connection. yt-dlp already knows how to use the auto-detected
 * local proxy (127.0.0.1:10808 / YTDLP_PROXY); this module gives the catalog
 * the same channel through a tiny HTTP/1.1 client over a SOCKS5 or HTTP CONNECT
 * tunnel. No extra runtime dependency is required.
 */

const UA = 'OpenMusic/2.0 catalog';
const MAX_HEADER_BYTES = 32 * 1024;

export function openTunnel(
  proxy: URL,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const isSocks = /^socks/i.test(proxy.protocol);
    const proxyPort = Number(proxy.port) || (isSocks ? 1080 : 8080);
    const socket = net.connect({ host: proxy.hostname, port: proxyPort });
    let settled = false;
    let buffer = Buffer.alloc(0);
    let stage = 0;

    const timer = setTimeout(() => fail(new Error('proxy connect timeout')), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', fail);
      socket.removeListener('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onClose = () => fail(new Error('proxy closed the connection'));

    const sendSocksConnect = () => {
      const hostBuffer = Buffer.from(host, 'utf8');
      const request = Buffer.alloc(7 + hostBuffer.length);
      request[0] = 0x05;
      request[1] = 0x01;
      request[2] = 0x00;
      request[3] = 0x03;
      request[4] = hostBuffer.length;
      hostBuffer.copy(request, 5);
      request.writeUInt16BE(port, 5 + hostBuffer.length);
      socket.write(request);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (isSocks) {
        if (stage === 0) {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x05) return fail(new Error('bad SOСKS5 handshake'));
          if (buffer[1] !== 0x00) return fail(new Error('proxy requires authentication'));
          buffer = buffer.subarray(2);
          stage = 1;
          sendSocksConnect();
        }
        if (stage === 1) {
          if (buffer.length < 4) return;
          if (buffer[0] !== 0x05) return fail(new Error('bad SOCKS5 response'));
          if (buffer[1] !== 0x00) return fail(new Error(`SOCKS5 connect failed (${buffer[1]})`));
          const atyp = buffer[3];
          const addressLength = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? buffer[4] + 1 : 0;
          if (!addressLength) return fail(new Error('bad SOCKS5 address type'));
          const needed = 4 + addressLength + 2;
          if (buffer.length < needed) return;
          done();
        }
        return;
      }

      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (buffer.length > MAX_HEADER_BYTES) fail(new Error('proxy response too large'));
        return;
      }
      const status = buffer.subarray(0, headerEnd).toString('utf8').split('\r\n')[0];
      if (!/^HTTP\/\d\.\d\s+2\d\d\b/.test(status)) {
        return fail(new Error(`proxy CONNECT failed: ${status}`));
      }
      done();
    };

    socket.once('error', fail);
    socket.once('close', onClose);
    socket.on('data', onData);
    socket.once('connect', () => {
      if (isSocks) {
        socket.write(Buffer.from([0x05, 0x01, 0x00]));
      } else {
        socket.write(
          `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: Keep-Alive\r\n\r\n`,
        );
      }
    });
  });
}

function dechunk(input: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < input.length) {
    const lineEnd = input.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(input.subarray(offset, lineEnd).toString('ascii').split(';')[0], 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    if (start + size > input.length) break;
    chunks.push(input.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(chunks);
}

function parseResponse(raw: Buffer): string {
  const headerEnd = raw.indexOf('\r\n\r\n');
  if (headerEnd < 0) throw new Error('empty proxy response');
  const head = raw.subarray(0, headerEnd).toString('utf8');
  const lines = head.split('\r\n');
  const status = Number(lines[0].split(' ')[1]);
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    throw new Error(`catalog HTTP ${Number.isFinite(status) ? status : lines[0]}`);
  }

  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim().toLowerCase());
  }

  let body = raw.subarray(headerEnd + 4);
  if (headers.get('transfer-encoding')?.includes('chunked')) body = dechunk(body);
  const encoding = headers.get('content-encoding') || '';
  if (encoding.includes('gzip')) body = zlib.gunzipSync(body);
  else if (encoding.includes('deflate')) body = zlib.inflateSync(body);
  return body.toString('utf8');
}

async function requestTextThroughProxy(
  targetUrl: string,
  proxyUrl: string,
  timeoutMs: number,
): Promise<string> {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const secure = target.protocol === 'https:';
  const port = Number(target.port) || (secure ? 443 : 80);
  const raw = await openTunnel(proxy, target.hostname, port, timeoutMs);

  let socket: net.Socket = raw;
  if (secure) {
    socket = await new Promise<net.Socket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TLS handshake timeout')), timeoutMs);
      const secureSocket = tls.connect({ socket: raw, servername: target.hostname });
      secureSocket.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(secureSocket);
      });
      secureSocket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  const path = `${target.pathname}${target.search}`;
  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('catalog proxy timeout'));
    }, timeoutMs);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks));
    };

    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('end', () => finish());
    socket.once('error', (err) => finish(err));
    socket.write(
      `GET ${path} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Accept: application/json\r\n` +
      `Accept-Encoding: gzip\r\n` +
      `User-Agent: ${UA}\r\n` +
      'Connection: close\r\n\r\n',
    );
  });

  socket.destroy();
  return parseResponse(body);
}

/** JSON request through the same proxy channel yt-dlp uses. */
export async function fetchJsonThroughCatalogProxy(url: string, timeoutMs: number): Promise<any> {
  const channel = await resolveNetworkChannel();
  if (!channel.proxy) throw new Error('no local proxy detected');
  const text = await requestTextThroughProxy(url, channel.proxy, timeoutMs);
  return JSON.parse(text);
}

/** True when a local proxy is currently available (used only for diagnostics). */
export async function hasCatalogProxy(): Promise<boolean> {
  const channel = await resolveNetworkChannel();
  return !!channel.proxy;
}
