import React, { useState } from 'react';
import { Upload, AlertCircle, CheckCircle2 } from 'lucide-react';
import { apiUrl } from './api';

interface UploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onTrackUploaded: () => void;
}

export const UploadModal: React.FC<UploadModalProps> = ({ isOpen, onClose, token, onTrackUploaded }) => {
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [duration, setDuration] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  if (!isOpen) return null;

  const handleFileChange = (selected: File | null) => {
    setFile(selected);
    setDuration(undefined);
    if (!selected) return;
    const url = URL.createObjectURL(selected);
    const probe = document.createElement('audio');
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => {
      if (Number.isFinite(probe.duration) && probe.duration > 0) {
        setDuration(Math.round(probe.duration));
      }
      URL.revokeObjectURL(url);
    };
    probe.onerror = () => URL.revokeObjectURL(url);
    probe.src = url;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      setError('Выберите аудио файл');
      return;
    }

    setError('');
    setLoading(true);

    const formData = new FormData();
    formData.append('title', title);
    formData.append('artist', artist);
    formData.append('audio', file);
    if (duration) formData.append('duration', String(duration));

    try {
      const res = await fetch(apiUrl('/api/tracks/upload'), {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
        },
        body: formData,
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Ошибка загрузки трека');
      }

      setSuccess(true);
      onTrackUploaded();
      setTimeout(() => {
        setSuccess(false);
        setTitle('');
        setArtist('');
        setFile(null);
        setDuration(undefined);
        onClose();
      }, 1500);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-badge">
            <Upload size={20} />
          </div>
          <div>
            <h2 className="modal-title">Загрузить трек</h2>
            <p className="modal-sub">MP3, WAV, OGG или M4A · до 50 МБ</p>
          </div>
        </div>

        {success ? (
          <div className="success-state">
            <div className="success-icon">
              <CheckCircle2 size={34} />
            </div>
            <p className="success-title">Трек успешно загружен в S3</p>
            <p className="modal-sub">Он уже появился в вашей библиотеке</p>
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
              <label className="field-label">Название трека</label>
              <input
                type="text"
                required
                value={title}
                onChange={e => setTitle(e.target.value)}
                className="glass-input"
                placeholder="Например: Midnight City"
              />
            </div>

            <div className="field">
              <label className="field-label">Исполнитель</label>
              <input
                type="text"
                required
                value={artist}
                onChange={e => setArtist(e.target.value)}
                className="glass-input"
                placeholder="Например: M83"
              />
            </div>

            <div className="field">
              <label className="field-label">Аудио файл</label>
              <input
                type="file"
                accept="audio/*"
                required
                onChange={e => handleFileChange(e.target.files ? e.target.files[0] : null)}
                className="glass-file"
              />
            </div>

            <div className="modal-actions">
              <button type="button" onClick={onClose} className="btn btn-glass">
                Отмена
              </button>
              <button type="submit" disabled={loading} className="btn btn-primary">
                {loading ? 'Загрузка...' : 'Загрузить'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
