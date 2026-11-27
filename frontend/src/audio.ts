// Web Audio equalizer + spectrum analyser.
//
// A single AudioContext is shared by the 10-band EQ, the Bass Boost shelf and
// the "My Wave" visualizer. The <audio> element is connected through
// createMediaElementSource exactly once (the browser forbids a second call).

import type { Track } from './types';

export const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_BAND_LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];

export interface EqPreset {
  id: string;
  label: string;
  bands: number[];
}

export const EQ_PRESETS: EqPreset[] = [
  { id: 'flat', label: 'Flat', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: 'bass', label: 'Bass Boost', bands: [7, 6, 5, 4, 2, 0, -1, -2, -2, -3] },
  { id: 'rock', label: 'Rock', bands: [5, 4, 3, 1, -1, -1, 1, 3, 4, 5] },
  { id: 'pop', label: 'Pop', bands: [-1, 0, 2, 4, 4, 2, 0, -1, -1, -1] },
  { id: 'electronic', label: 'Electronic', bands: [5, 4, 2, 0, -1, 1, 2, 4, 5, 5] },
  { id: 'vocal', label: 'Vocal', bands: [-2, -2, -1, 1, 4, 5, 5, 3, 1, 0] },
  { id: 'club', label: 'Club', bands: [4, 4, 3, 2, 0, 0, 1, 2, 3, 3] },
];

export interface EqSettings {
  enabled: boolean;
  preset: string;
  preamp: number;
  bassBoost: number;
  bands: number[];
}

export const DEFAULT_EQ: EqSettings = {
  enabled: true,
  preset: 'Flat',
  preamp: 0,
  bassBoost: 0,
  bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

const EQ_STORAGE_KEY = 'openmusic_eq_v1';
const MIN_GAIN = -12;
const MAX_GAIN = 12;

export function clampGain(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MAX_GAIN, Math.max(MIN_GAIN, value));
}

export function loadEqSettings(): EqSettings {
  try {
    const raw = localStorage.getItem(EQ_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EQ, bands: [...DEFAULT_EQ.bands] };
    const parsed = JSON.parse(raw) as Partial<EqSettings>;
    const bands = Array.isArray(parsed.bands) && parsed.bands.length === EQ_BANDS.length
      ? parsed.bands.map((value) => clampGain(Number(value)))
      : [...DEFAULT_EQ.bands];
    return {
      enabled: parsed.enabled !== false,
      preset: typeof parsed.preset === 'string' ? parsed.preset : 'Custom',
      preamp: Math.min(12, Math.max(-12, Number(parsed.preamp) || 0)),
      bassBoost: Math.min(12, Math.max(0, Number(parsed.bassBoost) || 0)),
      bands,
    };
  } catch {
    return { ...DEFAULT_EQ, bands: [...DEFAULT_EQ.bands] };
  }
}

export function saveEqSettings(settings: EqSettings): void {
  try {
    localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* ignore quota errors */
  }
}

/* ------------------------------------------------------------------ *
 * Per-track equalizer ("Настройки трека")
 * ------------------------------------------------------------------ */

const TRACK_EQ_STORAGE_KEY = 'openmusic_track_eq_v1';

function normalizeEqSettings(parsed: Partial<EqSettings>): EqSettings {
  const bands = Array.isArray(parsed.bands) && parsed.bands.length === EQ_BANDS.length
    ? parsed.bands.map((value) => clampGain(Number(value)))
    : [...DEFAULT_EQ.bands];
  return {
    enabled: parsed.enabled !== false,
    preset: typeof parsed.preset === 'string' ? parsed.preset : 'Custom',
    preamp: Math.min(12, Math.max(-12, Number(parsed.preamp) || 0)),
    bassBoost: Math.min(12, Math.max(0, Number(parsed.bassBoost) || 0)),
    bands,
  };
}

function readTrackEqMap(): Record<string, EqSettings> {
  try {
    const raw = localStorage.getItem(TRACK_EQ_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeTrackEqMap(map: Record<string, EqSettings>): void {
  try {
    localStorage.setItem(TRACK_EQ_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota errors */
  }
}

/** Personal equalizer for one track, or null when the track uses the global EQ. */
export function loadTrackEq(trackId: string): EqSettings | null {
  if (!trackId) return null;
  const map = readTrackEqMap();
  const stored = map[trackId];
  return stored ? normalizeEqSettings(stored) : null;
}

export function saveTrackEq(trackId: string, settings: EqSettings): void {
  if (!trackId) return;
  const map = readTrackEqMap();
  map[trackId] = normalizeEqSettings(settings);
  writeTrackEqMap(map);
}

export function clearTrackEq(trackId: string): void {
  if (!trackId) return;
  const map = readTrackEqMap();
  if (!(trackId in map)) return;
  delete map[trackId];
  writeTrackEqMap(map);
}

/**
 * Stable alias for catalog tracks: metadata cards and resolved S3 records get
 * different internal ids, but share the same provider/externalId pair.
 */
export function trackEqAlias(track: Pick<Track, 'provider' | 'externalId'>): string {
  const raw = String(track.externalId || '').replace(/^(itunes|deezer|dz):/i, '');
  if (!raw) return '';
  return `${String(track.provider || 'catalog').toLowerCase()}:${raw}`;
}

export function loadTrackEqFor(track: Track): EqSettings | null {
  const direct = loadTrackEq(track.id);
  if (direct) return direct;
  const alias = trackEqAlias(track);
  return alias ? loadTrackEq(alias) : null;
}

export function saveTrackEqFor(track: Track, settings: EqSettings): void {
  saveTrackEq(track.id, settings);
  const alias = trackEqAlias(track);
  if (alias) saveTrackEq(alias, settings);
}

export function clearTrackEqFor(track: Track): void {
  clearTrackEq(track.id);
  const alias = trackEqAlias(track);
  if (alias) clearTrackEq(alias);
}

class AudioEngine {
  private ctx: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private preamp: GainNode | null = null;
  private filters: BiquadFilterNode[] = [];
  private bass: BiquadFilterNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private element: HTMLAudioElement | null = null;
  private settings: EqSettings = DEFAULT_EQ;

  get available(): boolean {
    return !!this.ctx && !!this.source;
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  getContext(): AudioContext | null {
    return this.ctx;
  }

  /**
   * Builds the audio graph once for the given <audio> element.
   * Returns false when Web Audio is unavailable (old WebView, blocked context).
   */
  connect(element: HTMLAudioElement): boolean {
    if (this.element === element && this.source) {
      void this.resume();
      return true;
    }
    try {
      const Ctor: typeof AudioContext =
        (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!Ctor) return false;
      const ctx = new Ctor();
      const source = ctx.createMediaElementSource(element);
      const preamp = ctx.createGain();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -2;
      compressor.knee.value = 12;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.25;

      const filters = EQ_BANDS.map((frequency, index) => {
        const filter = ctx.createBiquadFilter();
        filter.type = index === 0 ? 'lowshelf' : index === EQ_BANDS.length - 1 ? 'highshelf' : 'peaking';
        filter.frequency.value = frequency;
        filter.Q.value = index === 0 || index === EQ_BANDS.length - 1 ? 0.7 : 1.1;
        filter.gain.value = 0;
        return filter;
      });

      const bass = ctx.createBiquadFilter();
      bass.type = 'lowshelf';
      bass.frequency.value = 95;
      bass.gain.value = 0;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.82;
      analyser.minDecibels = -92;
      analyser.maxDecibels = -8;

      // source -> preamp -> 10 bands -> bass boost -> limiter -> analyser -> out
      source.connect(preamp);
      let node: AudioNode = preamp;
      for (const filter of filters) {
        node.connect(filter);
        node = filter;
      }
      node.connect(bass);
      bass.connect(compressor);
      compressor.connect(analyser);
      analyser.connect(ctx.destination);

      this.ctx = ctx;
      this.source = source;
      this.preamp = preamp;
      this.filters = filters;
      this.bass = bass;
      this.compressor = compressor;
      this.analyser = analyser;
      this.element = element;
      this.apply(this.settings);
      void this.resume();
      return true;
    } catch (err) {
      console.warn('[AudioEngine] Web Audio unavailable:', err);
      return false;
    }
  }

  async resume(): Promise<void> {
    try {
      if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume();
    } catch {
      /* autoplay policy — retried on the next user gesture */
    }
  }

  apply(settings: EqSettings): void {
    this.settings = {
      ...settings,
      bands: settings.bands.map(clampGain),
    };
    if (!this.ctx) return;
    const enabled = this.settings.enabled;
    const now = this.ctx.currentTime;
    const preampGain = enabled ? Math.pow(10, this.settings.preamp / 20) : 1;
    if (this.preamp) this.preamp.gain.setTargetAtTime(preampGain, now, 0.02);
    this.filters.forEach((filter, index) => {
      const gain = enabled ? clampGain(this.settings.bands[index] ?? 0) : 0;
      filter.gain.setTargetAtTime(gain, now, 0.03);
    });
    if (this.bass) {
      const bassGain = enabled ? Math.min(12, Math.max(0, this.settings.bassBoost)) : 0;
      this.bass.gain.setTargetAtTime(bassGain, now, 0.05);
    }
  }

  /** Bypass the EQ without touching the media element (used by the toggle). */
  setEnabled(enabled: boolean): void {
    this.apply({ ...this.settings, enabled });
  }

  getSettings(): EqSettings {
    return { ...this.settings, bands: [...this.settings.bands] };
  }
}

export const audioEngine = new AudioEngine();
