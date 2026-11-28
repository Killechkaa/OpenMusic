// ---------------------------------------------------------------------------
// Shared appearance controls: surface styles + one-click color palettes.
// Used by SettingsModal (the "Оформление" block) and ThemeStudio.
// ---------------------------------------------------------------------------

export const STYLE_KEY = 'om.ui.surfaceStyle';
export const PALETTE_KEY = 'om.ui.palette';

export type SurfaceStyleId = 'liquid' | 'cyber' | 'warm' | 'oled';

export interface SurfaceStyleOption {
  id: SurfaceStyleId;
  name: string;
  tag: string;
}

export interface ColorPalette {
  id: string;
  name: string;
  accent: string;
  accent2: string;
  bg: string;
}

export const SURFACE_STYLES: SurfaceStyleOption[] = [
  { id: 'liquid', name: 'Liquid Glass', tag: 'Стекло и блики' },
  { id: 'cyber', name: 'Cyber Neon', tag: 'Неон и свечение' },
  { id: 'warm', name: 'Warm Vinyl', tag: 'Тёплый ламповый' },
  { id: 'oled', name: 'OLED Minimal', tag: 'Чёрный · 1px' },
];

export const PALETTES: ColorPalette[] = [
  { id: 'amber', name: 'Amber Gold', accent: '#f5b53d', accent2: '#ff8a3d', bg: '#0b0805' },
  { id: 'cyan', name: 'Electric Cyan', accent: '#38e8ff', accent2: '#4f8cff', bg: '#04080f' },
  { id: 'ultraviolet', name: 'Ultraviolet', accent: '#b06bff', accent2: '#ff5fa2', bg: '#0a0616' },
  { id: 'emerald', name: 'Emerald Pulse', accent: '#3ef08a', accent2: '#b7ff4a', bg: '#04100a' },
  { id: 'crimson', name: 'Crimson Sunset', accent: '#ff4d5e', accent2: '#ff9f45', bg: '#100507' },
  { id: 'sakura', name: 'Sakura Rose', accent: '#ffa6c9', accent2: '#c79bff', bg: '#0f070c' },
];

export const DEFAULT_SURFACE_STYLE: SurfaceStyleId = 'liquid';
export const DEFAULT_PALETTE_ID = 'emerald';

export const safeGet = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const safeSet = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage may be unavailable / full */
  }
};

/** Broadcast an appearance change to canvas renderers / other listeners. */
function emitAppearance(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('om:appearance'));
}

export function applySurfaceStyle(id: SurfaceStyleId): void {
  const root = document.documentElement;
  if (id === 'liquid') {
    root.removeAttribute('data-style');
  } else {
    root.dataset.style = id;
  }
  safeSet(STYLE_KEY, id);
  emitAppearance();
}

export function applyPalette(palette: ColorPalette): void {
  const root = document.documentElement;
  const { r, g, b } = parseHexTone(palette.accent);
  root.style.setProperty('--accent', palette.accent);
  root.style.setProperty('--accent-soft', `rgba(${r}, ${g}, ${b}, 0.16)`);
  root.style.setProperty('--accent-glow', `rgba(${r}, ${g}, ${b}, 0.5)`);
  root.style.setProperty('--accent-border', `rgba(${r}, ${g}, ${b}, 0.44)`);
  root.style.setProperty('--accent-2', palette.accent2);
  root.style.setProperty('--violet', palette.accent2);
  root.dataset.palette = palette.id;
  safeSet(PALETTE_KEY, palette.id);
  emitAppearance();
}

function parseHexTone(value: string): { r: number; g: number; b: number } {
  const hex = /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#34d399';
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}

/** Persisted surface style, validated against the known set. */
export function getStoredSurfaceStyle(): SurfaceStyleId {
  const stored = safeGet(STYLE_KEY);
  return SURFACE_STYLES.some((item) => item.id === stored)
    ? (stored as SurfaceStyleId)
    : DEFAULT_SURFACE_STYLE;
}

/** Persisted palette id, validated against the known set. */
export function getStoredPaletteId(): string {
  return PALETTES.some((item) => item.id === safeGet(PALETTE_KEY))
    ? String(safeGet(PALETTE_KEY))
    : DEFAULT_PALETTE_ID;
}

// Restore the persisted style/palette as soon as this module is loaded, so the
// look survives a reload even before Settings opens.
if (typeof window !== 'undefined') {
  applySurfaceStyle(getStoredSurfaceStyle());
  const storedPalette = PALETTES.find((item) => item.id === safeGet(PALETTE_KEY));
  if (storedPalette) applyPalette(storedPalette);
}
