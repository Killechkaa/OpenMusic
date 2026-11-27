import React, { useEffect, useState } from 'react';
import { Download, AlertCircle, CheckCircle2, Loader2, ShieldCheck, ListMusic, Heart, Link2 } from 'lucide-react';
import { apiUrl } from './api';

interface ImportedTrack {
  title: string;
  artist: string;
  duration?: number;
}

interface ImportProgress {
  status: 'running' | 'done' | 'error';
  stage: 'meta' | 'download';
  current: number;
  total: number;
  message: string;
  imported: number;
  failed: number;
  playlist?: { id: string; title: string } | null;
  error?: string;
}

interface ImportSummary {
  count: number;
  playlistTitle?: string;
  first?: ImportedTrack;
}

interface ImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  defaultAddToFavorites?: boolean;
  onTrackImported: (addToFavorites?: boolean) => void;
}

type ProgressStage = 'meta' | 'upload';
type ImportMode = 'link' | 'list';

const MAX_LIST_LINES = 250;
const LIST_PLACEHOLDER =
  'Кишлак - Сборник хуйни и картинки\nПтицу ЕМЪ - Птицу СЪЕМ\n...';

const SUPPORTED_SERVICES = [
  'Яндекс Музыка',
  'Spotify',
  'Apple Music',
  'SoundCloud',
  'YouTube',
  'Bandcamp',
  'VK',
  'Deezer',
];

export const ImportModal: React.FC<ImportModalProps> = ({
  isOpen,
  onClose,
  token,
  defaultAddToFavorites = false,
  onTrackImported,
}) => {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<ImportMode>('link');
  const [listText, setListText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [addToFavorites, setAddToFavorites] = useState(Boolean(defaultAddToFavorites));

  useEffect(() => {
    if (isOpen) setAddToFavorites(Boolean(defaultAddToFavorites));
  }, [isOpen, defaultAddToFavorites]);

  // Real progress is polled from the backend job while yt-dlp is downloading.
  useEffect(() => {
    if (!jobId || !loading) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetch(apiUrl(`/api/tracks/import/progress/${encodeURIComponent(jobId)}`), {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || 'Не удалось получить статус импорта');
        }
        const data: ImportProgress = await res.json();
        if (cancelled) return;
        setProgress(data);

        if (data.status === 'done') {
          setLoading(false);
          setJobId(null);
          setSummary({
            count: data.imported,
            playlistTitle: data.playlist?.title,
            first: undefined,
          });
          onTrackImported(addToFavorites);
          window.setTimeout(() => {
            setSummary(null);
            setProgress(null);
            setQuery('');
            setListText('');
            onClose();
          }, 2400);
        } else if (data.status === 'error') {
          setLoading(false);
          setJobId(null);
          setError(data.error || 'Не удалось импортировать трек');
        }
      } catch (err: any) {
        if (cancelled) return;
        setLoading(false);
        setJobId(null);
        setError(err.message || 'Ошибка импорта');
      }
    };

    void poll();
    const interval = window.setInterval(() => void poll(), 900);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [jobId, loading, token, onClose, onTrackImported, addToFavorites]);

  if (!isOpen) return null;

  const isListMode = mode === 'list';
  const listLines = listText.split(/\r?\n/).filter((line) => line.trim()).length;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = (isListMode ? listText : query).trim();
    if (value.length < 3) {
      setError(isListMode
        ? 'Вставьте список треков: Исполнитель - Название'
        : 'Введите название трека или вставьте ссылку');
      return;
    }
    if (isListMode && listLines > MAX_LIST_LINES) {
      setError(`Слишком много строк: ${listLines}. Максимум ${MAX_LIST_LINES}`);
      return;
    }

    setError('');
    setProgress(null);
    setSummary(null);
    setLoading(true);

    try {
      const res = await fetch(apiUrl('/api/tracks/import'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ query: value }),
      });

      const data = await res.json();
      if (!res.ok || !data.jobId) {
        throw new Error(data.error || 'Не удалось начать импорт');
      }
      setJobId(data.jobId);
    } catch (err: any) {
      setError(err.message || 'Ошибка импорта');
      setLoading(false);
    }
  };

  const stage: ProgressStage = progress?.stage === 'download' ? 'upload' : 'meta';
  const percent = progress && progress.total > 0
    ? Math.min(100, Math.round((progress.current / progress.total) * 100))
    : 0;
  const message = progress?.message ||
    (stage === 'meta' ? 'Получаем метаданные трека...' : 'Загружаем аудио в S3-облако...');

  return (
    <div className="modal-overlay" onClick={loading ? undefined : onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-badge">
            <Download size={20} />
          </div>
          <div>
            <h2 className="modal-title">Импорт трека, альбома или плейлиста</h2>
            <p className="modal-sub">
              Яндекс Музыка / Spotify / Apple Music / SoundCloud / YouTube → S3
            </p>
          </div>
        </div>

        {summary ? (
          <div className="success-state">
            <div className="success-icon">
              <CheckCircle2 size={34} />
            </div>
            <p className="success-title">
              {summary.count > 1 ? `Импортировано ${summary.count} треков` : 'Трек импортирован в S3'}
            </p>
            {summary.playlistTitle && (
              <p className="modal-sub">
                <ListMusic size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
                Создан плейлист «{summary.playlistTitle}»
              </p>
            )}
            <p className="modal-sub">Треки уже появились в библиотеке и готовы к проигрыванию</p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="form-stack">
            {error && (
              <div className="alert alert-error" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{error}</span>
              </div>
            )}

            <div
              role="tablist"
              aria-label="Режим импорта"
              style={{
                display: 'inline-flex',
                alignSelf: 'flex-start',
                gap: 4,
                padding: 4,
                borderRadius: 14,
                border: '1px solid rgba(255, 255, 255, 0.12)',
                background: 'linear-gradient(180deg, rgba(255, 255, 255, 0.08), rgba(255, 255, 255, 0.03))',
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 6px 18px rgba(0, 0, 0, 0.22)',
              }}
            >
              {([
                { id: 'link' as ImportMode, label: 'По ссылке / названию', Icon: Link2 },
                { id: 'list' as ImportMode, label: 'Списком (до 250 строк)', Icon: ListMusic },
              ]).map(({ id, label, Icon }) => {
                const active = mode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    disabled={loading}
                    onClick={() => { setMode(id); setError(''); }}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '7px 12px',
                      borderRadius: 10,
                      border: `1px solid ${active ? 'var(--accent-border)' : 'transparent'}`,
                      background: active
                        ? 'linear-gradient(180deg, var(--accent-soft), rgba(255, 255, 255, 0.06))'
                        : 'transparent',
                      color: active ? '#fff' : 'var(--muted)',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: loading ? 'not-allowed' : 'pointer',
                      transition: 'background 0.2s ease, border-color 0.2s ease, color 0.2s ease',
                    }}
                  >
                    <Icon size={13} />
                    {label}
                  </button>
                );
              })}
            </div>

            {isListMode ? (
              <div className="field">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <label className="field-label" htmlFor="import-track-list">
                    Список треков
                  </label>
                  <span
                    style={{
                      fontSize: 11,
                      fontVariantNumeric: 'tabular-nums',
                      color: listLines > MAX_LIST_LINES ? '#ff8a8a' : 'var(--muted-2)',
                    }}
                  >
                    {listLines} / {MAX_LIST_LINES}
                  </span>
                </div>
                <textarea
                  id="import-track-list"
                  rows={6}
                  disabled={loading}
                  value={listText}
                  onChange={(e) => setListText(e.target.value)}
                  className="glass-input"
                  style={{ resize: 'vertical', minHeight: 132, lineHeight: 1.55, fontFamily: 'inherit' }}
                  placeholder={LIST_PLACEHOLDER}
                />
                <span style={{ fontSize: 11, color: 'var(--muted-2)' }}>
                  Одна строка — один трек: Исполнитель - Название или Исполнитель — Название
                </span>
              </div>
            ) : (
              <div className="field">
                <label className="field-label">Название, исполнитель или ссылка на альбом/плейлист</label>
                <input
                  type="text"
                  required
                  disabled={loading}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="glass-input"
                  placeholder="Ссылка на трек, альбом или плейлист: Spotify, YouTube, SoundCloud, Яндекс Музыка…"
                />
              </div>
            )}

            <div className="service-badges" aria-label="Поддерживаемые сервисы">
              {SUPPORTED_SERVICES.map((service) => (
                <span className="service-badge" key={service}>{service}</span>
              ))}
              <span className="service-badge service-badge-more">и др.</span>
            </div>

            <label className="glass-checkbox import-favorites-check">
              <input
                type="checkbox"
                checked={addToFavorites}
                disabled={loading}
                onChange={(e) => setAddToFavorites(e.target.checked)}
              />
              <span className="glass-checkbox-box" aria-hidden="true" />
              <span className="glass-checkbox-label">
                <Heart size={14} />
                Сразу добавить в Любимое
              </span>
            </label>

            <div className="import-note">
              <ShieldCheck size={15} style={{ flexShrink: 0 }} />
              <span>
                Плейлисты и альбомы импортируются до 250 треков за раз и сразу попадают в новый
                плейлист. Только личный бэкап и контент со свободной лицензией (Creative Commons)
                либо материалы, на которые у вас есть права.
              </span>
            </div>

            {loading && (
              <div className="import-progress" role="status" aria-live="polite">
                <div className="import-progress-head">
                  <Loader2 size={15} className="spin" />
                  <span>{message}</span>
                </div>
                <div className="import-progress-track">
                  <div
                    className={`import-progress-bar${stage === 'upload' ? ' stage-upload' : ''}${progress && progress.total > 1 ? ' is-determinate' : ''}`}
                    style={progress && progress.total > 1 ? { width: `${Math.max(4, percent)}%` } : undefined}
                  />
                </div>
                <div className="import-steps">
                  <span className={stage === 'meta' ? 'active' : 'done'}>Метаданные</span>
                  <span className={stage === 'upload' ? 'active' : ''}>S3-облако</span>
                </div>
              </div>
            )}

            <div className="modal-actions">
              <button type="button" onClick={onClose} disabled={loading} className="btn btn-glass">
                Отмена
              </button>
              <button type="submit" disabled={loading} className="btn btn-primary">
                {loading ? 'Импорт...' : 'Импортировать'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
