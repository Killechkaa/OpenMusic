import React, { useEffect, useState } from 'react';
import { Download, AlertCircle, CheckCircle2, Loader2, ShieldCheck, ListMusic, Heart } from 'lucide-react';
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = query.trim();
    if (value.length < 3) {
      setError('Введите название трека или вставьте ссылку');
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
