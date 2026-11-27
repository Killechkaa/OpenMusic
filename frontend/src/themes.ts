// OpenMusic theme system — built-in themes, custom themes, instant CSS variable
// application and JSON import/export. Everything is client-side, so switching a
// theme never triggers a reload or a network request.

export interface ThemeColors {
  bg: string;
  bg2: string;
  card: string;
  accent: string;
  accent2: string;
  text: string;
  muted: string;
}

export interface ThemeDefinition {
  id: string;
  name: string;
  tagline: string;
  /** Drives the extra CSS layer (blur strength, glows, card borders). */
  style: 'yandex' | 'glass' | 'neon' | 'mono' | 'custom';
  builtin: boolean;
  colors: ThemeColors;
  gradient: string;
  /** Optional background image / GIF (data URL or remote URL). */
  backgroundImage?: string | null;
  backgroundBlur?: number;
  backgroundDim?: number;
  /** Custom themes can opt into frosted glass surfaces. */
  glass?: boolean;
}

export interface CustomTheme {
  id: string;
  name: string;
  colors: ThemeColors;
  backgroundImage: string | null;
  backgroundBlur: number;
  backgroundDim: number;
  glass: boolean;
}

export const BUILTIN_THEMES: ThemeDefinition[] = [
  {
    id: 'yandex',
    name: 'Яндекс Волна',
    tagline: 'Deep Dark & Solar Amber',
    style: 'yandex',
    builtin: true,
    colors: {
      bg: '#0B0B0E',
      bg2: '#121216',
      card: '#17171C',
      accent: '#FFCC00',
      accent2: '#FF7A00',
      text: '#FFF8E8',
      muted: 'rgba(255, 248, 232, 0.62)',
    },
    gradient: 'linear-gradient(135deg, #FFCC00 0%, #FF7A00 100%)',
    backgroundBlur: 0,
    backgroundDim: 0,
  },
  {
    id: 'glass',
    name: 'Liquid Glass',
    tagline: 'Прозрачные панели и неоновые блики',
    style: 'glass',
    builtin: true,
    colors: {
      bg: '#070B18',
      bg2: '#0C1224',
      card: 'rgba(255, 255, 255, 0.08)',
      accent: '#7DD3FC',
      accent2: '#C084FC',
      text: '#F2F7FF',
      muted: 'rgba(242, 247, 255, 0.64)',
    },
    gradient: 'linear-gradient(135deg, #7DD3FC 0%, #C084FC 100%)',
    backgroundBlur: 0,
    backgroundDim: 0,
  },
  {
    id: 'neon',
    name: 'Midnight Neon',
    tagline: 'Кибер-фиолетовый / изумрудный',
    style: 'neon',
    builtin: true,
    colors: {
      bg: '#080311',
      bg2: '#0D041C',
      card: '#140829',
      accent: '#A855F7',
      accent2: '#34D399',
      text: '#F5EEFF',
      muted: 'rgba(245, 238, 255, 0.62)',
    },
    gradient: 'linear-gradient(135deg, #A855F7 0%, #34D399 100%)',
    backgroundBlur: 0,
    backgroundDim: 0,
  },
  {
    id: 'mono',
    name: 'Монохром (Цветные иконки)',
    tagline: 'Строгий графит, белый UI и яркие иконки',
    style: 'mono',
    builtin: true,
    colors: {
      bg: '#050505',
      bg2: '#111111',
      card: '#151515',
      accent: '#FFFFFF',
      accent2: '#9CA3AF',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.58)',
    },
    gradient: 'linear-gradient(135deg, #FFFFFF 0%, #9CA3AF 100%)',
    backgroundBlur: 0,
    backgroundDim: 0,
  },
];

export const DEFAULT_THEME = BUILTIN_THEMES[0];

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export function isHex(value: unknown): value is string {
  return typeof value === 'string' && HEX_RE.test(value.trim());
}

export function safeHex(value: unknown, fallback: string): string {
  return isHex(value) ? value.trim() : fallback;
}

export function hexToRgba(hex: string, alpha: number): string {
  const value = isHex(hex) ? hex : '#000000';
  const r = parseInt(value.slice(1, 3), 16);
  const g = parseInt(value.slice(3, 5), 16);
  const b = parseInt(value.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function hexLuminance(hex: string): number {
  const value = isHex(hex) ? hex : '#000000';
  const r = parseInt(value.slice(1, 3), 16) / 255;
  const g = parseInt(value.slice(3, 5), 16) / 255;
  const b = parseInt(value.slice(5, 7), 16) / 255;
  const channel = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function readableOn(hex: string): string {
  return hexLuminance(hex) > 0.56 ? '#0B0B0E' : '#FFFFFF';
}

export function customToTheme(theme: CustomTheme): ThemeDefinition {
  const colors: ThemeColors = {
    bg: safeHex(theme.colors?.bg, DEFAULT_THEME.colors.bg),
    bg2: safeHex(theme.colors?.bg2, DEFAULT_THEME.colors.bg2),
    card: safeHex(theme.colors?.card, DEFAULT_THEME.colors.card),
    accent: safeHex(theme.colors?.accent, DEFAULT_THEME.colors.accent),
    accent2: safeHex(theme.colors?.accent2, DEFAULT_THEME.colors.accent2),
    text: safeHex(theme.colors?.text, DEFAULT_THEME.colors.text),
    muted: 'rgba(255, 255, 255, 0.62)',
  };
  return {
    id: theme.id,
    name: theme.name || 'Своя тема',
    tagline: theme.glass ? 'Своя тема · Liquid Glass' : 'Своя тема',
    style: 'custom',
    builtin: false,
    colors,
    gradient: `linear-gradient(135deg, ${colors.accent} 0%, ${colors.accent2} 100%)`,
    backgroundImage: theme.backgroundImage || null,
    backgroundBlur: clamp(theme.backgroundBlur ?? 8, 0, 40),
    backgroundDim: clamp(theme.backgroundDim ?? 0.45, 0, 0.92),
    glass: !!theme.glass,
  };
}

export function resolveTheme(themeId: string, customThemes: CustomTheme[] | undefined): ThemeDefinition {
  const custom = customThemes || [];
  const customMatch = custom.find((item) => item.id === themeId);
  if (customMatch) return customToTheme(customMatch);
  return BUILTIN_THEMES.find((item) => item.id === themeId) || DEFAULT_THEME;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Applies a theme synchronously by updating CSS custom properties on <html>.
 * Everything in index.css reads these variables, so the change is instant.
 */
export function applyThemeToDocument(theme: ThemeDefinition, compactMode: boolean): void {
  const root = document.documentElement;
  const colors = theme.colors;
  const accent = safeHex(colors.accent, DEFAULT_THEME.colors.accent);
  const accent2 = safeHex(colors.accent2, DEFAULT_THEME.colors.accent2);
  const text = safeHex(colors.text, '#FFFFFF');
  const bg = safeHex(colors.bg, DEFAULT_THEME.colors.bg);
  const bg2 = safeHex(colors.bg2, DEFAULT_THEME.colors.bg2);
  const card = safeHex(colors.card, DEFAULT_THEME.colors.card);

  const set = (name: string, value: string) => root.style.setProperty(name, value);

  set('--accent', accent);
  set('--accent-2', accent2);
  set('--accent-soft', hexToRgba(accent, 0.16));
  set('--accent-glow', hexToRgba(accent, 0.5));
  set('--accent-border', hexToRgba(accent, 0.42));
  set('--accent-gradient', `linear-gradient(135deg, ${accent} 0%, ${accent2} 100%)`);
  set('--accent-gradient-soft', `linear-gradient(135deg, ${hexToRgba(accent, 0.22)} 0%, ${hexToRgba(accent2, 0.22)} 100%)`);
  set('--on-accent', readableOn(accent));

  set('--app-bg', bg);
  set('--app-bg-2', bg2);
  set('--card-bg', card);
  set('--card-solid', card);
  set('--text', text);
  set('--muted', colors.muted || 'rgba(255,255,255,0.62)');
  set('--muted-2', 'rgba(255, 255, 255, 0.4)');
  set('--line', 'rgba(255, 255, 255, 0.11)');
  set('--line-strong', 'rgba(255, 255, 255, 0.2)');

  if (theme.backgroundImage) {
    set('--theme-image', `url("${theme.backgroundImage.replace(/"/g, '%22')}")`);
  } else {
    set('--theme-image', 'none');
  }
  set('--theme-blur', `${clamp(theme.backgroundBlur ?? 0, 0, 40)}px`);
  set('--theme-dim', String(clamp(theme.backgroundDim ?? 0.45, 0, 0.92)));

  root.dataset.theme = theme.style;
  root.dataset.themeId = theme.id;
  root.classList.toggle('compact-mode', compactMode);
  root.classList.toggle('theme-glass', theme.style === 'glass' || (theme.style === 'custom' && !!theme.glass));
  root.classList.toggle('has-theme-image', !!theme.backgroundImage);

  // Keep the Android status bar / browser chrome in sync with the theme.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', bg);
}

export interface ThemeFile {
  format: 'openmusic-theme';
  version: 1;
  exportedAt: string;
  theme: CustomTheme;
}

export function serializeTheme(theme: CustomTheme): string {
  const payload: ThemeFile = {
    format: 'openmusic-theme',
    version: 1,
    exportedAt: new Date().toISOString(),
    theme,
  };
  return JSON.stringify(payload, null, 2);
}

export function parseThemeFile(raw: string): CustomTheme {
  const data = JSON.parse(raw) as Partial<ThemeFile> & Partial<CustomTheme>;
  const source: Partial<CustomTheme> = data.theme || data;
  if (!source || typeof source !== 'object') throw new Error('Файл темы пуст');
  if (!source.colors || typeof source.colors !== 'object') {
    throw new Error('В файле нет цветов темы');
  }
  const colors = source.colors as Partial<ThemeColors>;
  const theme: CustomTheme = {
    id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: String(source.name || 'Импортированная тема').slice(0, 48),
    colors: {
      bg: safeHex(colors.bg, DEFAULT_THEME.colors.bg),
      bg2: safeHex(colors.bg2, DEFAULT_THEME.colors.bg2),
      card: safeHex(colors.card, '#17171C'),
      accent: safeHex(colors.accent, DEFAULT_THEME.colors.accent),
      accent2: safeHex(colors.accent2, DEFAULT_THEME.colors.accent2),
      text: safeHex(colors.text, DEFAULT_THEME.colors.text),
      muted: typeof colors.muted === 'string' ? colors.muted : 'rgba(255,255,255,0.62)',
    },
    backgroundImage: typeof source.backgroundImage === 'string' && source.backgroundImage.length < 4_500_000
      ? source.backgroundImage
      : null,
    backgroundBlur: clamp(Number(source.backgroundBlur) || 0, 0, 40),
    backgroundDim: clamp(Number(source.backgroundDim) || 0.45, 0, 0.92),
    glass: !!source.glass,
  };
  return theme;
}

export function createEmptyCustomTheme(accent = '#FFCC00', accent2 = '#FF7A00'): CustomTheme {
  return {
    id: `custom-${Date.now().toString(36)}`,
    name: '',
    colors: {
      bg: '#0B0B0E',
      bg2: '#121216',
      card: '#17171C',
      accent,
      accent2,
      text: '#FFF8E8',
      muted: 'rgba(255,255,255,0.62)',
    },
    backgroundImage: null,
    backgroundBlur: 8,
    backgroundDim: 0.45,
    glass: false,
  };
}
