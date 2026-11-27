import React, { useRef } from 'react';
import { RotateCcw, SlidersHorizontal, X, Zap } from 'lucide-react';
import {
  DEFAULT_EQ, EQ_BAND_LABELS, EQ_BANDS, EQ_PRESETS, EqSettings, clampGain,
} from '../audio';
import { Toggle } from '../Toggle';

interface EqualizerModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: EqSettings;
  onChange: (settings: EqSettings) => void;
}

function bandFill(value: number): string {
  const pct = ((value - (-12)) / 24) * 100;
  return `linear-gradient(90deg, var(--accent) 0%, var(--accent-2) ${pct}%, rgba(255,255,255,0.13) ${pct}%, rgba(255,255,255,0.13) 100%)`;
}

const Knob: React.FC<{
  value: number;
  min: number;
  max: number;
  step?: number;
  label: string;
  unit?: string;
  onChange: (value: number) => void;
}> = ({ value, min, max, step = 0.5, label, unit = 'dB', onChange }) => {
  const dragRef = useRef<{ y: number; value: number } | null>(null);
  const ratio = Math.min(1, Math.max(0, (value - min) / (max - min)));
  const startAngle = -135;
  const sweep = 270;
  const radius = 25;
  const circumference = 2 * Math.PI * radius;
  const arcLength = (sweep / 360) * circumference;
  const activeLength = arcLength * ratio;

  const setFromDelta = (deltaY: number) => {
    if (!dragRef.current) return;
    const raw = dragRef.current.value + (dragRef.current.y - deltaY) * ((max - min) / 140);
    const stepped = Math.round(raw / step) * step;
    onChange(Math.min(max, Math.max(min, Number(stepped.toFixed(2)))));
  };

  return (
    <div className="eq-knob-wrap">
      <div
        className="eq-knob"
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        onPointerDown={(e) => {
          dragRef.current = { y: e.clientY, value };
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (dragRef.current) setFromDelta(e.clientY);
        }}
        onPointerUp={(e) => {
          dragRef.current = null;
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        }}
        onPointerCancel={() => { dragRef.current = null; }}
        onDoubleClick={() => onChange(min)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
            e.preventDefault();
            onChange(Math.min(max, value + step));
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
            e.preventDefault();
            onChange(Math.max(min, value - step));
          }
        }}
      >
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="32" cy="32" r={radius} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="5"
            strokeDasharray={`${arcLength} ${circumference}`} strokeLinecap="round"
            transform="rotate(135 32 32)" />
          <circle cx="32" cy="32" r={radius} fill="none" stroke="url(#eq-knob-grad)" strokeWidth="5"
            strokeDasharray={`${activeLength} ${circumference}`} strokeLinecap="round"
            transform="rotate(135 32 32)" />
          <defs>
            <linearGradient id="eq-knob-grad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="var(--accent)" />
              <stop offset="100%" stopColor="var(--accent-2)" />
            </linearGradient>
          </defs>
          <circle cx="32" cy="32" r="17" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.16)" />
          <line
            x1="32"
            y1="32"
            x2={32 + Math.cos(((startAngle + sweep * ratio) * Math.PI) / 180) * 13}
            y2={32 + Math.sin(((startAngle + sweep * ratio) * Math.PI) / 180) * 13}
            stroke="var(--accent)"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </svg>
      </div>
      <div className="eq-knob-label">{label}</div>
      <div className="eq-knob-value">+{value.toFixed(1)} {unit}</div>
    </div>
  );
};

export const EqualizerModal: React.FC<EqualizerModalProps> = ({ isOpen, onClose, settings, onChange }) => {
  if (!isOpen) return null;

  const updateBand = (index: number, value: number) => {
    const bands = [...settings.bands];
    bands[index] = clampGain(value);
    onChange({ ...settings, bands, preset: 'Custom' });
  };

  return (
    <div className="modal-overlay eq-overlay" onClick={onClose}>
      <div className="modal-card eq-card" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={onClose} className="modal-close" aria-label="Закрыть">
          <X size={17} />
        </button>

        <div className="modal-head">
          <div className="modal-badge">
            <SlidersHorizontal size={20} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 className="modal-title">Эквалайзер</h2>
            <p className="modal-sub">10 полос · Bass Boost · Preamp · Web Audio API</p>
          </div>
          <Toggle
            checked={settings.enabled}
            onChange={(enabled) => onChange({ ...settings, enabled })}
            label="Эквалайзер включён"
          />
        </div>

        <div className={`eq-body ${settings.enabled ? '' : 'is-disabled'}`}>
          <div className="eq-presets">
            {EQ_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`eq-preset ${settings.preset === preset.label ? 'active' : ''}`}
                onClick={() => onChange({ ...settings, bands: [...preset.bands], preset: preset.label })}
              >
                {preset.label}
              </button>
            ))}
            <button
              type="button"
              className="eq-preset eq-preset-reset"
              onClick={() => onChange({ ...DEFAULT_EQ, bands: [...DEFAULT_EQ.bands] })}
            >
              <RotateCcw size={13} /> Сброс
            </button>
          </div>

          <div className="eq-bands">
            {EQ_BANDS.map((freq, index) => {
              const value = settings.bands[index] ?? 0;
              return (
                <div className="eq-band" key={freq}>
                  <span className="eq-band-value">{value > 0 ? '+' : ''}{value.toFixed(1)}</span>
                  <div className="eq-band-track">
                    <input
                      type="range"
                      min={-12}
                      max={12}
                      step={0.5}
                      value={value}
                      onChange={(e) => updateBand(index, Number(e.target.value))}
                      className="eq-band-slider"
                      style={{ background: bandFill(value) }}
                      aria-label={`${EQ_BAND_LABELS[index]} герц`}
                    />
                  </div>
                  <span className="eq-band-label">{EQ_BAND_LABELS[index]}</span>
                </div>
              );
            })}
          </div>

          <div className="eq-bottom">
            <div className="eq-slider-card">
              <div className="eq-slider-head">
                <span><Zap size={14} /> Preamp</span>
                <b>{settings.preamp > 0 ? '+' : ''}{settings.preamp.toFixed(1)} dB</b>
              </div>
              <input
                type="range"
                min={-12}
                max={12}
                step={0.5}
                value={settings.preamp}
                onChange={(e) => onChange({ ...settings, preamp: Number(e.target.value) })}
                className="glass-range"
                style={{ background: bandFill(settings.preamp) }}
              />
              <p className="eq-hint">Компенсация усиления после эквалайзера.</p>
            </div>

            <Knob
              value={settings.bassBoost}
              min={0}
              max={12}
              step={0.5}
              label="Bass Boost"
              onChange={(bassBoost) => onChange({ ...settings, bassBoost })}
            />

            <div className="eq-slider-card">
              <div className="eq-slider-head">
                <span><SlidersHorizontal size={14} /> Пресет</span>
                <b>{settings.preset}</b>
              </div>
              <p className="eq-hint">
                Настройки сохраняются в localStorage и применяются к любому потоку.
                Если звук идёт с чужого сервера, используется CORS-режим (crossOrigin = "anonymous").
              </p>
              <button
                type="button"
                className="btn btn-glass"
                onClick={() => onChange({ ...settings, bands: [...DEFAULT_EQ.bands], preamp: 0, bassBoost: 0, preset: 'Flat' })}
              >
                <RotateCcw size={14} /> Вернуть Flat
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
