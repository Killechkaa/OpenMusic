import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive, CheckCircle2, Cloud, Compass, Download, Heart, Home, Library, ListMusic, Loader2, LogIn, LogOut,
  MoreHorizontal, Music, Pause, Play, Plus, Search, Settings, SkipBack, SkipForward,
  Trash2, Upload as UploadIcon, Volume2, VolumeX, Waves, X, SlidersHorizontal, ChevronUp,
} from 'lucide-react';
import type { AppSettings, Playlist, Track, User } from './types';
import { AuthModal } from './AuthModal';
import { UploadModal } from './UploadModal';
import { ImportModal } from './ImportModal';
import { CreatePlaylistModal } from './CreatePlaylistModal';
import { SettingsModal } from './SettingsModal';
import { HomeView, CollectionsView, MOODS } from './components/HomeView';
import { FullPlayer } from './components/FullPlayer';
import { EqualizerModal } from './components/EqualizerModal';
import { TrackSettingsModal } from './components/TrackSettingsModal';
import {
  DEFAULT_EQ, EqSettings, audioEngine, clearTrackEqFor, loadEqSettings, loadTrackEqFor,
  saveEqSettings, saveTrackEqFor,
} from './audio';
import {
  apiFetch, cacheGetValue, cacheSet, getStreamPlayUrl, isNativeApp, isStreamTrack,
  loadCatalog, localStreamUrl, prefetchLyrics, prefetchStreamTrack, saveStreamTrack,
  searchCatalogCached, setApiBase, shuffle,
  addTasteSeed, fetchWave, loadFavorites, loadTasteProfile, recordTasteSkip,
  removeTasteSeed, saveFavorites, toggleFavoriteTrack,
  type CatalogSource,
} from './api';
import {
  applyThemeToDocument, resolveTheme, safeHex,
} from './themes';
import {
  archiveStaleOfflineTracks, downloadAllFavoritesOffline, downloadTrackForOffline,
  getAutoOffline, getOfflineMetaMap, getOfflineStats, resolveOfflinePlaybackUrl,
  setAutoOffline, syncFavoriteRecords,
  type FavoriteRecord, type OfflineBatchProgress, type OfflineStats,
} from './offlineStore';

const DEFAULT_SETTINGS: AppSettings = {
  accentColor: '#FFCC00',
  compactMode: false,
  themeId: 'yandex',
  customThemes: [],
  backendUrl: '',
  s3Endpoint: '',
  s3Bucket: 'music-bucket',
  s3Region: 'auto',
  s3AccessKey: '',
  s3SecretKey: '',
  skipLocalS3: false,
  smtpHost: '',
  smtpPort: '587',
  smtpUser: '',
  smtpPass: '',
  smtpFrom: '',
  smtpSecure: false,
  ytdlpProxy: '',
  transitionMode: 'off',
  transitionDuration: 5,
};

function loadStoredSettings(): AppSettings {
  try {
    const raw = localStorage.getItem('openmusic_settings');
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) || {};
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      themeId: typeof parsed.themeId === 'string' ? parsed.themeId : 'yandex',
      customThemes: Array.isArray(parsed.customThemes) ? parsed.customThemes : [],
      backendUrl: typeof parsed.backendUrl === 'string' ? parsed.backendUrl : '',
      ytdlpProxy: typeof parsed.ytdlpProxy === 'string' ? parsed.ytdlpProxy : '',
      compactMode: !!parsed.compactMode,
      transitionMode:
        parsed.transitionMode === 'crossfade' || parsed.transitionMode === 'dj'
          ? parsed.transitionMode
          : 'off',
      transitionDuration: Math.min(
        10,
        Math.max(2, Number(parsed.transitionDuration) || 5)
      ),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function loadStringArray(key: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function persistArray(key: string, values: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(values));
  } catch {
    /* ignore */
  }
}

const PLAYBACK_STATE_KEY = 'openmusic_playback_state';

export function App() {
  // ---- UI state ----
  const [currentTab, setCurrentTab] = useState<'home' | 'search' | 'playlists' | 'favorites' | 'catalog'>('home');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [catalog, setCatalog] = useState<Track[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogSource, setCatalogSource] = useState<CatalogSource>('backend');
  const [activeGenre, setActiveGenre] = useState('');
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [catalogStatus, setCatalogStatus] = useState('');
  const [savedCatalogIds, setSavedCatalogIds] = useState<Record<string, string>>({});
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const [mood, setMood] = useState('energetic');

  // ---- User & Modals ----
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isCreatePlaylistOpen, setIsCreatePlaylistOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isFullPlayerOpen, setIsFullPlayerOpen] = useState(false);
  const [nowDir, setNowDir] = useState<'next' | 'prev'>('next');
  const [isEqOpen, setIsEqOpen] = useState(false);
  const [trackSettingsTrack, setTrackSettingsTrack] = useState<Track | null>(null);
  const [activePlaylist, setActivePlaylist] = useState<Playlist | null>(null);

  // ---- Settings / themes ----
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef<AppSettings>(DEFAULT_SETTINGS);
  const activeTheme = resolveTheme(settings.themeId, settings.customThemes);
  const accent = safeHex(activeTheme.colors.accent, '#FFCC00');
  const accent2 = safeHex(activeTheme.colors.accent2, '#FF7A00');

  // ---- Player State ----
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [nowGhost, setNowGhost] = useState<{ artwork: string; dir: 'next' | 'prev' } | null>(null);
  const prevNowTrackRef = useRef<{ id: string; artwork: string | null } | null>(null);
  const nowSwapTimerRef = useRef<number | null>(null);

  // Mini player: keep the text steady, slide only the artwork.
  useEffect(() => {
    const previous = prevNowTrackRef.current;
    const artwork = currentTrack?.artwork || null;
    prevNowTrackRef.current = currentTrack ? { id: currentTrack.id, artwork } : null;
    if (!previous || !currentTrack || previous.id === currentTrack.id) return;
    if (previous.artwork) setNowGhost({ artwork: previous.artwork, dir: nowDir });
    if (nowSwapTimerRef.current) window.clearTimeout(nowSwapTimerRef.current);
    nowSwapTimerRef.current = window.setTimeout(() => {
      setNowGhost(null);
      nowSwapTimerRef.current = null;
    }, 380);
  }, [currentTrack?.id]);

  useEffect(() => () => {
    if (nowSwapTimerRef.current) window.clearTimeout(nowSwapTimerRef.current);
  }, []);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [eqSettings, setEqSettings] = useState<EqSettings>(() => loadEqSettings());
  const [favorites, setFavorites] = useState<Track[]>(() => loadFavorites());
  const likes = useMemo(() => favorites.map(t => t.id), [favorites]);
  const [offlineMeta, setOfflineMeta] = useState<Map<string, FavoriteRecord>>(() => new Map());
  const [offlineStats, setOfflineStats] = useState<OfflineStats>({ hot: 0, archived: 0, bytes: 0 });
  const [offlineProgress, setOfflineProgress] = useState<OfflineBatchProgress | null>(null);
  const [autoOffline, setAutoOfflineState] = useState<boolean>(() => getAutoOffline());
  const [dislikes, setDislikes] = useState<string[]>(() => loadStringArray('openmusic_dislikes'));

  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Second element + Web Audio nodes for the crossfade / DJ transition engine.
  const nextAudioRef = useRef<HTMLAudioElement | null>(null);
  const crossfadeRef = useRef<{ active: boolean; raf: number; trackId: string }>({
    active: false,
    raf: 0,
    trackId: '',
  });
  const outgoingGainRef = useRef<GainNode | null>(null);
  const outgoingHighpassRef = useRef<BiquadFilterNode | null>(null);
  const incomingGainRef = useRef<GainNode | null>(null);
  const incomingHighpassRef = useRef<BiquadFilterNode | null>(null);
  const incomingSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const offlineUrlRef = useRef<string | null>(null);
  const durationSavedRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<Track[]>([]);
  const playRequestIdRef = useRef(0);
  const playAbortRef = useRef<AbortController | null>(null);
  const prefetchedStreamsRef = useRef<Set<string>>(new Set());
  const prefetchProgressGuardRef = useRef<string | null>(null);
  const consecutiveErrorsRef = useRef(0);
  const audioErrorTimerRef = useRef<number | null>(null);
  const eqRef = useRef<EqSettings>(eqSettings);
  const statusTimerRef = useRef<number | null>(null);
  const footerTouchRef = useRef<{ y: number; time: number } | null>(null);
  const isWaveModeRef = useRef(false);
  const waveLoadingRef = useRef(false);
  const waveExtendGuardRef = useRef(0);
  const tasteSeedSavedRef = useRef<Set<string>>(new Set());
  const legacyLikesMigratedRef = useRef(false);
  const searchRequestIdRef = useRef(0);
  const trendingWarmRef = useRef(false);
  const playbackRestoredRef = useRef(false);
  const playbackPersistAtRef = useRef(0);
  const playbackTrackRef = useRef<Track | null>(null);
  const playbackTimeRef = useRef(0);
  const pendingRestoreTimeRef = useRef(0);
  const restoringPlaybackRef = useRef(false);
  // True while the element plays the /api/stream/play fallback after the
  // primary /api/tracks/:id/stream source failed. Prevents fallback loops.
  const streamFallbackRef = useRef(false);

  // ---- Playback session persistence (track + queue + position) ----
  const persistPlaybackState = (force = false) => {
    const track = playbackTrackRef.current;
    if (!track) return;
    const now = Date.now();
    if (!force && now - playbackPersistAtRef.current < 2500) return;
    playbackPersistAtRef.current = now;
    const audioTime = audioRef.current?.currentTime;
    const time = audioTime && Number.isFinite(audioTime) && audioTime > 0
      ? audioTime
      : (pendingRestoreTimeRef.current || playbackTimeRef.current);
    try {
      localStorage.setItem(PLAYBACK_STATE_KEY, JSON.stringify({
        track,
        queue: queueRef.current.slice(0, 200),
        currentTime: Math.max(0, Number(time) || 0),
      }));
    } catch {
      /* QuotaExceededError — playback must keep working */
    }
  };

  // Keep the refs used by the unload handlers in sync with React state.
  useEffect(() => {
    playbackTrackRef.current = currentTrack;
    playbackTimeRef.current = currentTime;
  }, [currentTrack, currentTime]);

  // Track switches are persisted immediately (before the next timeupdate).
  useEffect(() => {
    if (currentTrack) persistPlaybackState(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack]);

  // Flush the session when the page is hidden or closed.
  useEffect(() => {
    const flush = () => persistPlaybackState(true);
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pause all decorative CSS animation the moment the window is hidden.
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => root.classList.toggle('app-hidden', document.visibilityState === 'hidden');
    sync();
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('pagehide', sync);
    window.addEventListener('pageshow', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('pagehide', sync);
      window.removeEventListener('pageshow', sync);
      root.classList.remove('app-hidden');
    };
  }, []);

  const flash = (text: string, timeout = 4200) => {
    setCatalogStatus(text);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => setCatalogStatus(''), timeout);
  };

  // ---- Offline (IndexedDB) metadata ----
  const refreshOfflineMeta = async () => {
    try {
      const [meta, stats] = await Promise.all([getOfflineMetaMap(), getOfflineStats()]);
      setOfflineMeta(meta);
      setOfflineStats(stats);
    } catch (err) {
      console.warn('Offline meta refresh failed:', err);
    }
  };

  const toggleAutoOffline = (enabled: boolean) => {
    setAutoOfflineState(enabled);
    setAutoOffline(enabled);
    flash(enabled ? 'Новые лайки будут скачиваться офлайн' : 'Автоскачивание офлайн выключено', 2400);
  };

  const downloadOneOffline = async (track: Track) => {
    try {
      await downloadTrackForOffline(track, streamUrlFor(track));
      await refreshOfflineMeta();
      flash(`«${track.title}» доступен офлайн`, 2400);
    } catch (err) {
      console.warn('Offline download failed:', err);
      flash('Не удалось скачать трек офлайн', 3200);
    }
  };

  // Keep favorite records in sync, then refresh the offline counters.
  useEffect(() => {
    void syncFavoriteRecords(favorites)
      .then(() => refreshOfflineMeta())
      .catch((err) => console.warn('Offline sync failed:', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favorites]);

  // Cold-start maintenance: demote stale hot copies into the compressed archive.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void archiveStaleOfflineTracks()
        .then(() => refreshOfflineMeta())
        .catch((err) => console.warn('Offline archive failed:', err));
    }, 5000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One-time migration of the legacy id-only likes list into real favorite tracks.
  useEffect(() => {
    if (legacyLikesMigratedRef.current || !tracks.length) return;
    legacyLikesMigratedRef.current = true;
    const legacy = loadStringArray('openmusic_likes');
    if (!legacy.length) return;
    setFavorites(prev => {
      const ids = new Set(prev.map(t => t.id));
      const additions = legacy
        .map(id => tracks.find(t => t.id === id))
        .filter((t): t is Track => !!t && !ids.has(t.id));
      if (!additions.length) return prev;
      const next = [...prev, ...additions];
      saveFavorites(next);
      return next;
    });
    try { localStorage.removeItem('openmusic_likes'); } catch { /* ignore */ }
  }, [tracks]);

  // ---- Load session + settings ----
  useEffect(() => {
    const savedToken = localStorage.getItem('token');
    const savedUser = localStorage.getItem('user');
    if (savedToken && savedUser) {
      setToken(savedToken);
      try { setUser(JSON.parse(savedUser)); } catch { /* ignore */ }
    }

    const initialSettings = loadStoredSettings();
    settingsRef.current = initialSettings;
    setSettings(initialSettings);
    setApiBase(initialSettings.backendUrl);
    applyThemeToDocument(
      resolveTheme(initialSettings.themeId, initialSettings.customThemes),
      initialSettings.compactMode,
    );

    const eq = loadEqSettings();
    eqRef.current = eq;
    setEqSettings(eq);
    audioEngine.apply(eq);

    // Backend config is authoritative for S3/SMTP; design stays local for instant theme.
    if (!isNativeApp() || initialSettings.backendUrl) {
      void apiFetch('/api/settings', {}, 5000)
        .then((res) => res.ok ? res.json() : Promise.reject())
        .then((remote: Partial<AppSettings>) => {
          const current = settingsRef.current;
          const merged: AppSettings = {
            ...current,
            ...remote,
            accentColor: current.accentColor,
            compactMode: current.compactMode,
            themeId: current.themeId,
            customThemes: current.customThemes,
            backendUrl: current.backendUrl,
          };
          settingsRef.current = merged;
          setSettings(merged);
        })
        .catch(() => {});
    }

    const storedVolume = localStorage.getItem('openmusic_volume');
    const parsedVolume = storedVolume === null ? 1 : Number(storedVolume);
    const initialVolume = Number.isFinite(parsedVolume) && parsedVolume >= 0 && parsedVolume <= 1
      ? parsedVolume
      : 1;
    setVolume(initialVolume);
    setIsMuted(initialVolume === 0);
    if (audioRef.current) audioRef.current.volume = initialVolume;

    void fetchTracks();
    void fetchPlaylists();
    void fetchCatalog('');

    return () => {
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    };
  }, []);

  // Keep CSS variables in sync whenever the selected theme changes.
  useEffect(() => {
    applyThemeToDocument(
      resolveTheme(settings.themeId, settings.customThemes),
      settings.compactMode,
    );
  }, [settings.themeId, settings.customThemes, settings.compactMode]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume;
      audioRef.current.muted = isMuted;
    }
  }, [volume, isMuted]);

  // Instant, synchronous client-side theme update — no network request.
  const applyDesign = (design: Partial<AppSettings>) => {
    const updated: AppSettings = { ...settingsRef.current, ...design };
    const theme = resolveTheme(updated.themeId, updated.customThemes);
    updated.accentColor = safeHex(theme.colors.accent, '#FFCC00');
    settingsRef.current = updated;
    setSettings(updated);

    // Paint first: a theme must apply even if localStorage is full (large
    // background images can exceed the quota).
    applyThemeToDocument(theme, updated.compactMode);
    try {
      localStorage.setItem('openmusic_settings', JSON.stringify(updated));
    } catch {
      flash('Тема применена, но не сохранилась: не хватает места в хранилище', 6000);
    }

    if (design.backendUrl !== undefined) {
      const base = setApiBase(updated.backendUrl);
      void fetchTracks();
      void fetchPlaylists();
      void fetchCatalog('');
      flash(base ? `Сервер: ${base}` : 'Сервер: адрес по умолчанию');
    }
  };

  const saveSettings = (next: Partial<AppSettings>) => applyDesign(next);

  // ---- API helpers ----
  const fetchTracks = async (): Promise<Track[]> => {
    try {
      const res = await apiFetch('/api/tracks');
      const data = await res.json();
      if (res.ok && Array.isArray(data)) {
        setTracks(data);
        cacheSet('library', data);
        return data;
      }
    } catch (err) {
      const cached = cacheGetValue<Track[]>('library');
      if (cached) setTracks(cached);
      console.warn('Failed to fetch tracks:', err);
      return cached || [];
    }
    return [];
  };

  const fetchPlaylists = async () => {
    try {
      const res = await apiFetch('/api/playlists');
      const data = await res.json();
      if (res.ok && Array.isArray(data)) {
        setPlaylists(data);
        cacheSet('playlists', data);
      }
    } catch (err) {
      const cached = cacheGetValue<Playlist[]>('playlists');
      if (cached) setPlaylists(cached);
      console.warn('Failed to fetch playlists:', err);
    }
  };

  const fetchCatalog = async (genre = '', limit = 40): Promise<Track[]> => {
    setCatalogLoading(true);
    try {
      const result = await loadCatalog({
        limit,
        genre: genre || undefined,
        cacheKey: `catalog:${genre || 'trending'}:${limit}`,
      });
      setCatalog(result.tracks);
      setCatalogSource(result.source);
      if (result.source === 'cache' && result.tracks.length) {
        flash('Нет сети — показываем офлайн-кэш каталога', 5000);
      }
      return result.tracks;
    } finally {
      setCatalogLoading(false);
    }
  };

  // Search across the live metadata catalog from the Search/Collections tab.
  useEffect(() => {
    const query = searchQuery.trim();
    if (currentTab !== 'search' || query.length < 2) {
      setSearchResults([]);
      setSearchLoading(false);
      // Empty query: fall back to the popular/trending catalog, never an error.
      if (currentTab === 'search' && !query && !trendingWarmRef.current) {
        trendingWarmRef.current = true;
        void fetchCatalog('');
      }
      return;
    }

    // Every keystroke invalidates the previous request so a slow, stale
    // response can never overwrite fresh results.
    const requestId = ++searchRequestIdRef.current;
    setSearchLoading(true);

    const timer = window.setTimeout(async () => {
      if (requestId !== searchRequestIdRef.current) return;
      try {
        const result = await searchCatalogCached(query, 40);
        if (requestId !== searchRequestIdRef.current) return;
        // Lyrics matches (cached locally or returned by the backend) must always
        // survive, even when the metadata catalog yields no tracks.
        const lyricsHits = result.tracks.filter((t) => (t as Track & { lyricsMatch?: boolean }).lyricsMatch);
        const catalogHits = result.tracks.filter((t) => !(t as Track & { lyricsMatch?: boolean }).lyricsMatch);
        setSearchResults([...lyricsHits, ...catalogHits]);
        if (result.source === 'cache') flash('Результаты поиска из офлайн-кэша');
      } catch (err) {
        if (requestId !== searchRequestIdRef.current) return;
        console.error('Catalog search failed:', err);
        setSearchResults([]);
      } finally {
        if (requestId === searchRequestIdRef.current) setSearchLoading(false);
      }
    }, 180);

    return () => window.clearTimeout(timer);
  }, [currentTab, searchQuery]);

  const handleLogout = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setToken(null);
    setUser(null);
  };

  const streamUrlFor = (track: Track): string => {
    const flags = track as Track & { hasAudio?: boolean; streamReady?: boolean };
    const noLocalAudio = flags.hasAudio === false
      || flags.streamReady === false
      || (track.source === 'import' && !track.s3Key);
    return isStreamTrack(track) || noLocalAudio
      ? getStreamPlayUrl(track)
      : localStreamUrl(track);
  };

  /** Hard-stop the element so a late response can never be heard over a new track. */
  const resetAudioElement = () => {
    const audio = audioRef.current;
    if (!audio) return;
    try {
      audio.pause();
    } catch {
      /* ignore */
    }
    try {
      audio.removeAttribute('src');
      audio.load();
      audio.currentTime = 0;
    } catch {
      /* ignore */
    }
  };

  const prefetchStream = (track?: Track | null) => {
    if (!track) return;
    if (isStreamTrack(track)) {
      // Warm the S3 cache through the dedicated endpoint; the stream URL is
      // then served from disk on the actual Play.
      const key = `stream:${track.artist}:${track.title}`;
      if (prefetchedStreamsRef.current.has(key)) return;
      prefetchedStreamsRef.current.add(key);
      void prefetchStreamTrack(track);
      return;
    }
    const url = streamUrlFor(track);
    if (!url || prefetchedStreamsRef.current.has(url)) return;
    prefetchedStreamsRef.current.add(url);
    // Warm the HTTP cache with a throwaway Audio element. The playback element
    // (audioRef) must never be touched here: a late prefetch response used to
    // be able to replace the source of the track that is already playing.
    try {
      const preloader = new Audio();
      preloader.preload = 'auto';
      preloader.muted = true;
      preloader.crossOrigin = 'anonymous';
      preloader.src = url;
      preloader.load();
      window.setTimeout(() => {
        try {
          preloader.pause();
          preloader.removeAttribute('src');
          preloader.load();
        } catch {
          /* ignore */
        }
      }, 20000);
    } catch {
      prefetchedStreamsRef.current.delete(url);
    }
  };

  const prefetchNextInQueue = (track: Track, queue?: Track[]) => {
    const list = queueRef.current.length ? queueRef.current : (queue || []);
    if (!list.length) return;
    const index = list.findIndex((item) => item.id === track.id);
    const upcoming = index >= 0 ? list[index + 1] : list[0];
    if (!upcoming || upcoming.id === track.id) return;
    prefetchStream(upcoming);
  };

  const ensureAudioGraph = () => {
    const audio = audioRef.current;
    if (!audio) return;
    try {
      if (!audioEngine.available) {
        const ok = audioEngine.connect(audio);
        if (ok) {
          audioEngine.apply(eqRef.current);
          setAnalyser(audioEngine.getAnalyser());
        }
      } else {
        audioEngine.apply(eqRef.current);
        void audioEngine.resume();
      }
    } catch (err) {
      console.warn('Audio graph init failed:', err);
    }
  };

  // ---- Crossfade / DJ transition graph ----
  // The outgoing element is already owned by audioEngine, so its analyser
  // output is re-routed through a highpass + gain. The incoming track gets its
  // own hidden <audio> element -> MediaElementSource -> highpass -> gain chain.
  const ensureTransitionGraph = (): boolean => {
    ensureAudioGraph();
    const ctx = audioEngine.getContext();
    const analyser = audioEngine.getAnalyser();
    if (!ctx || !analyser) return false;

    if (!outgoingGainRef.current) {
      try {
        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 20;
        highpass.Q.value = 0.7;
        const gain = ctx.createGain();
        gain.gain.value = 1;
        analyser.disconnect();
        analyser.connect(highpass);
        highpass.connect(gain);
        gain.connect(ctx.destination);
        outgoingHighpassRef.current = highpass;
        outgoingGainRef.current = gain;
      } catch (err) {
        console.warn('Crossfade outgoing graph failed:', err);
        return false;
      }
    }

    const next = nextAudioRef.current;
    if (next && !incomingSourceRef.current) {
      try {
        const source = ctx.createMediaElementSource(next);
        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 20;
        highpass.Q.value = 0.7;
        const gain = ctx.createGain();
        gain.gain.value = 0;
        source.connect(highpass);
        highpass.connect(gain);
        gain.connect(ctx.destination);
        incomingSourceRef.current = source;
        incomingHighpassRef.current = highpass;
        incomingGainRef.current = gain;
      } catch (err) {
        console.warn('Crossfade incoming graph failed:', err);
        return false;
      }
    }
    return !!outgoingGainRef.current;
  };

  const resetTransitionNodes = () => {
    if (outgoingGainRef.current) outgoingGainRef.current.gain.value = 1;
    if (incomingGainRef.current) incomingGainRef.current.gain.value = 0;
    if (outgoingHighpassRef.current) outgoingHighpassRef.current.frequency.value = 20;
    if (incomingHighpassRef.current) incomingHighpassRef.current.frequency.value = 20;
  };

  const cancelCrossfade = () => {
    const cf = crossfadeRef.current;
    if (cf.raf) window.cancelAnimationFrame(cf.raf);
    cf.raf = 0;
    cf.active = false;
    cf.trackId = '';
    const next = nextAudioRef.current;
    if (next) {
      try {
        next.pause();
        next.removeAttribute('src');
        next.load();
        next.playbackRate = 1;
        next.volume = 1;
      } catch {
        /* ignore */
      }
    }
    resetTransitionNodes();
    if (audioRef.current) audioRef.current.volume = volume;
  };

  // ---- Play a track that already lives in S3 ----
  const playResolvedTrack = async (track: Track, queue?: Track[], requestId?: number) => {
    restoringPlaybackRef.current = false;
    if (requestId !== undefined && requestId !== playRequestIdRef.current) return;
    const audio = audioRef.current;
    if (queue) queueRef.current = queue;
    streamFallbackRef.current = false;

    // Synchronously (before any await) kill the previous stream: otherwise a
    // slow resolve for the old track can overwrite audioRef while the new
    // track's title is already shown.
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        audio.currentTime = 0;
      } catch {
        /* ignore */
      }
    }
    setCurrentTrack(track);
    setIsPlaying(true);
    setCurrentTime(0);
    setDuration(track.duration && track.duration > 0 ? track.duration : 0);

    if (!audio) return;
    ensureAudioGraph();
    // A personal track EQ wins over the global profile. The lookup is async-
    // cheap (localStorage) and is re-applied every time the song starts.
    const personalEq = loadTrackEqFor(track);
    audioEngine.apply(personalEq || eqRef.current);

    // An offline copy (hot blob or unpacked archive) always wins over network.
    const offlineUrl = await resolveOfflinePlaybackUrl(track).catch(() => null);
    if (requestId !== undefined && requestId !== playRequestIdRef.current) return;
    let src = streamUrlFor(track);
    if (offlineUrl) {
      if (offlineUrl.startsWith('blob:') && offlineUrl !== offlineUrlRef.current) {
        if (offlineUrlRef.current) URL.revokeObjectURL(offlineUrlRef.current);
        offlineUrlRef.current = offlineUrl;
      }
      src = offlineUrl;
      if (offlineMeta.get(track.id)?.offlineStatus === 'archived') {
        flash('Распаковка из офлайн-архива...', 2600);
      }
    } else if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setIsPlaying(false);
      flash('Нет сети. Трек не скачан в офлайн', 4000);
      return;
    }
    audio.crossOrigin = 'anonymous';
    audio.src = src;
    audio.load();
    audio.play().catch((err) => {
      if (requestId !== undefined && requestId !== playRequestIdRef.current) return;
      console.error('Playback error:', err);
      // A cold start can lose the transient user activation while yt-dlp is
      // still working. Retry as soon as the media can play, then let the
      // explicit Play button (a fresh gesture) finish the job.
      const retry = () => {
        if (requestId !== undefined && requestId !== playRequestIdRef.current) return;
        audio.play().catch(() => {
          setIsPlaying(false);
          flash('Нажмите Play ещё раз, чтобы начать воспроизведение', 4500);
        });
      };
      audio.addEventListener('canplay', retry, { once: true });
    });

    prefetchLyrics(track);

    // Warm the next queue item a few seconds after the current track starts.
    // This used to happen only at the 75% mark in `handleTimeUpdate`, which was
    // too late for slow yt-dlp resolves. The guard prevents duplicate timers.
    if (prefetchProgressGuardRef.current !== track.id) {
      prefetchProgressGuardRef.current = track.id;
      const scheduleId = requestId ?? playRequestIdRef.current;
      window.setTimeout(() => {
        if (scheduleId !== playRequestIdRef.current) return;
        prefetchNextInQueue(track);
      }, 3000);
    }
  };

  const playTrack = (track: Track, queue?: Track[], keepWave = false) => {
    cancelCrossfade();
    // First line of every switch: physically stop the old stream before any
    // network work can race with the new track.
    resetAudioElement();
    if (!keepWave) isWaveModeRef.current = false;

    if (audioErrorTimerRef.current !== null) {
      window.clearTimeout(audioErrorTimerRef.current);
      audioErrorTimerRef.current = null;
    }

    playRequestIdRef.current += 1;
    const requestId = playRequestIdRef.current;
    playAbortRef.current?.abort();
    const controller = new AbortController();
    playAbortRef.current = controller;

    // Warm the lyrics cache immediately, even while yt-dlp is still resolving
    // the stream in the background.
    prefetchLyrics(track);

    queueRef.current = queue || queueRef.current;
    void playResolvedTrack(track, queue, requestId);
  };

  const togglePlay = () => {
    restoringPlaybackRef.current = false;
    if (!currentTrack) {
      const list = catalog.length ? catalog : tracks;
      if (list.length > 0) playTrack(list[0], list);
      return;
    }
    if (isPlaying) {
      audioRef.current?.pause();
      setIsPlaying(false);
    } else {
      ensureAudioGraph();
      audioRef.current?.play().catch(() => setIsPlaying(false));
      setIsPlaying(true);
    }
  };

  // Wave mode keeps playing: once only a few tracks are left in the queue,
  // quietly fetch the next portion. The refs guard against parallel requests
  // and against retry storms when the backend returns nothing.
  const maybeExtendWave = async () => {
    if (!isWaveModeRef.current || waveLoadingRef.current || !currentTrack) return;
    const list = queueRef.current;
    const currentIndex = list.findIndex(t => t.id === currentTrack.id);
    if (currentIndex === -1) return;
    const remaining = list.length - 1 - currentIndex;
    if (remaining > 4) return;
    if (Date.now() - waveExtendGuardRef.current < 15000) return;
    waveExtendGuardRef.current = Date.now();
    waveLoadingRef.current = true;
    try {
      const profile = loadTasteProfile();
      const seedArtists = profile.seedArtists.length
        ? profile.seedArtists
        : (currentTrack.artist ? [currentTrack.artist] : []);
      const seedGenres = profile.seedGenres.length
        ? profile.seedGenres
        : (currentTrack.genre ? [currentTrack.genre] : []);
      const excludeIds = Array.from(new Set([
        ...profile.excludeIds,
        ...list.map(t => t.id),
      ])).slice(-100);
      const tracks = await fetchWave({ ...profile, seedArtists, seedGenres, excludeIds }, 30);
      const queued = new Set(queueRef.current.map(t => t.id));
      const additions = tracks.filter(t => !queued.has(t.id) && !dislikes.includes(t.id));
      if (additions.length) queueRef.current = [...queueRef.current, ...additions];
    } catch (err) {
      console.warn('Wave extension failed:', err);
    } finally {
      waveLoadingRef.current = false;
    }
  };

  // Throttle progress updates to ~6.7 Hz: `timeupdate` fires far more often
  // than the UI can meaningfully show and re-renders the whole page each time.
  const lastTimeUpdateRef = useRef(0);

  // Padded outros: after 80% of the track, 3.5 s of uninterrupted silence in
  // the last 45 s means the song is over and the next track should start.
  const silenceTrackRef = useRef<string | null>(null);
  const silenceStartRef = useRef<number | null>(null);
  const silenceSamplesRef = useRef<Float32Array<ArrayBuffer> | null>(null);
  const silenceHeardRef = useRef(false);
  const maybeSkipSilentEnding = (
    audio: HTMLAudioElement,
    time: number,
    total: number
  ) => {
    if (!currentTrack || total <= 0) return;
    if (silenceTrackRef.current !== currentTrack.id) {
      silenceTrackRef.current = currentTrack.id;
      silenceStartRef.current = null;
      silenceHeardRef.current = false;
    }

    const inOutro = time / total > 0.8 && total - time <= 45;
    if (
      !inOutro
      || !analyser
      || audio.paused
      || audio.seeking
      || audio.muted
      || audio.volume === 0
    ) {
      silenceStartRef.current = null;
      return;
    }

    let rms = 0;
    try {
      let samples = silenceSamplesRef.current;
      if (!samples || samples.length !== analyser.fftSize) {
        samples = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
        silenceSamplesRef.current = samples;
      }
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
      rms = Math.sqrt(sum / samples.length);
    } catch {
      silenceStartRef.current = null;
      return;
    }

    if (rms >= 0.015) {
      // Only trust the analyser once it has actually produced signal:
      // a CORS-tainted or suspended graph reports permanent zeros.
      silenceHeardRef.current = true;
      silenceStartRef.current = null;
      return;
    }
    if (!silenceHeardRef.current) return;

    const now = performance.now();
    if (silenceStartRef.current === null) {
      silenceStartRef.current = now;
      return;
    }
    if (now - silenceStartRef.current >= 3500) {
      silenceStartRef.current = null;
      silenceHeardRef.current = false;
      silenceTrackRef.current = null;
      nextTrack();
    }
  };

  const handleTimeUpdate = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const now = performance.now();
    if (now - lastTimeUpdateRef.current < 150) return;
    lastTimeUpdateRef.current = now;
    const time = audio.currentTime;
    setCurrentTime(time);
    // Persist the live position at most once every ~2.5s.
    persistPlaybackState();

    const total = duration > 0 ? duration : audio.duration;
    maybeSkipSilentEnding(audio, time, total);
    if (currentTrack && settingsRef.current.transitionMode !== 'off') {
      maybeStartCrossfade(currentTrack, time, total);
    }
    if (currentTrack && total > 0 && time / total >= 0.7
      && !tasteSeedSavedRef.current.has(currentTrack.id)) {
      tasteSeedSavedRef.current.add(currentTrack.id);
      addTasteSeed(currentTrack);
    }

    void maybeExtendWave();
  };

  const handleAudioError = () => {
    const audio = audioRef.current;
    if (!audio || !currentTrack) return;
    if (restoringPlaybackRef.current) return;
    const currentSrc = audio.getAttribute('src') || '';
    if (!currentSrc) return;
    if (audio.error?.code === 1) return;

    const requestId = playRequestIdRef.current;

    // The primary /api/tracks/:id/stream copy failed: retry the same track
    // through the live yt-dlp search endpoint instead of skipping it.
    if (
      !streamFallbackRef.current &&
      !isStreamTrack(currentTrack) &&
      /\/api\/tracks\/[^/]+\/stream/.test(currentSrc) &&
      currentTrack.artist &&
      currentTrack.title
    ) {
      streamFallbackRef.current = true;
      if (audioErrorTimerRef.current !== null) {
        window.clearTimeout(audioErrorTimerRef.current);
        audioErrorTimerRef.current = null;
      }
      flash('Поток недоступен, ищем другой источник...', 4000);
      setCurrentTime(0);
      setDuration(currentTrack.duration && currentTrack.duration > 0 ? currentTrack.duration : 0);
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        audio.crossOrigin = 'anonymous';
        audio.src = getStreamPlayUrl(currentTrack);
        audio.load();
        setIsPlaying(true);
        audio.play().catch(() => {
          if (requestId !== playRequestIdRef.current) return;
          setIsPlaying(false);
        });
      } catch (err) {
        console.warn('Stream fallback failed:', err);
        setIsPlaying(false);
      }
      return;
    }

    flash('Ошибка загрузки потока трека', 5000);
    setIsPlaying(false);

    // Live-stream fallback already failed (or this was a stream-only track):
    // stop here instead of silently skipping through the whole playlist.
    if (streamFallbackRef.current || isStreamTrack(currentTrack)) return;

    if (consecutiveErrorsRef.current > 0) {
      if (audioErrorTimerRef.current !== null) {
        window.clearTimeout(audioErrorTimerRef.current);
        audioErrorTimerRef.current = null;
      }
      return;
    }

    consecutiveErrorsRef.current += 1;

    audioErrorTimerRef.current = window.setTimeout(() => {
      audioErrorTimerRef.current = null;
      if (requestId !== playRequestIdRef.current) return;
      nextTrack();
    }, 2500);
  };

  // Real duration becomes available only after metadata is loaded. Keep both
  // the player and the track list in sync, and persist it for imported files.
  const handleDurationLoaded = () => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;

    const realDuration = Math.round(audio.duration);
    setDuration(realDuration);

    const trackId = currentTrack?.id;
    if (!trackId) return;

    const patchDuration = (list: Track[]) =>
      list.map(t => t.id === trackId ? { ...t, duration: realDuration } : t);

    setCurrentTrack(prev => prev?.id === trackId ? { ...prev, duration: realDuration } : prev);
    setTracks(patchDuration);
    setCatalog(patchDuration);
    setSearchResults(patchDuration);

    const isPersistedFile = String(currentTrack?.s3Key || '').startsWith('tracks/');
    const isOwnTrack = currentTrack?.userId === 'system'
      || currentTrack?.userId === user?.id
      || currentTrack?.source === 'catalog';
    if (!token || !isPersistedFile || !isOwnTrack || durationSavedRef.current.has(trackId)) return;

    durationSavedRef.current.add(trackId);
    void apiFetch(`/api/tracks/${encodeURIComponent(trackId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ duration: realDuration }),
    }).catch(() => {
      durationSavedRef.current.delete(trackId);
    });
  };

  const seekTo = (time: number) => {
    setCurrentTime(time);
    if (audioRef.current) audioRef.current.currentTime = time;
  };

  // ---- Restore the persisted playback session once on mount (no autoplay) ----
  useEffect(() => {
    if (playbackRestoredRef.current) return;
    playbackRestoredRef.current = true;

    let saved: { track?: Track; queue?: Track[]; currentTime?: number } | null;
    try {
      const raw = localStorage.getItem(PLAYBACK_STATE_KEY);
      saved = raw ? (JSON.parse(raw) as typeof saved) : null;
    } catch {
      saved = null;
    }

    const track = saved?.track;
    if (!track) return;

    const savedTime = Math.max(0, Number(saved?.currentTime) || 0);
    if (Array.isArray(saved?.queue)) queueRef.current = saved.queue;

    setCurrentTrack(track);
    setCurrentTime(savedTime);
    if (track.duration && track.duration > 0) setDuration(track.duration);
    setIsPlaying(false);

    restoringPlaybackRef.current = true;
    pendingRestoreTimeRef.current = savedTime;

    const audio = audioRef.current;
    if (!audio) return;

    const handleRestoredMetadata = () => {
      if (playRequestIdRef.current !== 0 || pendingRestoreTimeRef.current <= 0) return;
      const target = pendingRestoreTimeRef.current;
      audio.currentTime = Math.min(target, audio.duration || target);
      setCurrentTime(audio.currentTime);
      pendingRestoreTimeRef.current = 0;
      restoringPlaybackRef.current = false;
    };

    audio.addEventListener('loadedmetadata', handleRestoredMetadata);
    audio.src = streamUrlFor(track);
    audio.load();
    return () => audio.removeEventListener('loadedmetadata', handleRestoredMetadata);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    seekTo(parseFloat(e.target.value));
  };

  const setVolumeValue = (vol: number) => {
    setVolume(vol);
    setIsMuted(vol === 0);
    localStorage.setItem('openmusic_volume', String(vol));
    if (audioRef.current) {
      audioRef.current.volume = vol;
      audioRef.current.muted = vol === 0;
    }
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setVolumeValue(parseFloat(e.target.value));
  };

  const getQueue = (): Track[] => {
    if (activePlaylist) return tracks.filter(t => activePlaylist.trackIds.includes(t.id));
    if (currentTab === 'favorites') return favorites;
    if (currentTrack && currentTrack.source === 'catalog' && catalog.length) return catalog;
    if (currentTab === 'search') {
      const local = tracks.filter(t => t.title.toLowerCase().includes(searchQuery.toLowerCase()));
      return [...local, ...searchResults];
    }
    if (currentTab === 'catalog') return catalog;
    return tracks;
  };

  const nextTrack = () => {
    if (!currentTrack) return;
    setNowDir('next');
    const audio = audioRef.current;
    const position = audio ? audio.currentTime : currentTime;
    const total = audio && Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : duration;
    const finished = !!audio?.ended || (total > 0 && position >= total - 0.5);
    if (position < 15 && !finished) recordTasteSkip(currentTrack);
    const list = queueRef.current.length ? queueRef.current : getQueue();
    if (!list.length) return;
    const currentIndex = list.findIndex(t => t.id === currentTrack.id);
    const next = currentIndex !== -1 && currentIndex < list.length - 1
      ? list[currentIndex + 1]
      : list[0];
    playTrack(next, list, true);
  };

  /** Promote the already-playing aux element to the main player. */
  const completeCrossfade = (next: Track, list: Track[], src: string) => {
    const cf = crossfadeRef.current;
    const nextEl = nextAudioRef.current;
    const switchAt = nextEl && Number.isFinite(nextEl.currentTime) ? nextEl.currentTime : 0;
    cf.active = false;
    if (cf.raf) window.cancelAnimationFrame(cf.raf);
    cf.raf = 0;
    cf.trackId = '';
    queueRef.current = list;
    setCurrentTrack(next);
    setCurrentTime(switchAt);
    setDuration(
      next.duration && next.duration > 0 ? next.duration : nextEl?.duration || 0
    );
    setIsPlaying(true);
    resetTransitionNodes();

    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
      } catch {
        /* ignore */
      }
      audio.crossOrigin = 'anonymous';
      audio.src = src;
      const promote = () => {
        try {
          if (switchAt > 0) {
            audio.currentTime = Math.min(switchAt, audio.duration || switchAt);
          }
        } catch {
          /* ignore */
        }
        audio.play().catch(() => setIsPlaying(false));
      };
      audio.addEventListener('loadedmetadata', promote, { once: true });
      audio.load();
    }

    if (nextEl) {
      try {
        nextEl.pause();
        nextEl.removeAttribute('src');
        nextEl.load();
        nextEl.playbackRate = 1;
        nextEl.volume = 1;
      } catch {
        /* ignore */
      }
    }

    prefetchLyrics(next);
    prefetchNextInQueue(next, list);
  };

  /** N seconds before the end: start the next queue item on the aux element. */
  const maybeStartCrossfade = (track: Track, time: number, total: number) => {
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(time)) return;
    const cf = crossfadeRef.current;
    if (cf.active || cf.trackId === track.id) return;
    if (restoringPlaybackRef.current || !isPlaying) return;
    const mode = settingsRef.current.transitionMode;
    if (mode === 'off') return;
    const configured = Math.min(10, Math.max(2, settingsRef.current.transitionDuration || 5));
    const remaining = total - time;
    if (remaining <= 0.25 || remaining > configured) return;
    cf.trackId = track.id;

    const list = queueRef.current.length ? queueRef.current : getQueue();
    if (!list.length) return;
    const index = list.findIndex((item) => item.id === track.id);
    const next = index !== -1 && index < list.length - 1 ? list[index + 1] : list[0];
    if (!next || next.id === track.id) return;

    const nextEl = nextAudioRef.current;
    const audio = audioRef.current;
    if (!nextEl || !audio) return;
    // Builds GainNode/highpass chains when Web Audio is available; otherwise
    // the fade still works through the elements' volume property.
    ensureTransitionGraph();

    const src = streamUrlFor(next);
    if (!src) return;

    // DJ mode: nudge the incoming tempo within ±4% when the durations are
    // close — a lightweight proxy for matching tempo without a BPM analyser.
    let rate = 1;
    if (mode === 'dj' && total > 30 && next.duration && next.duration > 30) {
      const ratio = total / next.duration;
      if (ratio >= 0.92 && ratio <= 1.08) rate = Math.min(1.04, Math.max(0.96, ratio));
    }

    nextEl.crossOrigin = 'anonymous';
    nextEl.src = src;
    nextEl.volume = 1;
    nextEl.playbackRate = rate;
    nextEl.load();

    const fadeSeconds = Math.max(0.8, Math.min(configured, remaining));
    const originalVolume = audio.volume;
    if (incomingGainRef.current) incomingGainRef.current.gain.value = 0;
    if (outgoingGainRef.current) outgoingGainRef.current.gain.value = 1;
    if (incomingHighpassRef.current) incomingHighpassRef.current.frequency.value = 20;
    if (outgoingHighpassRef.current) outgoingHighpassRef.current.frequency.value = 20;

    const beginFade = () => {
      if (crossfadeRef.current.trackId !== track.id) return;
      cf.active = true;
      const startedAt = performance.now();
      const durationMs = fadeSeconds * 1000;
      const step = () => {
        if (!cf.active) return;
        const progress = Math.min(1, (performance.now() - startedAt) / durationMs);
        // Equal-power crossfade: cos/sin keeps perceived loudness constant.
        const outgoing = Math.cos((progress * Math.PI) / 2);
        const incoming = Math.sin((progress * Math.PI) / 2);
        if (outgoingGainRef.current) {
          outgoingGainRef.current.gain.value = outgoing;
        } else {
          audio.volume = originalVolume * outgoing;
        }
        if (incomingGainRef.current) {
          incomingGainRef.current.gain.value = incoming;
        } else {
          nextEl.volume = incoming;
        }
        if (mode === 'dj') {
          // Bass swap: outgoing lows disappear while the incoming filter opens.
          if (outgoingHighpassRef.current) {
            outgoingHighpassRef.current.frequency.value = 20 + 230 * progress;
          }
          if (incomingHighpassRef.current) {
            incomingHighpassRef.current.frequency.value = 250 - 230 * progress;
          }
        }
        if (progress < 1) {
          cf.raf = window.requestAnimationFrame(step);
        } else {
          cf.raf = 0;
          completeCrossfade(next, list, src);
        }
      };
      cf.raf = window.requestAnimationFrame(step);
    };

    nextEl.play().then(beginFade).catch(() => {
      cf.trackId = '';
      resetTransitionNodes();
      nextEl.volume = 1;
    });
  };

  const prevTrack = () => {
    if (!currentTrack) return;
    setNowDir('prev');
    const list = queueRef.current.length ? queueRef.current : getQueue();
    if (!list.length) return;
    const currentIndex = list.findIndex(t => t.id === currentTrack.id);
    const prev = currentIndex > 0 ? list[currentIndex - 1] : list[list.length - 1];
    playTrack(prev, list, true);
  };

  const toggleTrackLike = (track: Track) => {
    const liked = likes.includes(track.id);
    const next = toggleFavoriteTrack(track);
    setFavorites(next);
    saveFavorites(next);
    if (liked) {
      removeTasteSeed(track, next);
    } else {
      addTasteSeed(track);
      if (autoOffline) {
        // Background download: the UI updates once the blob lands in IndexedDB.
        void downloadTrackForOffline(track, streamUrlFor(track))
          .then(() => refreshOfflineMeta())
          .catch((err) => console.warn('Auto offline download failed:', err));
      }
    }
    flash(liked ? 'Убрано из любимых' : `«${track.title}» в любимых`, 2200);
  };

  const dislikeTrackById = (track: Track) => {
    const next = dislikes.includes(track.id) ? dislikes : [...dislikes, track.id];
    setDislikes(next);
    persistArray('openmusic_dislikes', next);
    flash(`«${track.title}» больше не попадётся в волне`, 2400);
    if (currentTrack?.id === track.id) nextTrack();
  };

  const toggleLike = () => {
    if (currentTrack) toggleTrackLike(currentTrack);
  };

  const dislikeTrack = () => {
    if (currentTrack) dislikeTrackById(currentTrack);
  };

  const toggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    if (audioRef.current) audioRef.current.muted = next;
  };

  const updateEq = (next: EqSettings) => {
    setEqSettings(next);
    eqRef.current = next;
    saveEqSettings(next);
    // Keep the active personal profile untouched; only the global fallback changes.
    const personal = currentTrack ? loadTrackEqFor(currentTrack) : null;
    audioEngine.apply(personal || next);
  };

  const applyTrackEq = (track: Track, settings: EqSettings | null) => {
    if (settings) {
      saveTrackEqFor(track, settings);
      if (currentTrack?.id === track.id) audioEngine.apply(settings);
      return;
    }
    clearTrackEqFor(track);
    if (currentTrack?.id === track.id) audioEngine.apply(eqRef.current);
  };

  const openTrackSettings = (track: Track) => setTrackSettingsTrack(track);

  const startWave = async (moodId?: string, genre?: string) => {
    const selected = moodId || mood;
    if (selected) setMood(selected);
    if (genre) setActiveGenre(genre);
    const moodLabel = MOODS.find(item => item.id === selected)?.label || genre || 'Моя волна';

    // Personal taste first: the backend builds a wave from saved artists/genres.
    try {
      const tracks = await fetchWave(loadTasteProfile());
      const fresh = tracks.filter((track) => !dislikes.includes(track.id));
      if (fresh.length) {
        isWaveModeRef.current = true;
        playTrack(fresh[0], fresh, true);
        flash(`Волна запущена · ${moodLabel}`, 3200);
        return;
      }
    } catch (err) {
      console.warn('Taste wave failed, falling back to catalog:', err);
    }

    // Fallback: the legacy catalog pool (e.g. first launch without seeds).
    let pool = catalog;
    if (genre) {
      pool = await fetchCatalog(genre, 50);
    } else if (!pool.length) {
      pool = await fetchCatalog('', 50);
    }
    const filtered = pool.filter((track) => !dislikes.includes(track.id));
    const queue = shuffle(filtered.length ? filtered : pool);
    if (!queue.length) {
      isWaveModeRef.current = false;
      flash('Не удалось собрать волну — проверьте подключение или адрес сервера', 5000);
      return;
    }
    addTasteSeed(queue[0]);
    isWaveModeRef.current = true;
    playTrack(queue[0], queue, true);
    flash(`Волна запущена · ${moodLabel}`, 3200);
  };

  const startFavoritesWave = async () => {
    if (!favorites.length) {
      flash('Добавьте треки в любимое, чтобы запустить волну', 3200);
      return;
    }
    const base = loadTasteProfile();
    const favoriteArtists = favorites.map(t => t.artist).filter(Boolean);
    const favoriteGenres = favorites.map(t => t.genre).filter((g): g is string => !!g);
    const profile = {
      ...base,
      seedArtists: Array.from(new Set([...favoriteArtists, ...base.seedArtists])).slice(0, 12),
      seedGenres: Array.from(new Set([...favoriteGenres, ...base.seedGenres])).slice(0, 12),
      excludeIds: Array.from(new Set([...base.excludeIds, ...favorites.map(t => t.id)])).slice(-400),
    };
    try {
      const tracks = await fetchWave(profile, 40);
      const fresh = tracks.filter(t => !dislikes.includes(t.id) && !likes.includes(t.id));
      if (fresh.length) {
        isWaveModeRef.current = true;
        playTrack(fresh[0], fresh, true);
        flash(`Волна по любимому · ${fresh.length} треков`, 3200);
        return;
      }
    } catch (err) {
      console.warn('Favorites wave failed:', err);
    }
    const fallback = shuffle(favorites.filter(t => !dislikes.includes(t.id)));
    if (!fallback.length) {
      flash('Не удалось собрать волну по любимому', 4000);
      return;
    }
    isWaveModeRef.current = true;
    playTrack(fallback[0], fallback, true);
    flash('Волна по любимому · любимые треки', 3200);
  };

  const handleGenre = (genre: string) => {
    setActiveGenre(genre);
    void fetchCatalog(genre, 50);
    if (!genre) setMood('energetic');
  };

  const deletePlaylist = async (id: string) => {
    if (!token) return;
    try {
      const res = await apiFetch(`/api/playlists/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        void fetchPlaylists();
        if (activePlaylist?.id === id) setActivePlaylist(null);
      }
    } catch (err) {
      console.error('Failed to delete playlist:', err);
    }
  };

  const saveCatalogTrack = async (track: Track): Promise<string | null> => {
    if (!token) {
      setIsAuthOpen(true);
      return null;
    }
    const key = track.id;
    if (savedCatalogIds[key]) {
      addTasteSeed(track);
      return savedCatalogIds[key];
    }
    if (String(track.s3Key || '').startsWith('tracks/')) {
      addTasteSeed(track);
      setSavedCatalogIds(prev => ({ ...prev, [key]: track.id }));
      return track.id;
    }

    setSavingIds(prev => [...prev, key]);
    try {
      const saved = await saveStreamTrack(track);
      addTasteSeed(track);
      const replace = (list: Track[]) => list.map(item => item.id === track.id ? saved : item);
      setCatalog(replace);
      setSearchResults(replace);
      setTracks(prev => prev.some(item => item.id === saved.id) ? replace(prev) : [...prev, saved]);
      setSavedCatalogIds(prev => ({ ...prev, [key]: saved.id }));
      flash(`«${track.title}» сохранён в S3-облаке`, 4500);
      await fetchTracks();
      return saved.id;
    } catch (err: any) {
      flash(err.message || 'Не удалось сохранить трек');
      return null;
    } finally {
      setSavingIds(prev => prev.filter(value => value !== key));
    }
  };

  const addCatalogToPlaylist = async (track: Track) => {
    const localId = await saveCatalogTrack(track);
    if (!localId) return;

    try {
      const mine = playlists.find(pl => pl.userId === user?.id);
      if (mine) {
        const trackIds = Array.from(new Set([...mine.trackIds, localId]));
        const res = await apiFetch(`/api/playlists/${mine.id}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ trackIds }),
        });
        if (!res.ok) throw new Error('Не удалось обновить плейлист');
        flash(`«${track.title}» добавлен в плейлист «${mine.title}»`);
      } else {
        const res = await apiFetch('/api/playlists', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ title: 'OpenMusic Mix', trackIds: [localId] }),
        });
        if (!res.ok) throw new Error('Не удалось создать плейлист');
        flash(`«${track.title}» добавлен в новый плейлист «OpenMusic Mix»`);
      }
      await fetchPlaylists();
    } catch (err: any) {
      flash(err.message || 'Не удалось добавить трек в плейлист');
    }
  };

  const searchNeedle = searchQuery.toLowerCase();

  const filteredTracks = useMemo(() => tracks.filter(t =>
    t.title.toLowerCase().includes(searchNeedle) ||
    t.artist.toLowerCase().includes(searchNeedle)
  ), [tracks, searchNeedle]);

  const displayTracks = useMemo(
    () => (activePlaylist
      ? tracks.filter(t => activePlaylist.trackIds.includes(t.id))
      : filteredTracks),
    [activePlaylist, tracks, filteredTracks]
  );

  const catalogQuery = searchQuery.trim().toLowerCase();
  const filteredCatalog = useMemo(() => catalog.filter(t =>
    !catalogQuery ||
    t.title.toLowerCase().includes(catalogQuery) ||
    t.artist.toLowerCase().includes(catalogQuery) ||
    String(t.genre || '').toLowerCase().includes(catalogQuery)
  ), [catalog, catalogQuery]);

  const displayList = useMemo(() => {
    if (currentTab === 'favorites') return favorites;
    if (currentTab === 'catalog') return filteredCatalog;
    if (currentTab === 'search') {
      return [
        ...filteredTracks,
        ...searchResults.filter(remote => !filteredTracks.some(local => local.id === remote.id)),
      ];
    }
    return displayTracks;
  }, [currentTab, favorites, filteredCatalog, filteredTracks, searchResults, displayTracks]);

  const formatTime = (secs: number) => {
    if (!isFinite(secs) || secs < 0) return '0:00';
    const mins = Math.floor(secs / 60);
    const remainingSecs = Math.floor(secs % 60);
    return `${mins}:${remainingSecs < 10 ? '0' : ''}${remainingSecs}`;
  };

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const volumePct = isMuted ? 0 : volume * 100;
  const isLiked = !!currentTrack && likes.includes(currentTrack.id);

  const rangeFill = (pct: number) =>
    `linear-gradient(90deg, var(--accent) 0%, var(--accent-2) ${pct}%, rgba(255,255,255,0.14) ${pct}%, rgba(255,255,255,0.14) 100%)`;

  const renderTrackRow = (track: Track, index: number, showCatalogActions = false) => {
    const isCurrent = currentTrack?.id === track.id;
    const isCatalog = track.source === 'catalog';
    const isSaving = savingIds.includes(track.id);
    const isFavorite = likes.includes(track.id);
    const offlineStatus = offlineMeta.get(track.id)?.offlineStatus || 'none';

    return (
      <div
        key={track.id}
        onClick={() => playTrack(track, displayList)}
        className={`track-row ${isCurrent ? 'is-active' : ''}`}
      >
        <div className="track-main">
          <div className="track-index">
            {isCurrent && isPlaying ? (
              <div className="eq">
                <span />
                <span />
                <span />
              </div>
            ) : (
              String(index + 1).padStart(2, '0')
            )}
          </div>
          <div className="track-cover-mini">
            {track.artwork ? <img src={track.artwork} alt="" loading="lazy" /> : <Music size={16} />}
          </div>
          <div className="track-info">
            <div className="track-title">
              {track.title}
              {(track as Track & { lyricsMatch?: boolean }).lyricsMatch && (
                <span className="lyrics-match-badge">по тексту</span>
              )}
            </div>
            <div className="track-artist">{track.artist}</div>
          </div>
        </div>

        <div className="track-actions">
          <span className="track-duration">{formatTime(track.duration || 0)}</span>
          {showCatalogActions && isCatalog && (
            <>
              <button
                onClick={(e) => { e.stopPropagation(); void saveCatalogTrack(track); }}
                className="track-action"
                disabled={isSaving || !!savedCatalogIds[track.id]}
                title="Сохранить аудио в S3-облако"
              >
                {isSaving ? <Loader2 size={15} className="spin" /> : <Download size={15} />}
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); void addCatalogToPlaylist(track); }}
                className="track-action"
                disabled={isSaving}
                title="Добавить в плейлист"
              >
                <Plus size={16} />
              </button>
            </>
          )}
          {offlineStatus === 'hot' ? (
            <span className="offline-badge is-hot" title="Скачано для офлайна">
              <CheckCircle2 size={15} />
            </span>
          ) : offlineStatus === 'archived' ? (
            <span className="offline-badge is-archived" title="В офлайн-архиве">
              <Archive size={15} />
            </span>
          ) : offlineStatus === 'downloading' ? (
            <span className="offline-badge is-downloading" title="Скачивается офлайн">
              <Loader2 size={15} className="spin" />
            </span>
          ) : !(showCatalogActions && isCatalog) ? (
            <button
              onClick={(e) => { e.stopPropagation(); void downloadOneOffline(track); }}
              className="track-action offline-download"
              title="Скачать для офлайна"
            >
              <Download size={15} />
            </button>
          ) : null}
          <button
            onClick={(e) => { e.stopPropagation(); toggleTrackLike(track); }}
            className={`track-action ${isFavorite ? 'is-liked' : ''}`}
            title={isFavorite ? 'Убрать из любимого' : 'Добавить в любимое'}
            aria-pressed={isFavorite}
          >
            <Heart size={16} fill={isFavorite ? 'currentColor' : 'none'} />
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); playTrack(track, displayList); }}
            className={`play-pill ${isCurrent && isPlaying ? 'is-playing' : ''}`}
            title={isCurrent && isPlaying ? 'Пауза' : 'Слушать'}
          >
            {isCurrent && isPlaying
              ? <Pause size={16} className="fill-current" />
              : <Play size={16} className="fill-current" />}
          </button>
        </div>
      </div>
    );
  };

  const pageTitle = activePlaylist
    ? activePlaylist.title
    : currentTab === 'search'
      ? 'Поиск'
      : currentTab === 'catalog'
        ? 'Подборки'
        : currentTab === 'playlists'
          ? 'Медиатека'
          : currentTab === 'favorites'
            ? 'Любимое'
            : 'Главная';
  const pageSub = activePlaylist
    ? `${activePlaylist.trackIds.length} треков в коллекции`
    : currentTab === 'playlists'
      ? 'Плейлисты и любимые коллекции'
      : currentTab === 'favorites'
        ? 'Треки, отмеченные сердечком · волна по вкусу'
        : currentTab === 'catalog'
        ? 'Чарты, жанры и умный кэш в S3'
        : currentTab === 'search'
          ? 'Поиск по библиотеке и открытому каталогу'
          : 'Моя волна · живой звук · S3 хранилище';

  const navTo = (tab: 'home' | 'search' | 'playlists' | 'favorites' | 'catalog') => {
    setCurrentTab(tab);
    setActivePlaylist(null);
    setIsMobileMenuOpen(false);
    if (tab === 'catalog' && !catalog.length) void fetchCatalog(activeGenre, 50);
  };

  /** Artist/wave quick picks: search the Russian storefront and show results. */
  const openArtist = (query: string) => {
    setSearchQuery(query);
    navTo('search');
  };

  return (
    <div className={`app ${settings.compactMode ? 'compact-mode' : ''}`}>
      {/* Theme background (custom image / GIF) + ambient aurora */}
      <div className="theme-backdrop" aria-hidden="true" />
      <div className="theme-dim" aria-hidden="true" />
      <div className="aurora" aria-hidden="true">
        <span className="b1" />
        <span className="b2" />
        <span className="b3" />
        <span className="b4" />
      </div>

      {/* Hidden Audio element */}
      <audio
        ref={audioRef}
        crossOrigin="anonymous"
        preload="metadata"
        playsInline
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleDurationLoaded}
        onDurationChange={handleDurationLoaded}
        onEnded={() => {
          if (!crossfadeRef.current.active) nextTrack();
        }}
        onError={handleAudioError}
        onPlay={() => setIsPlaying(true)}
        onPlaying={() => {
          consecutiveErrorsRef.current = 0;
          setIsPlaying(true);
        }}
        onPause={() => { setIsPlaying(false); persistPlaybackState(true); }}
      />
      {/* Second element used only by the crossfade / DJ transition engine */}
      <audio ref={nextAudioRef} crossOrigin="anonymous" preload="auto" playsInline />

      <div className="app-shell">
        {/* Sidebar (desktop) */}
        <aside className="sidebar glass">
          <div className="brand">
            <div className="brand-mark">
              <Music size={22} strokeWidth={2.4} />
            </div>
            <div>
              <div className="brand-name">OpenMusic</div>
              <div className="brand-tag">Open Sound</div>
            </div>
          </div>

          <nav className="nav">
            <button
              onClick={() => navTo('home')}
              className={`nav-item ${currentTab === 'home' && !activePlaylist ? 'active' : ''}`}
            >
              <Waves size={18} />
              <span>Главная · Волна</span>
            </button>
            <button
              onClick={() => navTo('search')}
              className={`nav-item ${currentTab === 'search' && !activePlaylist ? 'active' : ''}`}
            >
              <Search size={18} />
              <span>Поиск</span>
            </button>
            <button
              onClick={() => navTo('playlists')}
              className={`nav-item ${currentTab === 'playlists' ? 'active' : ''}`}
            >
              <Library size={18} />
              <span>Медиатека</span>
            </button>
            <button
              onClick={() => navTo('favorites')}
              className={`nav-item ${currentTab === 'favorites' && !activePlaylist ? 'active' : ''}`}
            >
              <Heart size={18} />
              <span>Любимое</span>
              {favorites.length > 0 && <span className="nav-count">{favorites.length}</span>}
            </button>
            <button
              onClick={() => navTo('catalog')}
              className={`nav-item ${currentTab === 'catalog' ? 'active' : ''}`}
            >
              <Compass size={18} />
              <span>Подборки · Подкасты</span>
            </button>
          </nav>

          <div className="sidebar-divider" />

          <div className="playlists-block">
            <div className="playlists-head">
              <span className="eyebrow">Мои плейлисты</span>
              {token && (
                <button
                  onClick={() => setIsCreatePlaylistOpen(true)}
                  className="mini-add"
                  title="Создать плейлист"
                >
                  <Plus size={14} />
                </button>
              )}
            </div>

            <div className="playlist-list">
              {playlists.length === 0 ? (
                <p style={{ padding: '8px 10px', fontSize: 12, color: 'var(--muted-2)' }}>
                  Пока пусто
                </p>
              ) : (
                playlists.map(pl => (
                  <button
                    key={pl.id}
                    onClick={() => { setActivePlaylist(pl); setCurrentTab('home'); }}
                    className={`plink ${activePlaylist?.id === pl.id ? 'active' : ''}`}
                  >
                    {pl.title}
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="sidebar-footer">
            {token && (
              <div className="sidebar-actions">
                <button
                  onClick={() => setIsUploadOpen(true)}
                  className="btn btn-glass"
                  style={{ width: '100%' }}
                >
                  <UploadIcon size={17} />
                  <span>Загрузить трек</span>
                </button>
                <button
                  onClick={() => setIsImportOpen(true)}
                  className="btn btn-primary"
                  style={{ width: '100%' }}
                >
                  <Download size={17} />
                  <span>Импорт трека</span>
                </button>
              </div>
            )}

            <button
              onClick={() => setIsSettingsOpen(true)}
              className="btn btn-glass"
              style={{ width: '100%', padding: '10px 14px' }}
            >
              <Settings size={17} />
              <span>Настройки</span>
            </button>

            {user ? (
              <div className="user-card">
                <div className="user-avatar">{user.email.charAt(0).toUpperCase()}</div>
                <div className="user-meta">
                  <div className="user-role">Профиль</div>
                  <div className="user-email" title={user.email}>{user.email}</div>
                </div>
                <button
                  onClick={handleLogout}
                  className="icon-btn danger"
                  style={{ width: 34, height: 34, borderRadius: 11 }}
                  title="Выйти"
                >
                  <LogOut size={16} />
                </button>
              </div>
            ) : (
              <button
                onClick={() => setIsAuthOpen(true)}
                className="btn btn-glass"
                style={{ width: '100%' }}
              >
                <LogIn size={17} />
                <span>Войти / Регистрация</span>
              </button>
            )}
          </div>
        </aside>

        {/* Main Content Area */}
        <main className="content">
          <div className="topbar glass">
            <div className="topbar-copy">
              <h1 className="page-title">{pageTitle}</h1>
              <p className="page-sub">{pageSub}</p>
            </div>

            <div className="topbar-right">
              {(currentTab === 'search' || currentTab === 'catalog') && !activePlaylist && (
                <div className="search-wrap">
                  <Search size={16} />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder={currentTab === 'catalog'
                      ? 'Поиск в подборках и каталоге…'
                      : 'Библиотека и открытый каталог…'}
                    className="glass-input"
                  />
                </div>
              )}

              <div className="topbar-actions">
                <button
                  type="button"
                  className="icon-btn mobile-only"
                  onClick={() => setIsSettingsOpen(true)}
                  title="Настройки"
                >
                  <Settings size={18} />
                </button>
                <button
                  type="button"
                  className="icon-btn mobile-only"
                  onClick={() => setIsMobileMenuOpen(true)}
                  title="Ещё"
                >
                  <MoreHorizontal size={18} />
                </button>
              </div>
            </div>
          </div>

          <div className="content-scroll">
            {catalogStatus && <div className="status-line">{catalogStatus}</div>}

            {currentTab === 'home' && !activePlaylist ? (
              <HomeView
                catalog={catalog}
                catalogLoading={catalogLoading}
                catalogSource={catalogSource}
                library={tracks}
                playlists={playlists}
                currentTrackId={currentTrack?.id}
                isPlaying={isPlaying}
                analyser={analyser}
                artwork={currentTrack?.artwork || queueRef.current[0]?.artwork || catalog[0]?.coverUrl || catalog[0]?.artwork || null}
                accent={accent}
                accent2={accent2}
                mood={mood}
                onMood={setMood}
                onStartWave={(moodId, genre) => { void startWave(moodId, genre); }}
                onArtist={openArtist}
                likes={likes}
                dislikes={dislikes}
                onToggleLikeTrack={toggleTrackLike}
                onDislikeTrack={dislikeTrackById}
                onOpenTrackSettings={openTrackSettings}
                onPlay={(track) => playTrack(track, track.source === 'catalog' ? catalog : tracks)}
                onOpenPlaylist={(playlist) => setActivePlaylist(playlist)}
                onOpenCatalog={() => navTo('catalog')}
                onOpenFullPlayer={() => { if (currentTrack) setIsFullPlayerOpen(true); }}
              />
            ) : currentTab === 'catalog' && !activePlaylist ? (
              <CollectionsView
                catalog={filteredCatalog}
                loading={catalogLoading}
                activeGenre={activeGenre}
                currentTrackId={currentTrack?.id}
                isPlaying={isPlaying}
                onPlay={(track) => playTrack(track, filteredCatalog)}
                onGenre={handleGenre}
              />
            ) : currentTab === 'playlists' && !activePlaylist ? (
              <div>
                <div className="section-head">
                  <h2 className="section-title">Все плейлисты</h2>
                  {token && (
                    <button
                      onClick={() => setIsCreatePlaylistOpen(true)}
                      className="btn btn-glass"
                      style={{ padding: '9px 14px', fontSize: 12.5 }}
                    >
                      <Plus size={15} />
                      <span>Создать плейлист</span>
                    </button>
                  )}
                </div>

                {playlists.length === 0 ? (
                  <div className="empty">
                    <div className="empty-icon">
                      <ListMusic size={28} />
                    </div>
                    <p className="empty-title">Плейлистов пока нет</p>
                    <p className="empty-text">
                      Создайте первую коллекцию и добавьте в неё любимые треки.
                    </p>
                  </div>
                ) : (
                  <div className="playlist-grid">
                    {playlists.map(pl => (
                      <div key={pl.id} className="playlist-card">
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <div className="playlist-icon">
                              <ListMusic size={20} />
                            </div>
                            {user && pl.userId === user.id && (
                              <button
                                onClick={() => deletePlaylist(pl.id)}
                                className="icon-btn danger"
                                style={{ width: 34, height: 34, borderRadius: 11 }}
                                title="Удалить плейлист"
                              >
                                <Trash2 size={16} />
                              </button>
                            )}
                          </div>
                          <h3 className="playlist-name" title={pl.title}>{pl.title}</h3>
                          <p className="playlist-count">{pl.trackIds.length} треков</p>
                        </div>

                        <button
                          onClick={() => setActivePlaylist(pl)}
                          className="btn btn-glass"
                          style={{ width: '100%', padding: '10px 14px', fontSize: 12.5 }}
                        >
                          Открыть
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : currentTab === 'favorites' && !activePlaylist ? (
              <div>
                <div className="section-head">
                  <h2 className="section-title">Любимое</h2>
                  <span className="eyebrow">{favorites.length} треков</span>
                </div>

                <div className="favorites-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => { void startFavoritesWave(); }}
                    disabled={!favorites.length}
                  >
                    <Waves size={16} />
                    <span>Запустить волну по Любимому</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-glass"
                    onClick={() => token ? setIsImportOpen(true) : setIsAuthOpen(true)}
                  >
                    <UploadIcon size={16} />
                    <span>Импортировать плейлист или трек</span>
                  </button>
                </div>

                <div className="offline-panel">
                  <div className="offline-panel-head">
                    <div className="offline-panel-title-wrap">
                      <span className="eyebrow">Офлайн</span>
                      <p className="offline-panel-title">Слушайте любимое без сети</p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-glass offline-download"
                      disabled={!favorites.length || (!!offlineProgress && offlineProgress.done < offlineProgress.total)}
                      onClick={() => {
                        void (async () => {
                          try {
                            const result = await downloadAllFavoritesOffline(favorites, streamUrlFor, setOfflineProgress);
                            await refreshOfflineMeta();
                            flash(
                              result.failed
                                ? `Офлайн: ${result.done - result.failed} из ${result.total}, ошибок: ${result.failed}`
                                : `Скачано офлайн: ${result.total} треков`,
                              3200,
                            );
                          } catch (err) {
                            console.warn('Offline batch download failed:', err);
                            flash('Не удалось скачать любимое офлайн', 3200);
                          }
                        })();
                      }}
                    >
                      <Download size={16} />
                      <span>Скачать всё офлайн</span>
                    </button>
                  </div>

                  <div className="offline-panel-meta">
                    <span className="offline-badge is-hot">{offlineStats.hot} в кэше</span>
                    <span className="offline-badge is-archived">{offlineStats.archived} в архиве</span>
                    <span className="offline-storage">
                      Офлайн: {offlineStats.hot + offlineStats.archived} треков · {(offlineStats.bytes / 1048576).toFixed(1)} МБ
                    </span>
                  </div>

                  {offlineProgress && (
                    <div className="offline-progress">
                      <div className="offline-progress-bar">
                        <span
                          style={{
                            width: `${offlineProgress.total > 0
                              ? Math.min(100, Math.round((offlineProgress.done / offlineProgress.total) * 100))
                              : 0}%`,
                          }}
                        />
                      </div>
                      <span className="offline-progress-text">
                        {offlineProgress.done} / {offlineProgress.total}
                        {offlineProgress.failed > 0 ? ` · ошибок: ${offlineProgress.failed}` : ''}
                      </span>
                    </div>
                  )}

                  <label className="offline-toggle">
                    <input
                      type="checkbox"
                      checked={autoOffline}
                      onChange={(e) => toggleAutoOffline(e.target.checked)}
                    />
                    <span>Автоскачивание новых лайков</span>
                  </label>
                </div>

                <div className="track-list">
                  {favorites.length === 0 ? (
                    <div className="empty">
                      <div className="empty-icon">
                        <Heart size={30} />
                      </div>
                      <p className="empty-title">Любимых треков пока нет</p>
                      <p className="empty-text">
                        Нажмите сердечко у трека или импортируйте плейлист — он появится здесь.
                      </p>
                    </div>
                  ) : (
                    favorites.map((track, index) => renderTrackRow(track, index))
                  )}
                </div>
              </div>
            ) : (
              <div>
                {activePlaylist && (
                  <div className="playlist-hero">
                    <div className="playlist-hero-icon"><ListMusic size={30} /></div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <span className="eyebrow">Коллекция</span>
                      <h2 className="playlist-hero-title">{activePlaylist.title}</h2>
                      <p className="page-sub">{activePlaylist.trackIds.length} треков</p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        const list = displayList;
                        if (list.length) playTrack(list[0], list);
                      }}
                    >
                      <Play size={16} fill="currentColor" /> Слушать
                    </button>
                  </div>
                )}

                <div className="track-list">
                  {searchLoading && currentTab === 'search' && displayList.length === 0 ? (
                    Array.from({ length: 7 }).map((_, index) => (
                      <div className="track-row skeleton-row" key={`row-skeleton-${index}`}>
                        <div className="track-main">
                          <span className="skeleton-line" style={{ width: 22 }} />
                          <span className="skeleton-cover mini" />
                          <span style={{ flex: 1 }}>
                            <span className="skeleton-line" style={{ width: '48%' }} />
                            <span className="skeleton-line" style={{ width: '28%', marginTop: 7 }} />
                          </span>
                        </div>
                      </div>
                    ))
                  ) : displayList.length === 0 ? (
                    <div className="empty">
                      <div className="empty-icon">
                        <Music size={30} />
                      </div>
                      <p className="empty-title">
                        {currentTab === 'search'
                          ? searchLoading ? 'Ищем в каталоге…' : 'Треки не найдены'
                          : currentTab === 'catalog' ? 'Каталог пуст' : 'Треки не найдены'}
                      </p>
                      <p className="empty-text">
                        {currentTab === 'search'
                          ? 'Попробуйте изменить запрос или загрузите новый трек.'
                          : currentTab === 'catalog'
                            ? catalogLoading
                              ? 'Загружаем открытый каталог…'
                              : 'Открытый каталог временно недоступен. Укажите адрес сервера в настройках или проверьте интернет.'
                            : 'Загрузите трек через панель слева, чтобы начать прослушивание.'}
                      </p>
                    </div>
                  ) : (
                    displayList.map((track, index) =>
                      renderTrackRow(track, index, currentTab !== 'playlists')
                    )
                  )}
                </div>
              </div>
            )}
          </div>
        </main>
      </div>

      {/* Bottom Audio Player */}
      <footer
        className={`player glass ${isFullPlayerOpen ? 'is-hidden' : ''}`}
        onTouchStart={(e) => {
          const touch = e.touches[0];
          footerTouchRef.current = { y: touch.clientY, time: Date.now() };
        }}
        onTouchEnd={(e) => {
          const start = footerTouchRef.current;
          if (!start) return;
          footerTouchRef.current = null;
          const touch = e.changedTouches[0];
          if (start.y - touch.clientY > 55 && Date.now() - start.time < 700) {
            setIsFullPlayerOpen(true);
          }
        }}
      >
        <div
          className="player-now"
          onClick={() => currentTrack && setIsFullPlayerOpen(true)}
          role="button"
          tabIndex={0}
        >
          <div className="player-cover-stage">
            <div
              key={currentTrack?.id || 'empty'}
              className={`player-cover swap-${nowDir}`}
            >
              {currentTrack?.artwork ? (
                <img src={currentTrack.artwork} alt="" style={{ width: '100%', height: '100%', borderRadius: 12, objectFit: 'cover' }} />
              ) : (
                <Music size={22} />
              )}
            </div>
            {nowGhost && (
              <div
                key={nowGhost.artwork}
                className={`player-cover player-cover-ghost swap-${nowGhost.dir}`}
                aria-hidden="true"
              >
                <img src={nowGhost.artwork} alt="" style={{ width: '100%', height: '100%', borderRadius: 12, objectFit: 'cover' }} />
              </div>
            )}
          </div>
          <div className="player-meta">
            <div className="player-title">{currentTrack ? currentTrack.title : 'Трек не выбран'}</div>
            <div className="player-artist">
              {currentTrack ? currentTrack.artist : 'Выберите трек для проигрывания'}
            </div>
          </div>
          <button
            type="button"
            className="player-expand"
            onClick={(e) => { e.stopPropagation(); if (currentTrack) setIsFullPlayerOpen(true); }}
            title="Открыть плеер"
          >
            <ChevronUp size={16} />
          </button>
        </div>

        <div className="player-center">
          <div className="player-controls">
            <button onClick={prevTrack} className="ctrl" title="Предыдущий">
              <SkipBack size={17} className="fill-current" />
            </button>
            <button onClick={togglePlay} className="play-main" title={isPlaying ? 'Пауза' : 'Играть'}>
              {isPlaying
                ? <Pause size={19} className="fill-current" />
                : <Play size={19} className="fill-current" style={{ marginLeft: 2 }} />}
            </button>
            <button onClick={nextTrack} className="ctrl" title="Следующий">
              <SkipForward size={17} className="fill-current" />
            </button>
          </div>

          <div className="progress-row">
            <span>{formatTime(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={duration || 100}
              value={Math.min(currentTime, duration || 100)}
              onChange={handleSeek}
              className="glass-range"
              style={{ background: rangeFill(progressPct) }}
            />
            <span>{formatTime(duration)}</span>
          </div>
        </div>

        <div className="player-right">
          <button
            onClick={toggleLike}
            className={`ctrl ${isLiked ? 'is-liked' : ''}`}
            title={isLiked ? 'Убрать лайк' : 'Мне нравится'}
            disabled={!currentTrack}
          >
            <Heart size={18} fill={isLiked ? 'currentColor' : 'none'} />
          </button>
          <button
            onClick={() => setIsEqOpen(true)}
            className="ctrl"
            title="Эквалайзер"
          >
            <SlidersHorizontal size={18} />
          </button>
          <button
            onClick={toggleMute}
            className="ctrl"
            title={isMuted ? 'Включить звук' : 'Выключить звук'}
          >
            {volume === 0 || isMuted ? <VolumeX size={18} /> : <Volume2 size={18} />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={isMuted ? 0 : volume}
            onChange={handleVolumeChange}
            className="glass-range"
            style={{ width: 96, background: rangeFill(volumePct) }}
          />
        </div>
      </footer>

      {/* Mobile navigation */}
      <nav className="mobile-nav glass" aria-label="Основная навигация">
        <button
          onClick={() => navTo('home')}
          className={currentTab === 'home' && !activePlaylist ? 'active' : ''}
        >
          <Waves size={22} />
          <span>Волна</span>
        </button>
        <button
          onClick={() => navTo('search')}
          className={currentTab === 'search' && !activePlaylist ? 'active' : ''}
        >
          <Search size={22} />
          <span>Поиск</span>
        </button>
        <button
          onClick={() => navTo('playlists')}
          className={currentTab === 'playlists' ? 'active' : ''}
        >
          <Library size={22} />
          <span>Медиатека</span>
        </button>
        <button
          onClick={() => navTo('favorites')}
          className={currentTab === 'favorites' && !activePlaylist ? 'active' : ''}
        >
          <Heart size={22} />
          <span>Любимое</span>
          {favorites.length > 0 && <span className="nav-count">{favorites.length}</span>}
        </button>
        <button
          onClick={() => navTo('catalog')}
          className={currentTab === 'catalog' ? 'active' : ''}
        >
          <Compass size={22} />
          <span>Подборки</span>
        </button>
      </nav>

      {isMobileMenuOpen && (
        <div className="mobile-sheet-overlay" onClick={() => setIsMobileMenuOpen(false)}>
          <div className="mobile-sheet glass" onClick={(e) => e.stopPropagation()}>
            <div className="mobile-sheet-head">
              <strong>Действия</strong>
              <button onClick={() => setIsMobileMenuOpen(false)} className="icon-btn" aria-label="Закрыть">
                <X size={17} />
              </button>
            </div>
            {token ? (
              <>
                <button onClick={() => { setIsUploadOpen(true); setIsMobileMenuOpen(false); }}>
                  <UploadIcon size={18} /> Загрузить трек
                </button>
                <button onClick={() => { setIsImportOpen(true); setIsMobileMenuOpen(false); }}>
                  <Download size={18} /> Импорт трека / альбома
                </button>
                <button onClick={() => { setIsCreatePlaylistOpen(true); setIsMobileMenuOpen(false); }}>
                  <Plus size={18} /> Создать плейлист
                </button>
              </>
            ) : (
              <button onClick={() => { setIsAuthOpen(true); setIsMobileMenuOpen(false); }}>
                <LogIn size={18} /> Войти / Регистрация
              </button>
            )}
            <button onClick={() => { setIsSettingsOpen(true); setIsMobileMenuOpen(false); }}>
              <Settings size={18} /> Настройки OpenMusic
            </button>
            <button onClick={() => { setIsEqOpen(true); setIsMobileMenuOpen(false); }}>
              <SlidersHorizontal size={18} /> Эквалайзер
            </button>
            {user && (
              <button className="danger" onClick={() => { handleLogout(); setIsMobileMenuOpen(false); }}>
                <LogOut size={18} /> Выйти
              </button>
            )}
          </div>
        </div>
      )}

      {/* Fullscreen player */}
      <FullPlayer
        isOpen={isFullPlayerOpen}
        track={currentTrack}
        isPlaying={isPlaying}
        currentTime={currentTime}
        duration={duration}
        volume={volume}
        isMuted={isMuted}
        isLiked={isLiked}
        analyser={analyser}
        accent={accent}
        accent2={accent2}
        onClose={() => setIsFullPlayerOpen(false)}
        onPlayPause={togglePlay}
        onNext={nextTrack}
        onPrev={prevTrack}
        onSeek={seekTo}
        onToggleLike={toggleLike}
        onDislike={dislikeTrack}
        onToggleMute={toggleMute}
        onVolume={setVolumeValue}
        onOpenEqualizer={() => setIsEqOpen(true)}
        onOpenTrackSettings={() => { if (currentTrack) openTrackSettings(currentTrack); }}
      />

      <EqualizerModal
        isOpen={isEqOpen}
        onClose={() => setIsEqOpen(false)}
        settings={eqSettings}
        onChange={updateEq}
      />

      <TrackSettingsModal
        isOpen={!!trackSettingsTrack}
        track={trackSettingsTrack}
        globalEq={eqSettings}
        onClose={() => setTrackSettingsTrack(null)}
        onApply={applyTrackEq}
      />

      {/* Modals */}
      <AuthModal
        isOpen={isAuthOpen}
        onClose={() => setIsAuthOpen(false)}
        onSuccess={(t, u) => {
          setToken(t);
          setUser(u);
        }}
      />

      {token && (
        <UploadModal
          isOpen={isUploadOpen}
          onClose={() => setIsUploadOpen(false)}
          token={token}
          onTrackUploaded={fetchTracks}
        />
      )}

      {token && (
        <ImportModal
          isOpen={isImportOpen}
          onClose={() => setIsImportOpen(false)}
          token={token}
          defaultAddToFavorites={currentTab === 'favorites'}
          onTrackImported={(addToFavorites) => {
            const knownIds = new Set(tracks.map(t => t.id));
            void (async () => {
              const latest = await fetchTracks();
              void fetchPlaylists();
              if (addToFavorites === true) {
                const fresh = latest.filter(t => !knownIds.has(t.id));
                if (addToFavorites === true && fresh.length > 0) {
                  void downloadAllFavoritesOffline(fresh, streamUrlFor, setOfflineProgress)
                    .then(() => refreshOfflineMeta())
                    .catch(() => {});
                }
                if (fresh.length) {
                  fresh.forEach(track => addTasteSeed(track));
                  setFavorites(prev => {
                    const ids = new Set(prev.map(t => t.id));
                    const next = [...prev, ...fresh.filter(t => !ids.has(t.id))];
                    saveFavorites(next);
                    return next;
                  });
                  flash(`Добавлено в любимое · ${fresh.length}`, 3200);
                }
              }
              setActivePlaylist(null);
              setCurrentTab(addToFavorites === true ? 'favorites' : 'home');
            })();
          }}
        />
      )}

      {token && (
        <CreatePlaylistModal
          isOpen={isCreatePlaylistOpen}
          onClose={() => setIsCreatePlaylistOpen(false)}
          token={token}
          tracks={tracks}
          onPlaylistCreated={fetchPlaylists}
        />
      )}

      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={settings}
        onSave={saveSettings}
        onApplyDesign={applyDesign}
        onOpenEqualizer={() => { setIsSettingsOpen(false); setIsEqOpen(true); }}
        eqEnabled={eqSettings.enabled}
      />
    </div>
  );
}

export default App;
