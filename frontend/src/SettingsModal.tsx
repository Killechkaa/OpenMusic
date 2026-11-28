import React, { useState, useEffect, useRef } from 'react';
import {
  X, Settings, Cloud, Layout, Mail, ShieldCheck, Zap, Loader2, CheckCircle2,
  ChevronDown, Server, Wifi, SlidersHorizontal, Radio, Download, AlertCircle,
} from 'lucide-react';
import { AppSettings } from './types';
import { Toggle } from './Toggle';
import { ThemeStudio } from './components/ThemeStudio';
import { apiFetch, normalizeBackendUrl, probeBackend } from './api';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSave: (settings: Partial<AppSettings>) => void;
  /** Applied synchronously on click — no network request, no reload. */
  onApplyDesign: (design: Partial<AppSettings>) => void;
  onOpenEqualizer: () => void;
  eqEnabled: boolean;
}

type Notice = { type: 'success' | 'error'; text: string } | null;

const TRANSITION_MODES: { value: AppSettings['transitionMode']; label: string }[] = [
  { value: 'off', label: 'Без перехода' },
  { value: 'crossfade', label: 'Плавный кроссфейд' },
  { value: 'dj', label: 'DJ-сведение по темпу и гармонии' },
];

interface DownloaderReport {
  ok: boolean;
  version?: string | null;
  error?: string;
  channel?: {
    mode: 'direct' | 'auto-proxy' | 'manual-proxy';
    proxy: string | null;
    source: string;
    detectedPorts?: number[];
  };
  probes?: { ok: boolean; label: string; ms: number; detail?: string }[];
}

function describeChannel(channel?: DownloaderReport['channel']): string {
  if (!channel) return '';
  if (channel.mode === 'manual-proxy') {
    return `через указанный прокси ${channel.proxy}${channel.source === 'env' ? ' (переменная YTDLP_PROXY)' : ''}`;
  }
  if (channel.mode === 'auto-proxy') {
    const ports = channel.detectedPorts?.length ? ` · найдены порты ${channel.detectedPorts.join(', ')}` : '';
    return `через авто-прокси ${channel.proxy}${ports}`;
  }
  return 'напрямую, без прокси';
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  settings,
  onSave,
  onApplyDesign,
  onOpenEqualizer,
  eqEnabled,
}) => {
  const [form, setForm] = useState<AppSettings>({ ...settings });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [backendTesting, setBackendTesting] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [backendTest, setBackendTest] = useState<Notice>(null);
  const [s3Test, setS3Test] = useState<Notice>(null);
  const [ytdlpTest, setYtdlpTest] = useState<DownloaderReport | null>(null);
  const [ytdlpTesting, setYtdlpTesting] = useState(false);
  const [smtpOpen, setSmtpOpen] = useState(false);
  const wasOpenRef = useRef(false);

  // Reset only when the modal opens. Instant theme/compact updates change the
  // settings prop while it is open — unsaved S3 fields must survive that.
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setForm({ ...settings });
      setNotice(null);
      setS3Test(null);
      setBackendTest(null);
      setYtdlpTest(null);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, settings]);

  // Keep design fields in sync while the Theme Studio changes them live.
  useEffect(() => {
    setForm((prev) => ({
      ...prev,
      themeId: settings.themeId,
      customThemes: settings.customThemes,
      accentColor: settings.accentColor,
      compactMode: settings.compactMode,
    }));
  }, [settings.themeId, settings.customThemes, settings.accentColor, settings.compactMode]);

  const setCompactMode = (compactMode: boolean) => {
    setForm((prev) => ({ ...prev, compactMode }));
    onApplyDesign({ compactMode });
  };

  const setSkipLocalS3 = (skipLocalS3: boolean) => {
    setForm((prev) => ({ ...prev, skipLocalS3 }));
  };

  const applyBackendUrl = () => {
    const normalized = normalizeBackendUrl(form.backendUrl);
    setForm((prev) => ({ ...prev, backendUrl: normalized }));
    onApplyDesign({ backendUrl: normalized });
    setBackendTest({
      type: 'success',
      text: normalized ? `Адрес применён: ${normalized}` : 'Используется адрес по умолчанию (тот же сервер)',
    });
  };

  const testBackend = async () => {
    if (backendTesting) return;
    setBackendTesting(true);
    setBackendTest(null);
    const result = await probeBackend(form.backendUrl);
    setBackendTest({ type: result.ok ? 'success' : 'error', text: result.message });
    setBackendTesting(false);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    setSaving(true);
    setNotice(null);

    let localOnly = false;
    try {
      const response = await apiFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          s3Endpoint: form.s3Endpoint,
          s3Bucket: form.s3Bucket,
          s3Region: form.s3Region,
          s3AccessKey: form.s3AccessKey,
          s3SecretKey: form.s3SecretKey,
          skipLocalS3: form.skipLocalS3,
          smtpHost: form.smtpHost,
          smtpPort: form.smtpPort,
          smtpUser: form.smtpUser,
          smtpPass: form.smtpPass,
          smtpFrom: form.smtpFrom,
          smtpSecure: form.smtpSecure,
          ytdlpProxy: form.ytdlpProxy || '',
          accentColor: settings.accentColor,
          compactMode: settings.compactMode,
        }),
      }, 8000);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      localOnly = true;
    }

    onSave({
      ...form,
      themeId: settings.themeId,
      customThemes: settings.customThemes,
      accentColor: settings.accentColor,
      compactMode: settings.compactMode,
    });
    setNotice({
      type: 'success',
      text: localOnly
        ? 'Настройки сохранены на устройстве (сервер недоступен)'
        : 'Настройки сохранены',
    });
    setSaving(false);
    setTimeout(() => onClose(), 900);
  };

  const testS3 = async () => {
    if (testing) return;
    setTesting(true);
    setS3Test(null);

    try {
      const response = await apiFetch('/api/settings/test-s3', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          s3Endpoint: form.s3Endpoint,
          s3Bucket: form.s3Bucket,
          s3Region: form.s3Region,
          s3AccessKey: form.s3AccessKey,
          s3SecretKey: form.s3SecretKey,
        }),
      }, 8000);
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'Connection failed');
      setS3Test({ type: 'success', text: `S3 доступен · ${data.elapsedMs ?? 0} мс` });
    } catch (err: any) {
      setS3Test({
        type: 'error',
        text: err?.name === 'AbortError' ? 'Проверка прервана по таймауту' : 'Не удалось подключиться к S3',
      });
    } finally {
      setTesting(false);
    }
  };

  const testYtdlp = async () => {
    if (ytdlpTesting) return;
    setYtdlpTesting(true);
    setYtdlpTest(null);

    try {
      // Persist the proxy first so the probe uses exactly what the UI shows.
      await apiFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ytdlpProxy: form.ytdlpProxy || '' }),
      }, 8000).catch(() => null);

      const response = await apiFetch('/api/settings/test-ytdlp', { method: 'POST' }, 60_000);
      const data: DownloaderReport = await response.json();
      setYtdlpTest(data);
    } catch (err: any) {
      setYtdlpTest({
        ok: false,
        error: err?.name === 'AbortError' ? 'Проверка прервана по таймауту' : 'Не удалось проверить загрузчик',
      });
    } finally {
      setYtdlpTesting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <form
        onSubmit={handleSave}
        className="modal-card wide settings-card flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" onClick={onClose} className="modal-close" aria-label="Закрыть">
          <X size={17} />
        </button>

        <div className="modal-head settings-head shrink-0">
          <div className="modal-badge">
            <Settings size={20} />
          </div>
          <div>
            <h2 className="modal-title">Настройки OpenMusic</h2>
            <p className="modal-sub">Темы, сервер, эквалайзер и хранилище — всё применяется без перезапуска.</p>
          </div>
        </div>

        <div className="settings-body flex-1 overflow-y-auto pr-2 space-y-4 pb-4">
          <ThemeStudio
            themeId={settings.themeId}
            customThemes={settings.customThemes}
            onApply={(design) => onApplyDesign(design)}
          />

          <section className="settings-section space-y-4">
            <div className="field settings-row">
              <label className="field-label" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Layout size={14} style={{ flexShrink: 0 }} />
                Компактный режим списка треков
              </label>
              <Toggle
                checked={form.compactMode}
                onChange={setCompactMode}
                label="Компактный режим списка треков"
              />
            </div>
          </section>

          <section className="settings-section space-y-4">
            <div className="settings-section-head">
              <h3 className="section-title" style={{ fontSize: 15 }}>
                <Server size={16} style={{ marginRight: 8, flexShrink: 0 }} />
                Сеть и адрес сервера
              </h3>
              <span className="modal-sub" style={{ fontSize: 11 }}>Android · Wi-Fi · облако</span>
            </div>

            <div className="field">
              <label className="field-label">Адрес сервера (Backend URL)</label>
              <div className="backend-row">
                <input
                  type="text"
                  inputMode="url"
                  value={form.backendUrl}
                  onChange={(e) => setForm({ ...form, backendUrl: e.target.value })}
                  onBlur={() => {
                    const normalized = normalizeBackendUrl(form.backendUrl);
                    if (normalized !== form.backendUrl) setForm((prev) => ({ ...prev, backendUrl: normalized }));
                  }}
                  className="glass-input"
                  placeholder="http://192.168.1.10:5000"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="button" className="btn btn-glass" onClick={applyBackendUrl}>
                  <Wifi size={15} /> Применить
                </button>
                <button type="button" className="btn btn-glass" onClick={testBackend} disabled={backendTesting}>
                  {backendTesting ? <Loader2 size={15} className="spin" /> : <Radio size={15} />}
                  Проверить
                </button>
              </div>
              <p className="settings-hint">
                Укажите IP компьютера в локальной Wi-Fi сети (например, <code>http://192.168.1.10:5000</code>)
                или адрес облачного сервера. Пустое поле — тот же сервер, что открыл приложение.
                Каталог, чарты и офлайн-кэш работают даже без домашнего ПК.
              </p>
              {backendTest && (
                <div className={`inline-notice ${backendTest.type}`} role="status">
                  {backendTest.type === 'success' && <CheckCircle2 size={14} />}
                  {backendTest.text}
                </div>
              )}
            </div>
          </section>

          <section className="settings-section space-y-4">
            <div className="settings-section-head">
              <h3 className="section-title" style={{ fontSize: 15 }}>
                <SlidersHorizontal size={16} style={{ marginRight: 8, flexShrink: 0 }} />
                Эквалайзер и звук
              </h3>
              <span className="modal-sub" style={{ fontSize: 11 }}>
                {eqEnabled ? 'Включён' : 'Выключен'} · 10 полос · Bass Boost
              </span>
            </div>
            <div className="s3-test-row">
              <button type="button" className="btn btn-glass" onClick={onOpenEqualizer}>
                <SlidersHorizontal size={15} /> Открыть эквалайзер
              </button>
              <span className="settings-hint" style={{ margin: 0 }}>
                Настройки сохраняются в localStorage и применяются к потокам через Web Audio API.
              </span>
            </div>
          </section>

          <section className="settings-section space-y-4">
            <div className="settings-section-head">
              <h3 className="section-title" style={{ fontSize: 15 }}>
                <Radio size={16} style={{ marginRight: 8, flexShrink: 0 }} />
                Переходы между треками
              </h3>
              <span className="modal-sub" style={{ fontSize: 11 }}>
                {form.transitionMode === 'off' ? 'Выключены' : `${form.transitionDuration} с`}
              </span>
            </div>

            <div className="field">
              <label className="field-label">Режим перехода</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {TRANSITION_MODES.map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    className={`btn ${form.transitionMode === mode.value ? 'btn-primary' : 'btn-glass'}`}
                    aria-pressed={form.transitionMode === mode.value}
                    onClick={() => setForm({ ...form, transitionMode: mode.value })}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="theme-slider-row" style={{ opacity: form.transitionMode === 'off' ? 0.45 : 1 }}>
              <span>Длительность перехода <b>{form.transitionDuration} с</b></span>
              <input
                type="range"
                min={2}
                max={10}
                step={1}
                value={form.transitionDuration}
                disabled={form.transitionMode === 'off'}
                onChange={(e) => setForm({ ...form, transitionDuration: Number(e.target.value) })}
                className="glass-range"
              />
            </label>
            <p className="settings-hint">
              Кроссфейд плавно смешивает громкость двух треков. DJ-режим дополнительно подгоняет
              темп и подбирает гармонически совместимую тональность.
            </p>
          </section>

          <section className="settings-section space-y-4">
            <div className="settings-section-head">
              <h3 className="section-title" style={{ fontSize: 15 }}>
                <Download size={16} style={{ marginRight: 8, flexShrink: 0 }} />
                Загрузчик и обход блокировок
              </h3>
              <span className="modal-sub" style={{ fontSize: 11 }}>
                SoundCloud → YouTube → превью
              </span>
            </div>

            <div className="field">
              <label className="field-label">Прокси для загрузчика (SOCKS5 / HTTP)</label>
              <input
                type="text"
                value={form.ytdlpProxy || ''}
                onChange={(e) => setForm({ ...form, ytdlpProxy: e.target.value })}
                className="glass-input"
                placeholder="socks5://127.0.0.1:10808"
                autoComplete="off"
                spellCheck={false}
              />
              <p className="settings-hint">
                Пусто — OpenMusic сам проверяет локальные порты <code>1080</code>, <code>10808</code>,{' '}
                <code>2080</code>, <code>7890</code>, <code>40000</code> (WARP, Xray, v2rayN, Clash) и качает
                через найденный прокси. Переменная окружения <code>YTDLP_PROXY</code> имеет приоритет.
              </p>
            </div>

            <div className="s3-test-row">
              <button type="button" onClick={testYtdlp} disabled={ytdlpTesting} className="btn btn-glass">
                {ytdlpTesting ? <Loader2 size={15} className="spin" /> : <Zap size={15} />}
                <span>{ytdlpTesting ? 'Проверка...' : 'Проверить загрузчик (yt-dlp)'}</span>
              </button>
              {ytdlpTest && (
                <span className={`inline-notice ${ytdlpTest.ok ? 'success' : 'error'}`}>
                  {ytdlpTest.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
                  {ytdlpTest.error
                    ? ytdlpTest.error
                    : `Загрузка идёт ${describeChannel(ytdlpTest.channel)}${
                        ytdlpTest.ok ? '' : ' · источники недоступны, укажите прокси'
                      }`}
                </span>
              )}
            </div>

            {ytdlpTest && !ytdlpTest.error && (
              <div className="settings-hint" style={{ margin: 0, lineHeight: 1.7 }}>
                {ytdlpTest.version && <div>Версия yt-dlp: <code>{ytdlpTest.version}</code></div>}
                {(ytdlpTest.probes || []).map((probe) => (
                  <div key={probe.label}>
                    {probe.ok ? '✓' : '✕'} {probe.label} · {(probe.ms / 1000).toFixed(1)} с
                    {probe.detail ? ` · ${probe.detail}` : ''}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="settings-section space-y-4">
            <div className="settings-section-head">
              <h3 className="section-title" style={{ fontSize: 15 }}>
                <Cloud size={16} style={{ marginRight: 8, flexShrink: 0 }} />
                Внешнее S3-хранилище
              </h3>
              <span className="modal-sub" style={{ fontSize: 11 }}>
                Cloudflare R2 · Supabase · MinIO · Backblaze B2
              </span>
            </div>

            <div className="field">
              <label className="field-label">Endpoint (URL хранилища)</label>
              <input
                type="url"
                value={form.s3Endpoint}
                onChange={e => setForm({ ...form, s3Endpoint: e.target.value })}
                className="glass-input"
                placeholder="https://bucket.account.r2.cloudflarestorage.com"
              />
            </div>

            <div className="settings-grid">
              <div className="field">
                <label className="field-label">Bucket</label>
                <input
                  type="text"
                  value={form.s3Bucket}
                  onChange={e => setForm({ ...form, s3Bucket: e.target.value })}
                  className="glass-input"
                  placeholder="music-bucket"
                />
              </div>
              <div className="field">
                <label className="field-label">Регион</label>
                <input
                  type="text"
                  value={form.s3Region}
                  onChange={e => setForm({ ...form, s3Region: e.target.value })}
                  className="glass-input"
                  placeholder="auto"
                />
              </div>
            </div>

            <div className="settings-grid">
              <div className="field">
                <label className="field-label">Access Key ID</label>
                <input
                  type="text"
                  value={form.s3AccessKey}
                  onChange={e => setForm({ ...form, s3AccessKey: e.target.value })}
                  className="glass-input"
                  placeholder="••••••••"
                  autoComplete="off"
                />
              </div>
              <div className="field">
                <label className="field-label">Secret Access Key</label>
                <input
                  type="password"
                  value={form.s3SecretKey}
                  onChange={e => setForm({ ...form, s3SecretKey: e.target.value })}
                  className="glass-input"
                  placeholder="••••••••"
                  autoComplete="new-password"
                />
              </div>
            </div>

            <div className="field settings-row">
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ fontWeight: 600, color: '#fff', fontSize: 13 }}>Отключить локальный S3</span>
                <span style={{ fontSize: 11.5, color: 'var(--muted-2)', display: 'block', marginTop: 2 }}>
                  Локальный эмулятор не запускается; треки берутся из облака.
                </span>
              </span>
              <Toggle
                checked={form.skipLocalS3}
                onChange={setSkipLocalS3}
                label="Отключить локальный S3"
              />
            </div>

            <div className="s3-test-row">
              <button type="button" onClick={testS3} disabled={testing} className="btn btn-glass">
                {testing ? <Loader2 size={15} className="spin" /> : <Zap size={15} />}
                <span>{testing ? 'Проверка...' : 'Проверить S3'}</span>
              </button>
              {s3Test && (
                <span className={`inline-notice ${s3Test.type}`}>
                  {s3Test.type === 'success' && <CheckCircle2 size={14} />}
                  {s3Test.text}
                </span>
              )}
            </div>
          </section>

          <section className="settings-section smtp-section space-y-4">
            <button
              type="button"
              className="settings-collapse-head"
              onClick={() => setSmtpOpen((value) => !value)}
              aria-expanded={smtpOpen}
            >
              <span className="settings-section-head" style={{ flex: 1 }}>
                <h3 className="section-title" style={{ fontSize: 15 }}>
                  <Mail size={16} style={{ marginRight: 8, flexShrink: 0 }} />
                  Настройки почты (SMTP)
                </h3>
                <span className="modal-sub" style={{ fontSize: 11 }}>
                  Для кодов подтверждения регистрации. Пусто — тестовый аккаунт Ethereal.
                </span>
              </span>
              <ChevronDown size={17} className={smtpOpen ? 'chevron open' : 'chevron'} />
            </button>

            {smtpOpen && (
              <div className="smtp-fields">
                <div className="settings-grid">
                  <div className="field">
                    <label className="field-label">SMTP-сервер</label>
                    <input
                      type="text"
                      value={form.smtpHost || ''}
                      onChange={e => setForm({ ...form, smtpHost: e.target.value })}
                      className="glass-input"
                      placeholder="smtp.example.com"
                      autoComplete="off"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">Порт</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={form.smtpPort || '587'}
                      onChange={e => setForm({ ...form, smtpPort: e.target.value })}
                      className="glass-input"
                      placeholder="587"
                    />
                  </div>
                </div>

                <div className="settings-grid">
                  <div className="field">
                    <label className="field-label">Пользователь SMTP</label>
                    <input
                      type="text"
                      value={form.smtpUser || ''}
                      onChange={e => setForm({ ...form, smtpUser: e.target.value })}
                      className="glass-input"
                      placeholder="no-reply@example.com"
                      autoComplete="off"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">Пароль SMTP</label>
                    <input
                      type="password"
                      value={form.smtpPass || ''}
                      onChange={e => setForm({ ...form, smtpPass: e.target.value })}
                      className="glass-input"
                      placeholder="••••••••"
                      autoComplete="new-password"
                    />
                  </div>
                </div>

                <div className="field">
                  <label className="field-label">Отправитель (FROM)</label>
                  <input
                    type="text"
                    value={form.smtpFrom || ''}
                    onChange={e => setForm({ ...form, smtpFrom: e.target.value })}
                    className="glass-input"
                    placeholder="OpenMusic <no-reply@example.com>"
                  />
                </div>

                <div className="field settings-row">
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: 600, color: '#fff', fontSize: 13 }}>TLS-соединение (порт 465)</span>
                    <span style={{ fontSize: 11.5, color: 'var(--muted-2)', display: 'block', marginTop: 2 }}>
                      Включите для SMTP-серверов, требующих неявный SSL/TLS.
                    </span>
                  </span>
                  <Toggle
                    checked={!!form.smtpSecure}
                    onChange={(smtpSecure) => setForm({ ...form, smtpSecure })}
                    label="TLS-соединение"
                  />
                </div>
              </div>
            )}
          </section>
        </div>

        <div className="settings-footer shrink-0">
          <div className="modal-actions">
            <button type="button" onClick={onClose} className="btn btn-glass" disabled={saving}>
              Отмена
            </button>
            <button type="submit" disabled={saving} className="btn btn-primary">
              {saving ? 'Сохранение...' : 'Сохранить настройки'}
            </button>
          </div>
          {notice && (
            <div className={`inline-notice ${notice.type}`} role="status">
              {notice.type === 'success' && <CheckCircle2 size={14} />}
              {notice.text}
            </div>
          )}
          <div className="modal-link-row">
            <ShieldCheck size={14} style={{ marginRight: 6, flexShrink: 0 }} />
            Тема и адрес сервера применяются мгновенно. S3/SMTP — после перезапуска.
          </div>
        </div>
      </form>
    </div>
  );
};
