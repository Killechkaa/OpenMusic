# OpenMusic — agent rules

## Hard limits (token economy)
- Never read or scan `node_modules`, `dist`, `release`, `android`, `package-lock.json`, `backend/database.json`, `backend/config.json`.
- Never run `gradlew`, `cap sync`, `electron-builder`, or build `.apk`/`.exe`. Only `npm run build` (TypeScript check) and `npm run dev`.
- Read only the files the task needs. Prefer `grep` over full-file reads for files > 300 lines.
- Make minimal, targeted edits and stop immediately once done. Keep indentation/style of the surrounding code.

## Project map
- `frontend/src/App.tsx` — main app shell, player state, queue, track playback (`playRequestIdRef`/`AbortController` race guard), progress bar (`handleTimeUpdate`).
- `frontend/src/api.ts` — fetch wrapper, backend URL resolution, localStorage cache (`cacheSet`/`cacheGet`/`storeCachedItem`).
- `frontend/src/lyrics.ts` — lrclib.net lyrics, LRC parsing, in-memory + localStorage cache (`writeCache`).
- `frontend/src/audio.ts` — shared `AudioContext`, 10-band EQ, bass boost, analyser (`audioEngine` singleton).
- `frontend/src/components/WaveVisualizer.tsx` — canvas plasma visualizer (rAF + ResizeObserver + visibility handling).
- `backend/src/index.ts` — Express bootstrap, middleware (helmet/cors/rate-limit, catalog gzip), routes, startup.
- `backend/src/catalog.ts` — iTunes/Deezer metadata, artwork cache, yt-dlp download → S3, inflight dedupe (`resolveWithLock`), catalog routes.

## Stack
- `frontend/` — React 18 + Vite + Tailwind + Capacitor. Build: `cd frontend && npm run build`.
- `backend/` — Node.js/Express + S3 (s3rver) + yt-dlp. Build: `cd backend && npm run build`.

## Conventions
- Frontend and backend are separate npm packages with their own `tsconfig`.
- Backend imports use `.js` extensions (ESM/NodeNext).
- Caches in `localStorage` must stay bounded (LRU, ~80 entries) and tolerate `QuotaExceededError`.
- Every `useEffect` that adds listeners/timers/rAF must clean them up.
