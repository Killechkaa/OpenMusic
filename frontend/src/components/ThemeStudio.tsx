import React, { useRef, useState } from 'react';
import {
  Check, Download, Image as ImageIcon, Palette, Plus, Share2, Sparkles, Trash2, Upload, X,
} from 'lucide-react';
import {
  BUILTIN_THEMES,
  CustomTheme,
  ThemeColors,
  createEmptyCustomTheme,
  parseThemeFile,
  serializeTheme,
} from '../themes';
import { Toggle } from '../Toggle';
import {
  PALETTES,
  SURFACE_STYLES,
  applyPalette,
  applySurfaceStyle,
  getStoredPaletteId,
  getStoredSurfaceStyle,
} from '../appearance';
import type { ColorPalette, SurfaceStyleId } from '../appearance';

interface ThemeStudioProps {
  themeId: string;
  customThemes: CustomTheme[];
  onApply: (design: { themeId?: string; customThemes?: CustomTheme[] }) => void;
}

const COLOR_FIELDS: Array<{ key: keyof ThemeColors; label: string }> = [
  { key: 'bg', label: 'Фон' },
  { key: 'bg2', label: 'Фон 2' },
  { key: 'card', label: 'Карточки' },
  { key: 'accent', label: 'Акцент' },
  { key: 'accent2', label: 'Градиент' },
  { key: 'text', label: 'Текст' },
];

const MAX_IMAGE_BYTES = 2_000_000;

/* surface styles & palettes live in ../appearance (shared with SettingsModal) */

function downloadJson(theme: CustomTheme): void {
  const blob = new Blob([serializeTheme(theme)], { type: 'application/json' });
  const safeName = (theme.name || 'openmusic-theme').replace(/[^\wа-яА-ЯёЁ\- ]+/g, '').trim() || 'theme';
  const file = new File([blob], `${safeName}.json`, { type: 'application/json' });

  const nav = navigator as Navigator & { canShare?: (data?: any) => boolean; share?: (data: any) => Promise<void> };
  if (nav.canShare?.({ files: [file] }) && nav.share) {
    void nav.share({ files: [file], title: `Тема OpenMusic — ${theme.name}` }).catch(() => {
      /* fall back to download */
    });
    return;
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function ThemePreview({ theme }: { theme: CustomTheme }) {
  return (
    <div
      className="theme-preview"
      style={{
        background: theme.backgroundImage
          ? `linear-gradient(${hexAlpha(theme.colors.bg, 0.55)}, ${hexAlpha(theme.colors.bg2, 0.8)}), url("${theme.backgroundImage}") center/cover`
          : `radial-gradient(120% 120% at 10% 0%, ${hexAlpha(theme.colors.accent, 0.28)}, transparent 60%), ${theme.colors.bg}`,
      }}
    >
      <span className="theme-preview-card" style={{ background: theme.glass ? hexAlpha(theme.colors.card, 0.55) : theme.colors.card }} />
      <span className="theme-preview-line" style={{ background: theme.colors.text }} />
      <span className="theme-preview-line short" style={{ background: hexAlpha(theme.colors.text, 0.45) }} />
      <span className="theme-preview-pill" style={{ background: `linear-gradient(135deg, ${theme.colors.accent}, ${theme.colors.accent2})` }} />
    </div>
  );
}

function hexAlpha(hex: string, alpha: number): string {
  const value = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#000000';
  const r = parseInt(value.slice(1, 3), 16);
  const g = parseInt(value.slice(3, 5), 16);
  const b = parseInt(value.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const ThemeStudio: React.FC<ThemeStudioProps> = ({ themeId, customThemes, onApply }) => {
  const [editor, setEditor] = useState<CustomTheme | null>(null);
  const [surfaceStyle, setSurfaceStyle] = useState<SurfaceStyleId>(getStoredSurfaceStyle);
  const [paletteId, setPaletteId] = useState<string>(getStoredPaletteId);
  const [notice, setNotice] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const importRef = useRef<HTMLInputElement | null>(null);
  const imageRef = useRef<HTMLInputElement | null>(null);

  const flash = (type: 'ok' | 'error', text: string) => {
    setNotice({ type, text });
    window.setTimeout(() => setNotice(null), 4000);
  };

  const selectTheme = (id: string) => {
    onApply({ themeId: id });
  };

  const pickStyle = (id: SurfaceStyleId) => {
    setSurfaceStyle(id);
    applySurfaceStyle(id);
  };

  const pickPalette = (palette: ColorPalette) => {
    setPaletteId(palette.id);
    applyPalette(palette);
  };

  const openNew = () => {
    setEditor(createEmptyCustomTheme());
    setNotice(null);
  };

  const openEdit = (theme: CustomTheme) => {
    setEditor({ ...theme, colors: { ...theme.colors } });
    setNotice(null);
  };

  const saveEditor = () => {
    if (!editor) return;
    const theme: CustomTheme = {
      ...editor,
      name: editor.name.trim() || `Моя тема ${customThemes.length + 1}`,
    };
    const exists = customThemes.some((item) => item.id === theme.id);
    const next = exists
      ? customThemes.map((item) => (item.id === theme.id ? theme : item))
      : [...customThemes, theme];
    onApply({ customThemes: next, themeId: theme.id });
    setEditor(null);
    flash('ok', `Тема «${theme.name}» применена и сохранена`);
  };

  const removeTheme = (theme: CustomTheme) => {
    const next = customThemes.filter((item) => item.id !== theme.id);
    onApply({
      customThemes: next,
      themeId: themeId === theme.id ? 'yandex' : themeId,
    });
    if (editor?.id === theme.id) setEditor(null);
    flash('ok', `Тема «${theme.name}» удалена`);
  };

  const handleImage = (file: File | null) => {
    if (!file || !editor) return;
    if (!/^image\//.test(file.type)) {
      flash('error', 'Выберите изображение или GIF');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      flash('error', 'Файл больше 2 МБ — выберите картинку поменьше');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setEditor((prev) => prev ? { ...prev, backgroundImage: String(reader.result) } : prev);
    };
    reader.onerror = () => flash('error', 'Не удалось прочитать файл');
    reader.readAsDataURL(file);
  };

  const handleImport = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const theme = parseThemeFile(String(reader.result || ''));
        const next = [...customThemes, theme];
        onApply({ customThemes: next, themeId: theme.id });
        setEditor(theme);
        flash('ok', `Тема «${theme.name}» импортирована`);
      } catch (err: any) {
        flash('error', err?.message || 'Некорректный файл темы');
      }
    };
    reader.onerror = () => flash('error', 'Не удалось прочитать файл');
    reader.readAsText(file);
  };

  const updateColor = (key: keyof ThemeColors, value: string) => {
    setEditor((prev) => prev ? { ...prev, colors: { ...prev.colors, [key]: value } } : prev);
  };

  return (
    <section className="theme-studio">
      <div className="settings-section-head">
        <h3 className="section-title" style={{ fontSize: 15 }}>
          <Palette size={16} style={{ marginRight: 8, flexShrink: 0 }} />
          Оформление
        </h3>
        <span className="modal-sub" style={{ fontSize: 11 }}>Применяется мгновенно</span>
      </div>

      <div className="theme-grid">
        {BUILTIN_THEMES.map((theme) => {
          const active = themeId === theme.id;
          return (
            <button
              key={theme.id}
              type="button"
              onClick={() => selectTheme(theme.id)}
              className={`theme-tile ${active ? 'selected' : ''}`}
              style={{
                background: `radial-gradient(130% 130% at 12% 0%, ${hexAlpha(theme.colors.accent, 0.22)}, transparent 58%), ${theme.colors.bg}`,
              }}
            >
              <span className="theme-tile-orb" style={{ background: theme.gradient }} />
              <span className="theme-tile-name">{theme.name}</span>
              <span className="theme-tile-tag">{theme.tagline}</span>
              {active && <span className="theme-tile-check"><Check size={12} /></span>}
            </button>
          );
        })}
      </div>

      {customThemes.length > 0 && (
        <div className="custom-theme-list">
          {customThemes.map((theme) => (
            <div key={theme.id} className={`custom-theme-row ${themeId === theme.id ? 'selected' : ''}`}>
              <button type="button" className="custom-theme-main" onClick={() => selectTheme(theme.id)}>
                <ThemePreview theme={theme} />
                <span className="custom-theme-meta">
                  <strong>{theme.name || 'Без названия'}</strong>
                  <span>{theme.backgroundImage ? 'С фоновым изображением' : 'Цветовая тема'}</span>
                </span>
                {themeId === theme.id && <Check size={15} className="custom-theme-check" />}
              </button>
              <div className="custom-theme-actions">
                <button type="button" className="icon-btn" title="Редактировать" onClick={() => openEdit(theme)}>
                  <Sparkles size={15} />
                </button>
                <button type="button" className="icon-btn" title="Экспорт .json" onClick={() => downloadJson(theme)}>
                  <Download size={15} />
                </button>
                <button type="button" className="icon-btn danger" title="Удалить" onClick={() => removeTheme(theme)}>
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="field">
        <span className="field-label">Стиль поверхности</span>
        <div className="style-grid">
          {SURFACE_STYLES.map((style) => (
            <button
              key={style.id}
              type="button"
              onClick={() => pickStyle(style.id)}
              className={`style-tile style-tile-${style.id} ${surfaceStyle === style.id ? 'selected' : ''}`}
            >
              <span className="style-tile-preview" />
              <span className="style-tile-name">{style.name}</span>
              <span className="style-tile-tag">{style.tag}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <span className="field-label">Цветовая палитра</span>
        <div className="palette-grid">
          {PALETTES.map((palette) => (
            <button
              key={palette.id}
              type="button"
              onClick={() => pickPalette(palette)}
              className={`palette-chip ${paletteId === palette.id ? 'selected' : ''}`}
            >
              <span
                className="palette-swatch"
                style={{ background: `linear-gradient(135deg, ${palette.accent}, ${palette.accent2})` }}
              />
              <span className="palette-chip-name">{palette.name}</span>
            </button>
          ))}
        </div>
      </div>

      {!editor && (
        <div className="theme-actions-row">
          <button type="button" className="btn btn-glass" onClick={openNew}>
            <Plus size={15} /> Создать / Загрузить свою тему
          </button>
          <button type="button" className="btn btn-glass" onClick={() => importRef.current?.click()}>
            <Upload size={15} /> Импорт .json
          </button>
        </div>
      )}

      <input
        ref={importRef}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(e) => {
          handleImport(e.target.files?.[0] || null);
          e.target.value = '';
        }}
      />

      {notice && (
        <div className={`inline-notice ${notice.type === 'ok' ? 'success' : 'error'}`} role="status">
          {notice.text}
        </div>
      )}

      {editor && (
        <div className="theme-editor">
          <div className="theme-editor-head">
            <div>
              <strong>{customThemes.some((item) => item.id === editor.id) ? 'Редактор темы' : 'Новая тема'}</strong>
              <p className="modal-sub" style={{ marginTop: 3 }}>Цвета, фон и стеклянные поверхности</p>
            </div>
            <button type="button" className="icon-btn" onClick={() => setEditor(null)} aria-label="Закрыть редактор">
              <X size={16} />
            </button>
          </div>

          <div className="field">
            <label className="field-label">Название темы</label>
            <input
              type="text"
              className="glass-input"
              value={editor.name}
              maxLength={48}
              onChange={(e) => setEditor({ ...editor, name: e.target.value })}
              placeholder="Например: Sunset Drive"
            />
          </div>

          <div className="theme-color-grid">
            {COLOR_FIELDS.map((field) => (
              <label key={field.key} className="theme-color-field">
                <span>{field.label}</span>
                <span className="theme-color-input">
                  <input
                    type="color"
                    value={/^#[0-9a-fA-F]{6}$/.test(editor.colors[field.key]) ? editor.colors[field.key] : '#000000'}
                    onChange={(e) => updateColor(field.key, e.target.value)}
                  />
                  <code>{editor.colors[field.key]}</code>
                </span>
              </label>
            ))}
          </div>

          <div className="field settings-row">
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ fontWeight: 600, color: '#fff', fontSize: 13 }}>Liquid Glass поверхности</span>
              <span style={{ fontSize: 11.5, color: 'var(--muted-2)', display: 'block', marginTop: 2 }}>
                Полупрозрачные карточки с размытием и световыми бликами.
              </span>
            </span>
            <Toggle
              checked={!!editor.glass}
              onChange={(glass) => setEditor({ ...editor, glass })}
              label="Liquid Glass поверхности"
            />
          </div>

          <div className="theme-bg-block">
            <div className="theme-bg-preview" style={editor.backgroundImage ? { backgroundImage: `url("${editor.backgroundImage}")` } : undefined}>
              {!editor.backgroundImage && (
                <span><ImageIcon size={20} /> Без фонового изображения</span>
              )}
            </div>
            <div className="theme-bg-controls">
              <button type="button" className="btn btn-glass" onClick={() => imageRef.current?.click()}>
                <ImageIcon size={15} /> Загрузить фон / GIF
              </button>
              {editor.backgroundImage && (
                <button
                  type="button"
                  className="btn btn-glass"
                  onClick={() => setEditor({ ...editor, backgroundImage: null })}
                >
                  <X size={15} /> Убрать
                </button>
              )}
              <input
                ref={imageRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  handleImage(e.target.files?.[0] || null);
                  e.target.value = '';
                }}
              />
            </div>
          </div>

          <label className="theme-slider-row">
            <span>Размытие фона <b>{Math.round(editor.backgroundBlur)} px</b></span>
            <input
              type="range"
              min={0}
              max={40}
              step={1}
              value={editor.backgroundBlur}
              onChange={(e) => setEditor({ ...editor, backgroundBlur: Number(e.target.value) })}
              className="glass-range"
            />
          </label>

          <label className="theme-slider-row">
            <span>Затемнение фона <b>{Math.round(editor.backgroundDim * 100)}%</b></span>
            <input
              type="range"
              min={0}
              max={0.92}
              step={0.02}
              value={editor.backgroundDim}
              onChange={(e) => setEditor({ ...editor, backgroundDim: Number(e.target.value) })}
              className="glass-range"
            />
          </label>

          <div className="theme-editor-preview">
            <ThemePreview theme={editor} />
          </div>

          <div className="theme-editor-actions">
            <button type="button" className="btn btn-primary" onClick={saveEditor}>
              <Check size={15} /> Применить и сохранить
            </button>
            <button type="button" className="btn btn-glass" onClick={() => downloadJson(editor)}>
              <Share2 size={15} /> Экспорт .json
            </button>
            <button
              type="button"
              className="btn btn-glass"
              onClick={() => {
                setEditor(null);
                importRef.current?.click();
              }}
            >
              <Upload size={15} /> Импорт
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
