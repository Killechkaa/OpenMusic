# Security Report — OpenMusic

**Date:** 2026-11-24
**Scope:** Backend API (`backend/`), local S3 emulator (s3rver), authentication, uploads, yt-dlp import, streaming, playlists.
**Method:** Automated end-to-end test against a running backend + local S3 server (`test-security.mjs`, temporary, since removed).

## Result: 10 / 10 checks passed — no exploitable vulnerabilities found

| # | Check | Expected | Actual | Status |
|---|-------|----------|--------|--------|
| 1 | Registration (user A) | 201 + userId | 201 | PASS |
| 2 | Registration (user B) | 201 + userId | 201 | PASS |
| 3 | Login returns JWT | 200 + token | 200, token issued | PASS |
| 4 | Upload valid MP3 (`audio/mpeg`, ID3 header) | 201 | 201 | PASS |
| 5 | Streaming with `Range: bytes=0-99` | 206 + `Content-Range` | 206, `bytes 0-99/4110`, 100 bytes | PASS |
| 6 | Upload `fake.mp3` with HTML payload | 400 (magic-byte reject) | 400 | PASS |
| 7 | IDOR: user B deletes user A's playlist | 403, playlist survives | 403, survived | PASS |
| 8 | SQLi / Path Traversal in `:id` params | 4xx, no file leak | 404 / 404, no leak | PASS |
| 9 | Brute-force login (14 attempts) | 429 after limit | 401×8 → 429×6 | PASS |
| 10 | Password hash leakage in API responses | none | none | PASS |

## Verified protections

- **Magic-byte validation** on uploads (`ID3`/MP3 sync, `RIFF...WAVE`, `OggS`, `ftyp`) rejects HTML/script disguised as `.mp3`, in addition to extension and 50 MB size limits.
- **IDOR protection** on `PUT/DELETE /api/playlists/:id` — ownership is enforced (`req.user.userId === playlist.userId`) before mutation; unauthenticated requests are rejected with 401.
- **Parameter safety** — track lookup is an exact ID comparison against the JSON store, so `' OR '1'='1` and `../../etc/passwd` fall through to 404 with no filesystem or SQL access. Filenames are sanitized with `path.basename()` plus a strict character whitelist before becoming S3 keys.
- **Rate limiting** — `/api/auth/login` allows 10 requests / 15 min per IP, returning 429; a general limiter (200 / 15 min) covers the rest of `/api`. `POST /api/tracks/import` has its own 5 / 15 min limiter keyed by authenticated user ID.
- **Import safety** — `POST /api/tracks/import` requires JWT and has its own per-user rate limit. Direct URLs are restricted to known yt-dlp hosts; for other public pages the backend performs an SSRF-checked fetch (HTTP(S) only, browser UA, 5 s timeout, every DNS answer and redirect re-validated against localhost/private ranges) and only extracts `og:title`/`og:description`/`<title>`. yt-dlp is invoked with argument arrays without a shell; text searches use `ytsearch1:`. Only MP3/M4A magic bytes and 10 KB–100 MB sizes are accepted, and every temporary file is deleted in `finally`.
- **Catalog safety** — Audius discovery data is fetched server-side from a fixed first-party API; the renderer receives a same-origin `/api/discover/stream/:id` proxy with `Range`/`206` support, so third-party CDN hosts and credentials are never exposed to page scripts. `POST /api/tracks/save-external` accepts only a validated Audius track ID, builds both metadata and stream URLs server-side, validates audio bytes, and stores the file in the caller's S3 library. Progress polling is JWT-protected and owner-scoped.
- **No hash exposure** — user records are never returned; register/login/list responses contain only `id`, `email`, `title`, etc. No `passwordHash` or bcrypt prefixes observed.
- **Hardening** — `helmet` security headers, CORS restricted to `CLIENT_URL`, JWT auth middleware with expiry.

## Configuration fix applied during testing

The AWS SDK could attempt HTTPS/relay against the local S3 endpoint (causing `EPROTO`), and `localhost` can resolve to IPv6 while `s3rver` listens on IPv4. Corrected to strictly plain HTTP + IPv4:

- `backend/.env`: `S3_ENDPOINT=http://127.0.0.1:4569`, added `NO_PROXY=localhost,127.0.0.1`.
- `backend/src/s3.ts`, `backend/dist/s3.js`: default endpoint `http://127.0.0.1:4569`.
- `backend/src/s3rver.ts`, `backend/dist/s3rver.js`: bind address `127.0.0.1`.

## Repository hygiene

`.gitignore` covers `node_modules/`, `.env*`, `storage/*`, `*.sqlite`, `*.db`, and now **`database.json`** (the JSON store actually used by the app; it holds users and bcrypt hashes).

## Recommendations (non-blocking)

1. Move the JWT secret out of source fallback — require `JWT_SECRET` from env in production.
2. Add `Content-Type` sniffing/normalization from detected magic bytes rather than trusting the client `mimetype`.
3. Consider per-account (not only per-IP) login throttling and a password strength policy.
4. Serve audio through short-lived signed URLs instead of a public backend proxy if the storage layer becomes remote S3.
