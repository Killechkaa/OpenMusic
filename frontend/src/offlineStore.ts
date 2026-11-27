/**
 * Offline favorites + audio cache.
 *
 * IndexedDB layout (`openmusic_offline_db`):
 *  - `favorites_meta` — unlimited list of FavoriteRecord (track snapshot + status)
 *  - `offline_blobs`  — the actual audio Blob, `hot` or `archived` (compressed)
 *
 * The legacy localStorage collection (`openmusic_favorites_v1`) is migrated on
 * first init and stays the synchronous bootstrap source for the UI.
 */
import type { Track } from './types';

const DB_NAME = 'openmusic_offline_db';
const DB_VERSION = 1;
const META_STORE = 'favorites_meta';
const BLOB_STORE = 'offline_blobs';
const LEGACY_KEY = 'openmusic_favorites_v1';
const AUTO_KEY = 'openmusic_offline_auto_v1';

const ARCHIVE_AFTER_MS = 14 * 86400 * 1000;
const GZIP_PREFIX = 'gzip:';

export type OfflineStatus = 'none' | 'downloading' | 'hot' | 'archived';

export interface FavoriteRecord {
  /** Track id — primary key. */
  id: string;
  track: Track;
  addedAt: number;
  lastPlayedAt: number;
  offlineStatus: OfflineStatus;
  sizeBytes: number;
}

interface OfflineBlobRecord {
  id: string;
  blob: Blob;
  tier: 'hot' | 'archived';
  mimeType: string;
  updatedAt: number;
}

export interface OfflineBatchProgress {
  done: number;
  total: number;
  failed: number;
  bytes: number;
  currentId?: string;
}

export interface OfflineStats {
  hot: number;
  archived: number;
  bytes: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let initPromise: Promise<void> | null = null;

function requestAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openOfflineDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(BLOB_STORE)) {
        db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Cannot open IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB upgrade blocked'));
  });
  return dbPromise;
}

async function getMeta(id: string): Promise<FavoriteRecord | undefined> {
  const db = await openOfflineDb();
  const tx = db.transaction(META_STORE, 'readonly');
  return requestAsPromise<FavoriteRecord | undefined>(tx.objectStore(META_STORE).get(id));
}

async function putMeta(record: FavoriteRecord): Promise<void> {
  const db = await openOfflineDb();
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).put(record);
  await txDone(tx);
}

async function deleteMeta(id: string): Promise<void> {
  const db = await openOfflineDb();
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).delete(id);
  await txDone(tx);
}

async function getBlobRecord(id: string): Promise<OfflineBlobRecord | undefined> {
  const db = await openOfflineDb();
  const tx = db.transaction(BLOB_STORE, 'readonly');
  return requestAsPromise<OfflineBlobRecord | undefined>(tx.objectStore(BLOB_STORE).get(id));
}

async function putBlobRecord(record: OfflineBlobRecord): Promise<void> {
  const db = await openOfflineDb();
  const tx = db.transaction(BLOB_STORE, 'readwrite');
  tx.objectStore(BLOB_STORE).put(record);
  await txDone(tx);
}

async function deleteBlobRecord(id: string): Promise<void> {
  const db = await openOfflineDb();
  const tx = db.transaction(BLOB_STORE, 'readwrite');
  tx.objectStore(BLOB_STORE).delete(id);
  await txDone(tx);
}

function readLegacyFavorites(): Track[] {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: Track[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const track = item as Track;
      if (typeof track.id !== 'string' || !track.id || seen.has(track.id)) continue;
      seen.add(track.id);
      out.push(track);
    }
    return out;
  } catch {
    return [];
  }
}

/** Create stores and move the legacy localStorage collection into IndexedDB. */
export async function initOfflineStore(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const db = await openOfflineDb();
    const tx = db.transaction(META_STORE, 'readonly');
    const existing = await requestAsPromise<FavoriteRecord[]>(tx.objectStore(META_STORE).getAll());
    const have = new Set(existing.map((record) => record.id));
    const legacy = readLegacyFavorites().filter((track) => !have.has(track.id));
    if (!legacy.length) return;
    const now = Date.now();
    const write = db.transaction(META_STORE, 'readwrite');
    const store = write.objectStore(META_STORE);
    for (const track of legacy) {
      const record: FavoriteRecord = {
        id: track.id,
        track,
        addedAt: now,
        lastPlayedAt: 0,
        offlineStatus: 'none',
        sizeBytes: 0,
      };
      store.put(record);
    }
    await txDone(write);
  })();
  return initPromise;
}

/** Keep `favorites_meta` in sync with the local favorites collection. */
export async function syncFavoriteRecords(tracks: Track[]): Promise<void> {
  await initOfflineStore();
  const db = await openOfflineDb();
  const tx = db.transaction(META_STORE, 'readonly');
  const existing = await requestAsPromise<FavoriteRecord[]>(tx.objectStore(META_STORE).getAll());
  const current = new Map(existing.map((record) => [record.id, record]));
  const wanted = new Set(tracks.map((track) => track.id));
  const now = Date.now();

  for (const record of existing) {
    if (wanted.has(record.id)) continue;
    await deleteMeta(record.id);
    await deleteBlobRecord(record.id);
  }

  for (const track of tracks) {
    const previous = current.get(track.id);
    await putMeta({
      id: track.id,
      track,
      addedAt: previous?.addedAt ?? now,
      lastPlayedAt: previous?.lastPlayedAt ?? 0,
      offlineStatus: previous?.offlineStatus ?? 'none',
      sizeBytes: previous?.sizeBytes ?? 0,
    });
  }
}

export async function getFavoriteRecords(): Promise<FavoriteRecord[]> {
  await initOfflineStore();
  const db = await openOfflineDb();
  const tx = db.transaction(META_STORE, 'readonly');
  return requestAsPromise<FavoriteRecord[]>(tx.objectStore(META_STORE).getAll());
}

export async function getOfflineMetaMap(): Promise<Map<string, FavoriteRecord>> {
  const records = await getFavoriteRecords();
  return new Map(records.map((record) => [record.id, record]));
}

export async function getOfflineStats(): Promise<OfflineStats> {
  const records = await getFavoriteRecords();
  let hot = 0;
  let archived = 0;
  let bytes = 0;
  for (const record of records) {
    if (record.offlineStatus === 'hot') hot += 1;
    else if (record.offlineStatus === 'archived') archived += 1;
    else continue;
    bytes += record.sizeBytes || 0;
  }
  return { hot, archived, bytes };
}

export function getAutoOffline(): boolean {
  try {
    return localStorage.getItem(AUTO_KEY) === '1';
  } catch {
    return false;
  }
}

export function setAutoOffline(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_KEY, enabled ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** Download one track into IndexedDB and mark it `hot`. */
export async function downloadTrackForOffline(track: Track, streamUrl: string): Promise<number> {
  if (!streamUrl) throw new Error('Нет ссылки на аудио');
  await initOfflineStore();
  const response = await fetch(streamUrl);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob.size) throw new Error('Пустой аудиофайл');
  const existing = await getMeta(track.id);
  const now = Date.now();

  await putBlobRecord({
    id: track.id,
    blob,
    tier: 'hot',
    mimeType: blob.type || 'audio/mpeg',
    updatedAt: now,
  });
  await putMeta({
    id: track.id,
    track,
    addedAt: existing?.addedAt ?? now,
    lastPlayedAt: now,
    offlineStatus: 'hot',
    sizeBytes: blob.size,
  });

  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    void navigator.storage.persist().catch(() => undefined);
  }
  return blob.size;
}

/** Queue every favorite for offline download, 2 fetches in parallel. */
export async function downloadAllFavoritesOffline(
  tracks: Track[],
  getUrl: (track: Track) => string,
  onProgress?: (progress: OfflineBatchProgress) => void,
): Promise<OfflineBatchProgress> {
  await initOfflineStore();
  const records = await getOfflineMetaMap();
  const pending = tracks.filter((track) => {
    const status = records.get(track.id)?.offlineStatus;
    return status !== 'hot' && status !== 'archived';
  });

  const progress: OfflineBatchProgress = {
    done: 0,
    total: pending.length,
    failed: 0,
    bytes: 0,
  };
  onProgress?.({ ...progress });

  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const track = pending[cursor];
      cursor += 1;
      progress.currentId = track.id;
      try {
        const size = await downloadTrackForOffline(track, getUrl(track));
        progress.bytes += size;
      } catch {
        progress.failed += 1;
      }
      progress.done += 1;
      onProgress?.({ ...progress });
    }
  };

  await Promise.all([worker(), worker()]);
  progress.currentId = undefined;
  onProgress?.({ ...progress });
  return progress;
}

// ---------------------------------------------------------------------------
// Compression / archive tier
// ---------------------------------------------------------------------------

function toGzipMime(original: string): string {
  return GZIP_PREFIX + (original || 'audio/mpeg');
}

function fromGzipMime(mime: string): string {
  return mime.startsWith(GZIP_PREFIX) ? mime.slice(GZIP_PREFIX.length) || 'audio/mpeg' : 'audio/mpeg';
}

async function gzipBlob(blob: Blob): Promise<Blob | null> {
  const CS = (globalThis as unknown as { CompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array> }).CompressionStream;
  if (!CS || typeof blob.stream !== 'function') return null;
  try {
    const stream = blob.stream().pipeThrough(new CS('gzip'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Blob([buffer], { type: 'application/gzip' });
  } catch {
    return null;
  }
}

async function gunzipBlob(blob: Blob): Promise<Blob | null> {
  const DS = (globalThis as unknown as { DecompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
  if (!DS) return null;
  try {
    const stream = blob.stream().pipeThrough(new DS('gzip'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Blob([buffer], { type: fromGzipMime(blob.type || GZIP_PREFIX) });
  } catch {
    return null;
  }
}

function encodeWavMono(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** Decode, resample to 22050 Hz mono and re-encode as a small WAV. */
async function wavTranscodeBlob(blob: Blob): Promise<Blob | null> {
  const AudioCtor = (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    || (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const OfflineCtor = (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  if (!AudioCtor || !OfflineCtor) return null;
  let decodeContext: AudioContext | null = null;
  try {
    const arrayBuffer = await blob.arrayBuffer();
    decodeContext = new AudioCtor();
    const decoded = await decodeContext.decodeAudioData(arrayBuffer.slice(0));
    const frames = Math.max(1, Math.ceil(decoded.duration * 22050));
    const offline = new OfflineCtor(1, frames, 22050);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return encodeWavMono(rendered.getChannelData(0), 22050);
  } catch {
    return null;
  } finally {
    void decodeContext?.close().catch(() => undefined);
  }
}

async function compressForArchive(blob: Blob): Promise<{ blob: Blob; mimeType: string }> {
  const originalMime = blob.type || 'audio/mpeg';
  const gzipped = await gzipBlob(blob);
  if (gzipped && gzipped.size < blob.size) {
    return { blob: gzipped, mimeType: toGzipMime(originalMime) };
  }
  const wav = await wavTranscodeBlob(blob);
  if (wav && wav.size < blob.size) {
    return { blob: wav, mimeType: 'audio/wav' };
  }
  return { blob, mimeType: originalMime };
}

async function decompressForPlayback(blob: Blob, mimeType: string): Promise<Blob> {
  if (mimeType.startsWith(GZIP_PREFIX) || blob.type === 'application/gzip') {
    const inflated = await gunzipBlob(blob);
    if (inflated) return inflated;
  }
  if (blob.type) return blob;
  return new Blob([blob], { type: mimeType || 'audio/mpeg' });
}

/** Move `hot` tracks untouched for 14+ days into the compressed `archived` tier. */
export async function archiveStaleOfflineTracks(): Promise<number> {
  await initOfflineStore();
  const records = await getFavoriteRecords();
  const now = Date.now();
  let archivedCount = 0;

  for (const record of records) {
    if (record.offlineStatus !== 'hot') continue;
    if (now - record.lastPlayedAt <= ARCHIVE_AFTER_MS) continue;
    const stored = await getBlobRecord(record.id);
    if (!stored || stored.tier !== 'hot') continue;
    try {
      const compressed = await compressForArchive(stored.blob);
      await putBlobRecord({
        id: stored.id,
        blob: compressed.blob,
        tier: 'archived',
        mimeType: compressed.mimeType,
        updatedAt: Date.now(),
      });
      await putMeta({
        ...record,
        offlineStatus: 'archived',
        sizeBytes: compressed.blob.size,
      });
      archivedCount += 1;
    } catch {
      /* keep the hot copy on failure */
    }
  }
  return archivedCount;
}

/**
 * Instant offline playback URL. `hot` returns in ~0 ms, `archived` is inflated
 * in memory, promoted back to `hot` and returned as a fresh Object URL.
 */
export async function resolveOfflinePlaybackUrl(track: Track): Promise<string | null> {
  try {
    await initOfflineStore();
    const record = await getMeta(track.id);
    if (!record || (record.offlineStatus !== 'hot' && record.offlineStatus !== 'archived')) {
      return null;
    }
    const stored = await getBlobRecord(track.id);
    if (!stored) return null;

    if (record.offlineStatus === 'hot') {
      await putMeta({ ...record, lastPlayedAt: Date.now() });
      return URL.createObjectURL(stored.blob);
    }

    const blob = await decompressForPlayback(stored.blob, stored.mimeType);
    const url = URL.createObjectURL(blob);
    const now = Date.now();
    await putMeta({
      ...record,
      track,
      lastPlayedAt: now,
      offlineStatus: 'hot',
      sizeBytes: blob.size,
    });
    await putBlobRecord({
      id: stored.id,
      blob,
      tier: 'hot',
      mimeType: blob.type || 'audio/mpeg',
      updatedAt: now,
    });
    return url;
  } catch {
    return null;
  }
}

/** Forget the offline copy of a track (used when it is unliked). */
export async function removeOfflineCopy(trackId: string): Promise<void> {
  await deleteMeta(trackId);
  await deleteBlobRecord(trackId);
}
