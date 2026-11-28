/**
 * Dependency-free parser for pasted track lists.
 *
 * Supported shapes:
 *   `Artist - Title`, `Artist — Title`, `1. Artist - Title`, `1) Artist - Title`
 *   Multi-line copies from Yandex Music / Spotify / VK where title, artist and
 *   the timing (`3:24`, `03:24`, `1:02:03`) sit on adjacent lines:
 *
 *     Название трека
 *     Исполнитель
 *     3:24
 *
 * Tabs are treated as line breaks (table row copies). Obvious player UI labels
 * and empty lines are skipped, timings become `duration` (seconds), and
 * duplicate artist/title pairs are removed.
 */

export interface ParsedTrackLine {
  title: string;
  artist: string;
  /** Duration in seconds, when a timing was present. */
  duration?: number;
}

const UNKNOWN_ARTIST = 'Неизвестный исполнитель';
const MAX_FIELD_LENGTH = 180;
const MAX_PENDING_LINES = 3;

const NOISE_LINES = new Set([
  'слушать',
  'скачать',
  'нравится',
  'не нравится',
  'поделиться',
  'добавить',
  'добавить в плейлист',
  'добавить в мою музыку',
  'ещё',
  'еще',
  'показать все',
  'показать ещё',
  'показать еще',
  'используйте код с осторожностью',
  'используйте код осторожно',
  'купить',
  'купить альбом',
  'плейлист',
  'треки',
  'альбом',
  'исполнитель',
  'исполнители',
  'название',
  'длительность',
  'explicit',
  'e',
  'more',
  'play',
  'like',
  'share',
  'download',
  'add',
]);

const TIMING_RE = /^(?:(\d{1,2}):)?(\d{1,2}):([0-5]\d)$/;
const TRAILING_TIMING_RE = /\s+((?:\d{1,2}:)?\d{1,2}:[0-5]\d)\s*$/;
const SEPARATOR_RE = /^(.{1,180}?)\s+[-\u2013\u2014]\s+(.{1,180})$/;
const NUMBERING_RE = /^(?:\d{1,3}[.)\]]\s+|[-*•·▪●]\s+)/;
/** Zero-width / bidi marks that survive `trim()` and break exact matching. */
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g;
/** Cover alt text copied from Yandex Music: `Трек <Название>`. */
const ARTWORK_ALT_RE = /^трек\s+(.+)$/i;

function parseTiming(raw: string): number | null {
  const match = raw.trim().match(TIMING_RE);
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return total > 0 ? total : null;
}

function normalizeLine(raw: string): string {
  return raw
    .replace(INVISIBLE_RE, '')
    .replace(/\u00a0/g, ' ')
    .replace(/^\ufeff/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(NUMBERING_RE, '')
    .trim();
}

function isNoise(line: string): boolean {
  const key = line.toLowerCase().replace(/[.!…]+$/g, '').trim();
  if (!key) return true;
  if (NOISE_LINES.has(key)) return true;
  if (/^https?:\/\//i.test(key)) return true;
  if (/^[\d\s.,:;|/\\–—-]+$/.test(key)) return true;
  return false;
}

export function parseTrackLines(rawText: string, maxItems = 250): ParsedTrackLine[] {
  const limit = Math.max(1, Math.floor(Number(maxItems) || 250));
  const found: ParsedTrackLine[] = [];
  const seen = new Set<string>();

  const emit = (titleRaw: string, artistRaw: string, duration?: number) => {
    if (found.length >= limit) return;
    const title = normalizeLine(titleRaw).slice(0, MAX_FIELD_LENGTH);
    if (!title || isNoise(title)) return;
    const artist = normalizeLine(artistRaw).slice(0, MAX_FIELD_LENGTH) || UNKNOWN_ARTIST;
    const key = `${artist}::${title}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const info: ParsedTrackLine = { title, artist };
    if (duration !== undefined) info.duration = duration;
    found.push(info);
  };

  const rawLines = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '\n')
    .split('\n');

  // 1) Collapse blank / invisible-only runs so title, artist and timing stay
  //    adjacent regardless of the gaps in the copied markup.
  const normalized = rawLines
    .map(normalizeLine)
    .filter((line) => parseTiming(line) !== null || !isNoise(line));

  // 2) Drop cover alt text (`Трек <Название>`) when the next line repeats it —
  //    `Трек last summer` is followed by `last summer sped up`.
  const lines: string[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const line = normalized[i];
    const alt = line.match(ARTWORK_ALT_RE);
    if (alt) {
      const captured = alt[1].trim().toLowerCase();
      const next = (normalized[i + 1] || '').toLowerCase();
      if (next && (next === captured || next.startsWith(captured))) continue;
    }
    lines.push(line);
  }

  // Lines since the last emitted track. Yandex/Spotify show title first, then
  // artists (and sometimes an album) right before the timing.
  let pending: string[] = [];

  const flushPair = (duration?: number) => {
    if (!pending.length) return;
    if (pending.length === 1) {
      emit(pending[0], UNKNOWN_ARTIST, duration);
    } else {
      emit(pending[0], pending[1], duration);
    }
    pending = [];
  };

  for (const line of lines) {
    if (found.length >= limit) break;

    const timing = parseTiming(line);
    if (timing !== null) {
      flushPair(timing);
      continue;
    }

    // Explicit `Artist - Title` (possibly with a trailing duration).
    const withoutTiming = line.replace(TRAILING_TIMING_RE, '');
    const inlineDuration = withoutTiming === line ? undefined : parseTiming(
      line.slice(withoutTiming.length).trim()
    );
    const separator = withoutTiming.match(SEPARATOR_RE);
    if (separator) {
      emit(separator[2], separator[1], inlineDuration ?? undefined);
      pending = [];
      continue;
    }

    pending.push(line);
    // A run of title/artist pairs without timings: emit the oldest pair.
    while (pending.length > MAX_PENDING_LINES + 1) {
      emit(pending[0], pending[1]);
      pending = pending.slice(2);
    }
  }

  // Trailing pair without a timing (e.g. a list cut off at the end).
  if (pending.length >= 2) flushPair();

  return found.slice(0, limit);
}
