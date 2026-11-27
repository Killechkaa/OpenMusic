import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban, ChevronDown, Heart, Mic2, Music, Pause, Play, Settings2, SlidersHorizontal,
  SkipBack, SkipForward, Sparkles, Volume2, VolumeX,
} from 'lucide-react';
import type { Track } from '../types';
import { fetchLyrics, LyricsResult } from '../lyrics';

export type FullPlayerTab = 'player' | 'lyrics';

interface FullPlayerProps {
  isOpen: boolean;
  track: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  isMuted: boolean;
  isLiked: boolean;
  analyser: AnalyserNode | null;
  accent: string;
  accent2: string;
  onClose: () => void;
  onPlayPause: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSeek: (time: number) => void;
  onToggleLike: () => void;
  onDislike: () => void;
  onToggleMute: () => void;
  onVolume: (value: number) => void;
  onOpenEqualizer: () => void;
  onOpenTrackSettings: () => void;
}

const paletteCache = new Map<string, [string, string]>();

function rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;
}

function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100;
  const light = l / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = light - c / 2;
  let r = 0; let g = 0; let b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

function extractPalette(url: string): Promise<[string, string]> {
  const cached = paletteCache.get(url);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => {
      try {
        const size = 32;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        const buckets = new Map<number, { weight: number; r: number; g: number; b: number; hue: number; sat: number; light: number }>();
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const a = data[i + 3];
          if (a < 180) continue;
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const light = (max + min) / 510;
          const delta = (max - min) / 255;
          if (light < 0.09 || light > 0.94 || delta < 0.06) continue;
          let hue = 0;
          if (max === r) hue = ((g - b) / (max - min)) % 6;
          else if (max === g) hue = (b - r) / (max - min) + 2;
          else hue = (r - g) / (max - min) + 4;
          hue = (hue * 60 + 360) % 360;
          const key = Math.floor(hue / 30);
          const weight = 0.25 + delta * 1.4 + (1 - Math.abs(light - 0.5)) * 0.4;
          const prev = buckets.get(key);
          if (prev) {
            prev.weight += weight;
            prev.r += r * weight;
            prev.g += g * weight;
            prev.b += b * weight;
            prev.hue = hue;
            prev.sat = Math.max(prev.sat, delta * 100);
            prev.light = light;
          } else {
            buckets.set(key, {
              weight, r: r * weight, g: g * weight, b: b * weight,
              hue, sat: delta * 100, light,
            });
          }
        }
        const sorted = [...buckets.values()]
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 3);
        if (!sorted.length) throw new Error('empty palette');
        const colors = sorted.map((bucket, index) => {
          const count = bucket.weight;
          const r = bucket.r / count;
          const g = bucket.g / count;
          const b = bucket.b / count;
          if (index === 0) {
            return hslToHex(bucket.hue, Math.min(85, Math.max(45, bucket.sat)), 48);
          }
          return hslToHex((bucket.hue + 42) % 360, 65, 42);
        });
        while (colors.length < 2) colors.push(colors[0]);
        const result: [string, string] = [colors[0], colors[1]];
        paletteCache.set(url, result);
        resolve(result);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('artwork load failed'));
    img.src = url;
  });
}

function useArtworkPalette(url: string | null | undefined, fallback: [string, string]): [string, string] {
  const [colors, setColors] = useState<[string, string]>(fallback);
  useEffect(() => {
    if (!url) {
      setColors(fallback);
      return;
    }
    let alive = true;
    void extractPalette(url)
      .then((result) => { if (alive) setColors(result); })
      .catch(() => { if (alive) setColors(fallback); });
    return () => { alive = false; };
  }, [url, fallback[0], fallback[1]]);
  return colors;
}

function formatTime(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return '0:00';
  const minutes = Math.floor(secs / 60);
  const seconds = Math.floor(secs % 60);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function useLyrics(track: Track | null, enabled: boolean) {
  const [state, setState] = useState<{ loading: boolean; data: LyricsResult | null }>({ loading: false, data: null });
  useEffect(() => {
    if (!track || !enabled) return;
    let alive = true;
    setState({ loading: true, data: null });
    void fetchLyrics(track)
      .then((data) => { if (alive) setState({ loading: false, data }); })
      .catch(() => { if (alive) setState({ loading: false, data: { lines: [], plain: '', instrumental: false, source: 'none' } }); });
    return () => { alive = false; };
  }, [track?.id, track?.artist, track?.title, enabled]);
  return state;
}

export const FullPlayer: React.FC<FullPlayerProps> = (props) => {
  const {
    isOpen, track, isPlaying, currentTime, duration, volume, isMuted, isLiked,
    analyser, accent, accent2, onClose, onPlayPause, onNext, onPrev, onSeek,
    onToggleLike, onDislike, onToggleMute, onVolume, onOpenEqualizer, onOpenTrackSettings,
  } = props;

  const [tab, setTab] = useState<FullPlayerTab>('player');
  const colors = useArtworkPalette(track?.artwork, [accent, accent2]);
  const [c1, c2] = colors;
  const lyrics = useLyrics(track, isOpen);
  const lyricsRef = useRef<HTMLDivElement | null>(null);
  const activeLineRef = useRef<HTMLParagraphElement | null>(null);
  const touchRef = useRef<{ x: number; y: number; time: number } | null>(null);

  const activeIndex = useMemo(() => {
    if (!lyrics.data?.lines.length) return -1;
    let index = -1;
    for (let i = 0; i < lyrics.data.lines.length; i += 1) {
      if (lyrics.data.lines[i].time <= currentTime + 0.15) index = i;
      else break;
    }
    return index;
  }, [lyrics.data, currentTime]);

  useEffect(() => {
    if (tab !== 'lyrics' || activeIndex < 0) return;
    const container = lyricsRef.current;
    const line = activeLineRef.current;
    if (!container || !line) return;
    const target = line.offsetTop - container.clientHeight / 2 + line.clientHeight / 2;
    container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  }, [activeIndex, tab]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key === ' ' && (event.target as HTMLElement)?.tagName !== 'INPUT') {
        event.preventDefault();
        onPlayPause();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose, onPlayPause]);

  if (!isOpen) return null;

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const seekFill = `linear-gradient(90deg, var(--accent) 0%, var(--accent-2) ${progressPct}%, rgba(255,255,255,0.16) ${progressPct}%, rgba(255,255,255,0.16) 100%)`;

  const hasSynced = !!lyrics.data?.lines.length;
  const plainParagraphs = lyrics.data?.plain
    ? lyrics.data.plain.split(/\n{2,}/).map((chunk) => chunk.trim()).filter(Boolean)
    : [];

  return (
    <div
      className={`full-player ${isOpen ? 'is-open' : ''}`}
      style={{
        ['--fp-c1' as any]: c1,
        ['--fp-c2' as any]: c2,
        ['--fp-art' as any]: track?.artwork ? `url("${track.artwork}")` : 'none',
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Полноэкранный плеер"
    >
      <div className="fp-ambient" aria-hidden="true" />
      <div className="fp-ambient-veil" aria-hidden="true" />

      <header className="fp-header">
        <button type="button" className="fp-icon-btn" onClick={onClose} aria-label="Свернуть плеер">
          <ChevronDown size={22} />
        </button>
        <div className="fp-head-copy">
          <span>Сейчас играет</span>
          <strong>{track?.title || 'Трек не выбран'}</strong>
        </div>
        <button type="button" className="fp-icon-btn" onClick={onOpenEqualizer} aria-label="Эквалайзер">
          <SlidersHorizontal size={20} />
        </button>
      </header>

      <div className="fp-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'player'}
          className={tab === 'player' ? 'active' : ''}
          onClick={() => setTab('player')}
        >
          <Sparkles size={15} /> Обложка
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'lyrics'}
          className={tab === 'lyrics' ? 'active' : ''}
          onClick={() => setTab('lyrics')}
        >
          <Mic2 size={15} /> Текст песни
        </button>
      </div>

      <div
        className={`fp-stage fp-tab-${tab}`}
        onTouchStart={(e) => {
          const touch = e.touches[0];
          touchRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
        }}
        onTouchEnd={(e) => {
          const start = touchRef.current;
          if (!start) return;
          const touch = e.changedTouches[0];
          const dx = touch.clientX - start.x;
          const dy = touch.clientY - start.y;
          touchRef.current = null;
          if (dy > 90 && Math.abs(dx) < 80) onClose();
          else if (dx < -60 && Math.abs(dy) < 70) setTab('lyrics');
          else if (dx > 60 && Math.abs(dy) < 70) setTab('player');
        }}
      >
        {tab === 'player' ? (
          <div className="fp-player-view">
            <div className={`fp-art ${isPlaying ? 'is-playing' : ''}`}>
              <div className="fp-art-halo" aria-hidden="true" />
              {track?.artwork ? (
                <img src={track.artwork} alt="" draggable={false} />
              ) : (
                <div className="fp-art-fallback"><Music size={54} /></div>
              )}
            </div>

            <div className="fp-track-meta">
              <h2>{track?.title || 'Выберите трек'}</h2>
              <p>{track?.artist || 'OpenMusic'}</p>
              {track?.genre && <span className="fp-genre">{track.genre}</span>}
            </div>

            <div className="fp-seek-row">
              <span>{formatTime(currentTime)}</span>
              <input
                type="range"
                min={0}
                max={duration || 100}
                step={0.1}
                value={Math.min(currentTime, duration || 100)}
                onChange={(e) => onSeek(Number(e.target.value))}
                className="glass-range fp-seek"
                style={{ background: seekFill }}
                aria-label="Перемотка"
              />
              <span>{formatTime(duration)}</span>
            </div>

            <div className="fp-controls">
              <button
                type="button"
                className={`fp-side-btn ${isLiked ? 'is-liked' : ''}`}
                onClick={onToggleLike}
                title={isLiked ? 'Убрать лайк' : 'Мне нравится'}
                aria-pressed={isLiked}
              >
                <Heart size={22} fill={isLiked ? 'currentColor' : 'none'} />
              </button>
              <button type="button" className="fp-skip" onClick={onPrev} title="Предыдущий">
                <SkipBack size={24} fill="currentColor" />
              </button>
              <button type="button" className="fp-play" onClick={onPlayPause} title={isPlaying ? 'Пауза' : 'Играть'}>
                {isPlaying ? <Pause size={30} fill="currentColor" /> : <Play size={30} fill="currentColor" style={{ marginLeft: 3 }} />}
              </button>
              <button type="button" className="fp-skip" onClick={onNext} title="Следующий">
                <SkipForward size={24} fill="currentColor" />
              </button>
              <button
                type="button"
                className="fp-side-btn fp-dislike"
                onClick={onDislike}
                title="Дизлайк — пропустить и скорректировать волну"
              >
                <Ban size={22} />
              </button>
            </div>

            <div className="fp-bottom-row">
              <button type="button" className="fp-mini-btn" onClick={onToggleMute} aria-label="Звук">
                {isMuted || volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={isMuted ? 0 : volume}
                onChange={(e) => onVolume(Number(e.target.value))}
                className="glass-range fp-volume"
                style={{ background: `linear-gradient(90deg, var(--accent) 0%, var(--accent-2) ${(isMuted ? 0 : volume) * 100}%, rgba(255,255,255,0.16) ${(isMuted ? 0 : volume) * 100}%, rgba(255,255,255,0.16) 100%)` }}
                aria-label="Громкость"
              />
              <button type="button" className="fp-mini-btn" onClick={() => setTab('lyrics')} title="Караоке">
                <Mic2 size={18} />
              </button>
              <button type="button" className="fp-mini-btn" onClick={onOpenTrackSettings} title="Настройки трека">
                <Settings2 size={18} />
              </button>
              <button type="button" className="fp-mini-btn" onClick={onOpenEqualizer} title="Эквалайзер">
                <SlidersHorizontal size={18} />
              </button>
            </div>
          </div>
        ) : (
          <div className="fp-lyrics-view">
            <div className="fp-lyrics-head">
              <div>
                <span className="eyebrow">Караоке</span>
                <h3>{track?.title || 'Текст песни'}</h3>
                <p>{track?.artist}</p>
              </div>
              {lyrics.data?.source === 'lrclib' && <span className="fp-lyrics-badge">lrclib.net</span>}
            </div>

            {lyrics.loading ? (
              <div className="lyrics-skeleton" aria-label="Загружаем текст">
                {[92, 76, 88, 62, 80, 94, 70, 84].map((width, index) => (
                  <span key={index} style={{ width: `${width}%`, animationDelay: `${index * 0.08}s` }} />
                ))}
              </div>
            ) : hasSynced ? (
              <div className="lyrics-scroll" ref={lyricsRef}>
                {lyrics.data!.lines.map((line, index) => {
                  const active = index === activeIndex;
                  return (
                    <p
                      key={`${line.time}-${index}`}
                      ref={active ? activeLineRef : undefined}
                      className={`lyric-line ${active ? 'active' : ''} ${index < activeIndex ? 'passed' : ''}`}
                      onClick={() => onSeek(line.time)}
                    >
                      {line.text}
                    </p>
                  );
                })}
                <div className="lyrics-tail" />
              </div>
            ) : plainParagraphs.length ? (
              <div className="lyrics-scroll plain" ref={lyricsRef}>
                {plainParagraphs.map((chunk, index) => (
                  <p key={index} className="lyric-plain">{chunk}</p>
                ))}
              </div>
            ) : (
              <div className="lyrics-empty">
                <div className="lyrics-empty-icon"><Mic2 size={30} /></div>
                <h4>{lyrics.data?.instrumental ? 'Инструментальный трек' : 'Текст не найден'}</h4>
                <p>
                  {lyrics.data?.instrumental
                    ? 'У этого трека нет вокала — включите волну и наслаждайтесь ритмом.'
                    : 'Мы искали текст в открытой базе lrclib.net, но не нашли совпадений. Попробуйте другой трек.'}
                </p>
                <span className="lyrics-empty-note">lrclib.net · открытая база текстов</span>
              </div>
            )}
          </div>
        )}
      </div>

      {analyser && (
        <div className="fp-live-dot" aria-hidden="true">
          <span /> LIVE · {isPlaying ? 'анализ спектра' : 'пауза'}
        </div>
      )}
    </div>
  );
};
