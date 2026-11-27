import React, { useState } from 'react';
import { X, Plus, ListMusic } from 'lucide-react';
import { Track } from './types';
import { apiUrl } from './api';

interface CreatePlaylistModalProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  tracks: Track[];
  onPlaylistCreated: () => void;
}

export const CreatePlaylistModal: React.FC<CreatePlaylistModalProps> = ({ isOpen, onClose, token, tracks, onPlaylistCreated }) => {
  const [title, setTitle] = useState('');
  const [selectedTrackIds, setSelectedTrackIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const toggleTrack = (id: string) => {
    setSelectedTrackIds(prev =>
      prev.includes(id) ? prev.filter(tId => tId !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title) {
      setError('Введите название плейлиста');
      return;
    }

    setLoading(true);
    setError('');

    try {
      const res = await fetch(apiUrl('/api/playlists'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ title, trackIds: selectedTrackIds }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Ошибка создания плейлиста');
      }

      onPlaylistCreated();
      setTitle('');
      setSelectedTrackIds([]);
      onClose();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} className="modal-close" aria-label="Закрыть">
          <X size={17} />
        </button>

        <div className="modal-head">
          <div className="modal-badge">
            <ListMusic size={20} />
          </div>
          <div>
            <h2 className="modal-title">Новый плейлист</h2>
            <p className="modal-sub">
              {selectedTrackIds.length > 0
                ? `Выбрано треков: ${selectedTrackIds.length}`
                : 'Дайте название и выберите треки'}
            </p>
          </div>
        </div>

        {error && <div className="alert alert-error" style={{ marginBottom: 14 }}>{error}</div>}

        <form onSubmit={handleSubmit} className="form-stack" style={{ flex: 1, minHeight: 0 }}>
          <div className="field">
            <label className="field-label">Название плейлиста</label>
            <input
              type="text"
              required
              value={title}
              onChange={e => setTitle(e.target.value)}
              className="glass-input"
              placeholder="Мои любимые треки"
            />
          </div>

          <div className="field" style={{ flex: 1, minHeight: 0 }}>
            <label className="field-label">Треки</label>
            <div className="track-picker">
              {tracks.length === 0 ? (
                <p style={{ fontSize: 12.5, color: 'var(--muted-2)', padding: '6px 2px' }}>
                  Нет доступных треков для добавления
                </p>
              ) : (
                tracks.map(track => {
                  const isSelected = selectedTrackIds.includes(track.id);
                  return (
                    <div
                      key={track.id}
                      onClick={() => toggleTrack(track.id)}
                      className={`picker-row ${isSelected ? 'selected' : ''}`}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="track-title">{track.title}</div>
                        <div className="track-artist">{track.artist}</div>
                      </div>
                      <div className="picker-check">
                        <Plus size={14} strokeWidth={3} />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="modal-actions">
            <button type="button" onClick={onClose} className="btn btn-glass">
              Отмена
            </button>
            <button type="submit" disabled={loading} className="btn btn-primary">
              {loading ? 'Создание...' : 'Создать плейлист'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
