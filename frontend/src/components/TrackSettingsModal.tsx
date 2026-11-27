import React, { useEffect, useMemo, useState } from 'react';
import {
  Copy, ExternalLink, Music2, RotateCcw, Search, Settings2, SlidersHorizontal, Waves, X,
} from 'lucide-react';
import type { Track } from '../types';
import {
  DEFAULT_EQ, EQ_BAND_LABELS, EQ_BANDS, EQ_PRESETS, EqSettings, clampGain, loadTrackEqFor,
} from '../audio';

interface TrackSettingsModalProps {
  isOpen: boolean;
  track: Track | null;
  globalEq: EqSettings;
  onClose: () => void;
  /** null resets the track back to the global equalizer. */
  onApply: (track: Track, settings: EqSettings | null) => void;
}

interface TrackLink {
  id: string;
  label: string;
  hint: string;
  url: string;
  icon: React.ReactNode;
  tone: string;
}

function searchQuery(track: Track): string {
  return `${track.artist} ${track.title}`.replace(/\s+/g, ' ').trim();
}

function buildLinks(track: Track): TrackLink[] {
  const q = encodeURIComponent(searchQuery(track));
  const openMusic = `${window.location.origin}/?track=${encodeURIComponent(track.id)}`;
  return [
    {
      id: 'yandex',
      label: 'Яндекс Музыка',
      hint: 'поиск по каталогу',
      url: `https://music.yandex.ru/search?text=${q}`,
      icon: <Music2 size={16} />,
      tone: '#FFCC00',
    },
    {
      id: 'spotify',
      label: 'Spotify',
      hint: 'поиск трека',
      url: `https://open.spotify.com/search/${q}`,
      icon: <Waves size={16} />,
      tone: '#1DB954',
    },
    {
      id: 'soundcloud',
      label: 'SoundCloud',
      hint: 'поиск трека',
      url: `https://soundcloud.com/search?q=${q}`,
      icon: <Music2 size={16} />,
      tone: '#FF7700',
    },
    {
      id: 'youtube',
      label: 'YouTube',
      hint: 'найти клип или аудио',
      url: `https://www.youtube.com/results?search_query=${q}`,
      icon: <Search size={16} />,
      tone: '#FF0033',
    },
    {
      id: 'openmusic',
      label: 'OpenMusic',
      hint: 'ссылка на этот трек',
      url: openMusic,
      icon: <Settings2 size={16} />,
      tone: '#8B5CF6',
    },
  ];
}

function eqSeed(track: Track, globalEq: EqSettings): EqSettings {
  return loadTrackEqFor(track) || {
    ...globalEq,
    bands: [...globalEq.bands],
    preset: 'Custom',
  };
}

export const TrackSettingsModal: React.FC<TrackSettingsModalProps> = ({
  isOpen, track, globalEq, onClose, onApply,
}) => {
  const [eq, setEq] = useState<EqSettings>(() => ({ ...DEFAULT_EQ, bands: [...DEFAULT_EQ.bands] }));
  const [copied, setCopied] = useState<string | null>(null);
  const [usingPersonal, setUsingPersonal] = useState(false);

  useEffect(() => {
    if (!track) return;
    const personal = loadTrackEqFor(track);
    setUsingPersonal(!!personal);
    setEq(personal || eqSeed(track, globalEq));
    setCopied(null);
  }, [track?.id, isOpen]);

  const links = useMemo(() => (track ? buildLinks(track) : []), [track?.id, track?.artist, track?.title]);

  if (!isOpen || !track) return null;

  const updateEq = (next: EqSettings) => {
    setEq(next);
    setUsingPersonal(true);
    onApply(track, next);
  };

  const updateBand = (index: number, value: number) => {
    const bands = [...eq.bands];
    bands[index] = clampGain(value);
    updateEq({ ...eq, bands, preset: 'Custom' });
  };

  const copy = async (link: TrackLink) => {
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(link.id);
      window.setTimeout(() => setCopied((current) => current === link.id ? null : current), 1600);
    } catch {
      setCopied(null);
    }
  };

  return (
    <div className="modal-overlay track-settings-overlay" onClick={onClose}>
      <div className="modal-card track-settings-card" onClick={(event) => event.stopPropagation()}>
        <header className="track-settings-head">
          <div className="track-settings-title">
            <span className="track-settings-icon"><Settings2 size={18} /></span>
            <div>
              <span className="eyebrow">Настройки трека</span>
              <h3>{track.title}</h3>
              <p>{track.artist}</p>
            </div>
          </div>
          <button type="button" className="ts-close" onClick={onClose} aria-label="Закрыть">
            <X size={18} />
          </button>
        </header>

        <div className="track-settings-body">
          <section className="ts-section">
            <div className="ts-section-head">
              <h4>Быстрые ссылки</h4>
              <span>поиск и копирование URL</span>
            </div>
            <div className="ts-links">
              {links.map((link) => (
                <div className="ts-link" key={link.id} style={{ '--ts-tone': link.tone } as React.CSSProperties}>
                  <span className="ts-link-icon">{link.icon}</span>
                  <span className="ts-link-copy">
                    <strong>{link.label}</strong>
                    <small>{link.hint}</small>
                  </span>
                  <a
                    className="ts-link-open"
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    title="Открыть"
                  >
                    <ExternalLink size={15} />
                  </a>
                  <button
                    type="button"
                    className={`ts-link-copy-btn ${copied === link.id ? 'is-copied' : ''}`}
                    onClick={() => void copy(link)}
                    title="Скопировать ссылку"
                  >
                    <Copy size={14} />
                    <span>{copied === link.id ? 'Скопировано' : 'Копировать'}</span>
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="ts-section">
            <div className="ts-section-head">
              <h4><SlidersHorizontal size={15} /> Эквалайзер трека</h4>
              <span>{usingPersonal ? 'персональный · сохраняется' : 'глобальный EQ'}</span>
            </div>

            <div className="ts-presets">
              {EQ_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={eq.preset === preset.label ? 'active' : ''}
                  onClick={() => updateEq({
                    ...eq,
                    enabled: true,
                    preset: preset.label,
                    bands: preset.bands.map(clampGain),
                  })}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="ts-eq-bands">
              {EQ_BANDS.map((frequency, index) => (
                <label className="ts-eq-band" key={frequency}>
                  <span className="ts-eq-value">{(eq.bands[index] ?? 0) > 0 ? '+' : ''}{(eq.bands[index] ?? 0).toFixed(0)}</span>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={0.5}
                    value={eq.bands[index] ?? 0}
                    onChange={(event) => updateBand(index, Number(event.target.value))}
                    aria-label={`${EQ_BAND_LABELS[index]} Гц`}
                  />
                  <span className="ts-eq-label">{EQ_BAND_LABELS[index]}</span>
                </label>
              ))}
            </div>

            <div className="ts-eq-actions">
              <span>Применяется автоматически при включении этой песни.</span>
              <button
                type="button"
                className="ts-reset"
                onClick={() => {
                  setUsingPersonal(false);
                  setEq({ ...globalEq, bands: [...globalEq.bands] });
                  onApply(track, null);
                }}
              >
                <RotateCcw size={14} /> Сбросить к общему
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
