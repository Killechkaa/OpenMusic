import React, { useEffect, useState } from 'react';
import {
  AudioLines, Ban, ChevronRight, Cpu, Disc3, Drum, Flame, Guitar, Headphones, Heart, ListMusic,
  Loader2, Mic2, Moon, Music, Music4, Piano, Play, Plus, Radio, Settings2, Sparkles, Star, Target,
  Waves, Wind, X, Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Playlist, Track } from '../types';
import { loadCatalogSections, type CatalogSection } from '../api';
import { WaveVisualizer } from './WaveVisualizer';

export interface MoodOption {
  id: string;
  label: string;
  icon: LucideIcon;
  genre: string;
}

export const MOODS: MoodOption[] = [
  { id: 'energetic', label: 'Бодрое', icon: Zap, genre: 'Electronic' },
  { id: 'calm', label: 'Спокойное', icon: Waves, genre: 'Ambient' },
  { id: 'focus', label: 'Фокус', icon: Target, genre: 'Lo-Fi' },
  { id: 'evening', label: 'Вечер', icon: Moon, genre: 'R&B/Soul' },
];

export interface GenreOption {
  label: string;
  genre: string;
  icon: LucideIcon;
  deco: LucideIcon;
  colors: [string, string];
}

/**
 * Editorial genre covers. Every card gets its own deep gradient and its own
 * oversized, cropped graphic in the right corner (see `.collection-v*`).
 */
export const GENRES: GenreOption[] = [
  { label: 'Electronic', genre: 'Electronic', icon: Cpu, deco: AudioLines, colors: ['#7C3AED', '#06B6D4'] },
  { label: 'Hip-Hop', genre: 'Hip-Hop/Rap', icon: Mic2, deco: Mic2, colors: ['#F59E0B', '#B91C1C'] },
  { label: 'Pop', genre: 'Pop', icon: Sparkles, deco: Star, colors: ['#EC4899', '#7C3AED'] },
  { label: 'Rock', genre: 'Rock', icon: Guitar, deco: Guitar, colors: ['#DC2626', '#7C2D12'] },
  { label: 'R&B / Soul', genre: 'R&B/Soul', icon: Heart, deco: Heart, colors: ['#8B5CF6', '#BE185D'] },
  { label: 'Jazz', genre: 'Jazz', icon: Piano, deco: Piano, colors: ['#B45309', '#78350F'] },
  { label: 'Classical', genre: 'Classical', icon: Music4, deco: Music4, colors: ['#0369A1', '#4338CA'] },
  { label: 'Ambient', genre: 'Ambient', icon: Wind, deco: Wind, colors: ['#0D9488', '#1E40AF'] },
  { label: 'Lo-Fi', genre: 'Lo-Fi', icon: Radio, deco: Radio, colors: ['#DB2777', '#6D28D9'] },
  { label: 'Acoustic', genre: 'Acoustic', icon: Drum, deco: Drum, colors: ['#65A30D', '#166534'] },
];

export interface ArtistPick {
  label: string;
  sub: string;
  query?: string;
  genre?: string;
  colors: [string, string];
  icon: LucideIcon;
}

/**
 * Editors' picks from the Russian storefront. Artist chips run a live RU
 * catalogue search; the last card starts a genre wave (Russian rap/hyperpop).
 */
export const RU_PICKS: ArtistPick[] = [
  { label: 'madk1d', sub: 'гиперпоп · фонк', query: 'madk1d', colors: ['#FF5500', '#E11D48'], icon: Flame },
  { label: '9mice & Kai Angel', sub: 'новая волна', query: '9mice Kai Angel', colors: ['#FFD600', '#FF5500'], icon: AudioLines },
  { label: 'FRIENDLY THUG 52', sub: 'NGG · русский рэп', query: 'FRIENDLY THUG 52 NGG', colors: ['#C026D3', '#7C3AED'], icon: Mic2 },
  { label: 'Платина', sub: 'русский рэп', query: 'Платина', colors: ['#E11D48', '#7C2D12'], icon: Sparkles },
  { label: 'Saluki', sub: 'мелодичный рэп', query: 'Saluki', colors: ['#FF9E00', '#B91C1C'], icon: Moon },
  { label: 'Русский рэп / Гиперпоп', sub: 'целая волна', genre: 'Русский рэп', colors: ['#7C3AED', '#06B6D4'], icon: Waves },
];

function formatTime(secs?: number): string {
  if (!secs || !Number.isFinite(secs)) return '—';
  const minutes = Math.floor(secs / 60);
  const seconds = Math.floor(secs % 60);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function trackBadge(track: Track): string | null {
  if (track.source === 'import') return 'Импорт';
  if (track.source === 'stream') return 'Стриминг';
  if (track.source !== 'catalog') return null;
  if (track.preview) return 'Превью';
  return track.provider === 'deezer' ? 'Deezer' : 'iTunes';
}

const TrackCard: React.FC<{
  track: Track;
  isCurrent: boolean;
  isPlaying: boolean;
  isLoading?: boolean;
  onPlay: (track: Track) => void;
}> = ({ track, isCurrent, isPlaying, isLoading, onPlay }) => {
  const badge = trackBadge(track);
  const cover = track.coverUrl || track.artwork;
  return (
    <button
      type="button"
      className={`media-card ${isCurrent ? 'is-current' : ''} ${isLoading ? 'is-loading' : ''}`}
      onClick={() => onPlay(track)}
    >
      <span className="media-card-cover">
        {cover ? (
          <img src={cover} alt="" loading="lazy" />
        ) : (
          <span className="media-card-fallback" style={{ background: 'linear-gradient(135deg, var(--accent-soft), rgba(139,92,246,0.25))' }}>
            <Music size={30} />
          </span>
        )}
        <span className="media-card-play">
          {isLoading
            ? <Loader2 size={18} className="spin" />
            : isCurrent && isPlaying
              ? <Waves size={18} />
              : <Play size={18} fill="currentColor" />}
        </span>
        {badge && <span className="media-card-badge">{badge}</span>}
      </span>
      <span className="media-card-title">{track.title}</span>
      <span className="media-card-sub">{track.artist}</span>
      <span className="media-card-duration">{formatTime(track.duration)}</span>
    </button>
  );
};

const PlaylistCard: React.FC<{
  playlist: Playlist;
  cover?: string | null;
  onOpen: () => void;
}> = ({ playlist, cover, onOpen }) => (
  <button type="button" className="media-card" onClick={onOpen}>
    <span className="media-card-cover">
      {cover ? (
        <img src={cover} alt="" loading="lazy" />
      ) : (
        <span className="media-card-fallback" style={{ background: 'linear-gradient(135deg, var(--accent-soft), rgba(139,92,246,0.28))' }}>
          <ListMusic size={30} />
        </span>
      )}
      <span className="media-card-play"><ChevronRight size={18} /></span>
    </span>
    <span className="media-card-title">{playlist.title}</span>
    <span className="media-card-sub">{playlist.trackIds.length} треков</span>
    <span className="media-card-duration">Коллекция</span>
  </button>
);

const Carousel: React.FC<{
  title: string;
  subtitle?: string;
  action?: string;
  onAction?: () => void;
  children: React.ReactNode;
}> = ({ title, subtitle, action, onAction, children }) => (
  <section className="carousel-section">
    <div className="carousel-head">
      <div>
        <h2 className="section-title">{title}</h2>
        {subtitle && <p className="carousel-sub">{subtitle}</p>}
      </div>
      {action && (
        <button type="button" className="carousel-more" onClick={onAction}>
          {action} <ChevronRight size={15} />
        </button>
      )}
    </div>
    <div className="carousel-track">{children}</div>
  </section>
);

interface HomeViewProps {
  catalog: Track[];
  catalogLoading: boolean;
  catalogSource: string;
  library: Track[];
  playlists: Playlist[];
  currentTrackId?: string;
  isPlaying: boolean;
  analyser: AnalyserNode | null;
  accent: string;
  accent2: string;
  artwork?: string | null;
  loadingTrackId?: string | null;
  mood: string;
  onMood: (mood: string) => void;
  onStartWave: (moodId?: string, genre?: string) => void;
  onArtist: (query: string) => void;
  onPlay: (track: Track) => void;
  likes: string[];
  dislikes: string[];
  onToggleLikeTrack: (track: Track) => void;
  onDislikeTrack: (track: Track) => void;
  onOpenTrackSettings: (track: Track) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
  onOpenCatalog: () => void;
  onOpenFullPlayer: () => void;
}

export const HomeView: React.FC<HomeViewProps> = ({
  catalog, catalogLoading, catalogSource, library, playlists, currentTrackId,
  isPlaying, analyser, accent, accent2, artwork, loadingTrackId, mood, onMood,
  onStartWave, onArtist, onPlay, likes, dislikes, onToggleLikeTrack, onDislikeTrack,
  onOpenTrackSettings, onOpenPlaylist, onOpenCatalog, onOpenFullPlayer,
}) => {
  const [genresOpen, setGenresOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [sections, setSections] = useState<CatalogSection[]>([]);

  useEffect(() => {
    let cancelled = false;
    loadCatalogSections(50)
      .then((result) => {
        if (!cancelled) setSections(result.sections);
      })
      .catch(() => {
        /* Fall back to the trending catalog below. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const coverFor = (playlist: Playlist): string | null => {
    for (const id of playlist.trackIds) {
      const found = library.find((track) => track.id === id);
      if (found?.artwork) return found.artwork;
    }
    return null;
  };

  const allTracks = [...catalog, ...library];

  const findArtistTrack = (pick: ArtistPick): Track | null => {
    if (!pick.query) return null;
    const token = pick.query.split(/\s*&\s*|\s+/)[0].toLowerCase();
    if (!token) return null;
    return allTracks.find((track) => track.artist.toLowerCase().includes(token)) || null;
  };

  const waveQueue: Track[] = [];
  const seenQueue = new Set<string>();
  for (const track of allTracks) {
    if (track.id === currentTrackId) continue;
    if (dislikes.includes(track.id)) continue;
    if (seenQueue.has(track.id)) continue;
    seenQueue.add(track.id);
    waveQueue.push(track);
    if (waveQueue.length >= 6) break;
  }

  const openWave = () => {
    if (!queueOpen) onStartWave(mood === 'genre' ? 'energetic' : mood, undefined);
    setQueueOpen((value) => !value);
  };

  const sourceLabel = catalogSource === 'cache'
    ? 'офлайн-кэш каталога'
    : 'живые чарты · кэш в S3';

  return (
    <div className="home-view">
      <section className="wave-hero">
        <div className={`wave-hero-visual ${queueOpen ? 'queue-open' : ''}`}>
          <WaveVisualizer
            analyser={analyser}
            playing={isPlaying}
            accent={accent}
            accent2={accent2}
            artwork={artwork}
            className="wave-hero-canvas"
          />
          <button
            type="button"
            className="wave-orb-hit"
            onClick={openWave}
            aria-label="Запустить мою волну и открыть очередь"
            title="Нажмите на сферу: моя волна + очередь"
          />

          {queueOpen && (
            <div className="wave-queue-card" role="dialog" aria-label="Далее в волне">
              <div className="wave-queue-head">
                <div>
                  <span className="wave-queue-eyebrow"><Waves size={13} /> Моя волна</span>
                  <h3>Далее в волне</h3>
                </div>
                <button
                  type="button"
                  className="wave-queue-close"
                  onClick={() => setQueueOpen(false)}
                  aria-label="Закрыть очередь"
                >
                  <X size={16} />
                </button>
              </div>

              <div className="wave-queue-list">
                {waveQueue.length ? waveQueue.map((track) => {
                  const liked = likes.includes(track.id);
                  const cover = track.coverUrl || track.artwork;
                  return (
                    <div className="wave-queue-item" key={track.id}>
                      <span className="wave-queue-cover">
                        {cover
                          ? <img src={cover} alt="" loading="lazy" />
                          : <Music size={16} />}
                      </span>
                      <span className="wave-queue-meta">
                        <strong>{track.title}</strong>
                        <small>{track.artist}</small>
                      </span>
                      <span className="wave-queue-actions">
                        <button
                          type="button"
                          className={liked ? 'is-liked' : ''}
                          onClick={() => onToggleLikeTrack(track)}
                          title="В любимое"
                          aria-label="В любимое"
                        >
                          <Heart size={14} fill={liked ? 'currentColor' : 'none'} />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDislikeTrack(track)}
                          title="Не нравится — больше не попадётся"
                          aria-label="Не нравится"
                        >
                          <Ban size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenTrackSettings(track)}
                          title="Настройки трека"
                          aria-label="Настройки трека"
                        >
                          <Settings2 size={14} />
                        </button>
                      </span>
                    </div>
                  );
                }) : (
                  <div className="wave-queue-empty">
                    <Loader2 size={16} className="spin" /> Собираем волну…
                  </div>
                )}
              </div>

              <button type="button" className="wave-queue-player" onClick={onOpenFullPlayer}>
                <Disc3 size={14} /> Открыть плеер
                <ChevronRight size={14} />
              </button>
            </div>
          )}

          <div className="wave-hero-caption">
            <Waves size={14} />
            <span>клик по сфере — моя волна и очередь</span>
          </div>
        </div>

        <div className="wave-hero-copy">
          <span className="wave-eyebrow"><Sparkles size={13} /> Персональный поток</span>
          <h2 className="wave-title">Моя волна</h2>
          <p className="wave-desc">
            Бесконечная музыка, которая подстраивается под ваш ритм и настроение.
            Метаданные приходят из живых чартов, а первый Play сохраняет трек в S3 — дальше он играет мгновенно.
          </p>

          <div className="mood-chips">
            {MOODS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`mood-chip ${mood === item.id ? 'active' : ''}`}
                  onClick={() => { onMood(item.id); onStartWave(item.id, item.genre); }}
                >
                  <Icon size={14} /> {item.label}
                </button>
              );
            })}
            <button
              type="button"
              className={`mood-chip ${mood === 'genre' ? 'active' : ''}`}
              onClick={() => setGenresOpen((value) => !value)}
            >
              <Headphones size={14} /> По жанрам
            </button>
          </div>

          {genresOpen && (
            <div className="genre-pop">
              {GENRES.map((genre) => {
                const Icon = genre.icon;
                return (
                  <button
                    key={genre.genre}
                    type="button"
                    onClick={() => {
                      onMood('genre');
                      onStartWave('genre', genre.genre);
                      setGenresOpen(false);
                    }}
                  >
                    <Icon size={14} /> {genre.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="wave-actions">
            <button
              type="button"
              className="btn btn-primary wave-start-btn"
              onClick={() => onStartWave(mood === 'genre' ? 'energetic' : mood, undefined)}
            >
              <Play size={18} fill="currentColor" />
              Запустить мою волну
            </button>
            <span className="wave-source">
              <Flame size={14} /> {sourceLabel}
            </span>
          </div>
        </div>
      </section>

      <Carousel
        title="Сейчас в России"
        subtitle="Актуальные артисты и волны · клик открывает живые треки"
      >
        {RU_PICKS.map((pick) => {
          const Icon = pick.icon;
          const artistTrack = findArtistTrack(pick);
          const active = !!artistTrack && artistTrack.id === currentTrackId;
          return (
            <div
              key={pick.label}
              role="button"
              tabIndex={0}
              className={`artist-pick ${active ? 'is-active' : ''}`}
              style={{
                '--ap1': pick.colors[0],
                '--ap2': pick.colors[1],
              } as unknown as React.CSSProperties}
              onClick={() => {
                if (pick.query) onArtist(pick.query);
                else if (pick.genre) {
                  onMood('genre');
                  onStartWave('genre', pick.genre);
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (pick.query) onArtist(pick.query);
                else if (pick.genre) {
                  onMood('genre');
                  onStartWave('genre', pick.genre);
                }
              }}
            >
              <span className="artist-pick-glow" aria-hidden="true" />
              <span className="artist-pick-cover">
                {artistTrack?.coverUrl || artistTrack?.artwork ? (
                  <img src={artistTrack.coverUrl || artistTrack.artwork || undefined} alt="" loading="lazy" />
                ) : (
                  <span className="artist-pick-glyph"><Icon size={20} /></span>
                )}
              </span>
              <span className="artist-pick-body">
                <span className="artist-pick-name">{pick.label}</span>
                <span className="artist-pick-sub">{pick.sub}</span>
              </span>
              <span className="artist-pick-arrow" aria-hidden="true">
                <ChevronRight size={16} />
              </span>
              {artistTrack && (
                <button
                  type="button"
                  className="artist-pick-play"
                  onClick={(event) => {
                    event.stopPropagation();
                    onPlay(artistTrack);
                  }}
                  aria-label={`Слушать ${pick.label}`}
                  title="Слушать"
                >
                  <Play size={15} fill="currentColor" />
                </button>
              )}
            </div>
          );
        })}
      </Carousel>

      <Carousel
        title="Топ-чарт России"
        subtitle="Apple Music Россия · обновляется каждые 5 минут · аудио через yt-dlp в S3"
        action="Смотреть все"
        onAction={onOpenCatalog}
      >
        {catalogLoading && catalog.length === 0
          ? Array.from({ length: 7 }).map((_, index) => (
              <div className="media-card skeleton-card" key={`skeleton-${index}`}>
                <span className="skeleton-cover" />
                <span className="skeleton-line" style={{ width: '82%' }} />
                <span className="skeleton-line" style={{ width: '54%' }} />
              </div>
            ))
          : catalog.slice(0, 16).map((track) => (
              <TrackCard
                key={track.id}
                track={track}
                isCurrent={currentTrackId === track.id}
                isPlaying={isPlaying}
                isLoading={loadingTrackId === track.id}
                onPlay={onPlay}
              />
            ))}
        {!catalogLoading && catalog.length === 0 && (
          <div className="carousel-empty">
            <Disc3 size={24} />
            <span>Каталог временно недоступен. Проверьте интернет или адрес сервера.</span>
          </div>
        )}
      </Carousel>

      {sections
        .filter((section) => section.id !== 'ru-popular' && section.tracks.length > 0)
        .map((section) => (
          <Carousel
            key={section.id}
            title={section.title}
            subtitle="Подборка каталога · обновляется каждые 5 минут"
            action="Смотреть все"
            onAction={onOpenCatalog}
          >
            {section.tracks.slice(0, 16).map((track) => (
              <TrackCard
                key={track.id}
                track={track}
                isCurrent={currentTrackId === track.id}
                isPlaying={isPlaying}
                isLoading={loadingTrackId === track.id}
                onPlay={onPlay}
              />
            ))}
          </Carousel>
        ))}

      {playlists.length > 0 && (
        <Carousel
          title="Ваши коллекции"
          subtitle="Плейлисты и любимые подборки"
          action="Медиатека"
          onAction={onOpenCatalog}
        >
          {playlists.map((playlist) => (
            <PlaylistCard
              key={playlist.id}
              playlist={playlist}
              cover={coverFor(playlist)}
              onOpen={() => onOpenPlaylist(playlist)}
            />
          ))}
        </Carousel>
      )}

      {library.length > 0 && (
        <Carousel title="Свежее в медиатеке" subtitle="Треки, загруженные вами и сохранённые из каталога">
          {library.slice(0, 16).map((track) => (
            <TrackCard
              key={track.id}
              track={track}
              isCurrent={currentTrackId === track.id}
              isPlaying={isPlaying}
              isLoading={loadingTrackId === track.id}
              onPlay={onPlay}
            />
          ))}
        </Carousel>
      )}

      {!catalogLoading && catalog.length === 0 && library.length === 0 && (
        <div className="empty">
          <div className="empty-icon"><Music size={30} /></div>
          <p className="empty-title">Пока тихо</p>
          <p className="empty-text">Загрузите трек или откройте каталог — волна начнёт играть автоматически.</p>
        </div>
      )}
    </div>
  );
};

interface CollectionsViewProps {
  catalog: Track[];
  loading: boolean;
  activeGenre: string;
  currentTrackId?: string;
  isPlaying: boolean;
  loadingTrackId?: string | null;
  onPlay: (track: Track) => void;
  onGenre: (genre: string) => void;
}

export const CollectionsView: React.FC<CollectionsViewProps> = ({
  catalog, loading, activeGenre, currentTrackId, isPlaying, loadingTrackId, onPlay, onGenre,
}) => (
  <div className="collections-view">
    <section>
      <div className="section-head">
        <h2 className="section-title">Подкасты, настроения и жанры</h2>
        <span className="modal-sub" style={{ fontSize: 11.5 }}>Живые чарты · аудио из S3</span>
      </div>
      <div className="collections-grid">
        {GENRES.map((genre, index) => {
          const Icon = genre.icon;
          const Deco = genre.deco;
          return (
            <button
              key={genre.genre}
              type="button"
              className={`collection-card collection-v${(index % 10) + 1} ${activeGenre === genre.genre ? 'active' : ''}`}
              style={{ '--gc1': genre.colors[0], '--gc2': genre.colors[1] } as unknown as React.CSSProperties}
              onClick={() => onGenre(genre.genre)}
            >
              <span className="collection-icon" aria-hidden="true"><Icon size={22} /></span>
              <span className="collection-word" aria-hidden="true">
                {genre.label.replace(/[^A-Za-z]/g, '')}
              </span>
              <span className="collection-deco" aria-hidden="true">
                <Deco size={168} strokeWidth={0.9} />
              </span>
              <span className="collection-text">
                <span className="collection-name">{genre.label}</span>
                <span className="collection-hint">Микс • Слушать</span>
              </span>
              <span className="collection-play" aria-hidden="true"><Play size={15} fill="currentColor" /></span>
            </button>
          );
        })}
      </div>
    </section>

    <section style={{ marginTop: 22 }}>
      <div className="section-head">
        <h2 className="section-title">{activeGenre ? `Жанр: ${activeGenre}` : 'Все треки каталога'}</h2>
        {activeGenre && (
          <button type="button" className="btn btn-glass" style={{ padding: '8px 13px', fontSize: 12 }} onClick={() => onGenre('')}>
            Сбросить фильтр
          </button>
        )}
      </div>

      {loading ? (
        <div className="catalog-grid">
          {Array.from({ length: 10 }).map((_, index) => (
            <div className="media-card skeleton-card" key={`cat-skeleton-${index}`}>
              <span className="skeleton-cover" />
              <span className="skeleton-line" style={{ width: '84%' }} />
              <span className="skeleton-line" style={{ width: '52%' }} />
            </div>
          ))}
        </div>
      ) : catalog.length ? (
        <div className="catalog-grid">
          {catalog.map((track) => (
            <TrackCard
              key={track.id}
              track={track}
              isCurrent={currentTrackId === track.id}
              isPlaying={isPlaying}
              isLoading={loadingTrackId === track.id}
              onPlay={onPlay}
            />
          ))}
        </div>
      ) : (
        <div className="empty">
          <div className="empty-icon"><Disc3 size={28} /></div>
          <p className="empty-title">Ничего не нашлось</p>
          <p className="empty-text">Попробуйте другой жанр или проверьте подключение к интернету.</p>
        </div>
      )}
    </section>
  </div>
);

export const LibraryBadge: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="library-badge"><Heart size={12} /> {children}</span>
);

export const AddTrackHint: React.FC = () => (
  <span className="add-track-hint"><Plus size={12} /> сохранить</span>
);
