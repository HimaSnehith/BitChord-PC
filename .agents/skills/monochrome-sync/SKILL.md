---
name: monochrome-sync
description: >-
  Sync D:\repos\monochrome with upstream and inspect latest Monochrome lookup,
  endpoint, /listen retry, and Turnstile session logic before debugging or
  optimizing Monochrome playback in BitChord-PC.
---

# Monochrome Upstream Lookup & Playback Reference

Use this skill whenever debugging Monochrome lookup failures, matching/fallback issues, endpoint changes, streaming errors (`/listen`, `/play`), or Turnstile session expiration in `D:\repos\BitChord-PC` or `D:\repos\BitChord`.

## 1. Always Pull Upstream Monochrome First
Run `git pull` on the local Monochrome clone before diagnosing or changing Monochrome client behavior:

```powershell
git -C D:\repos\monochrome pull --ff-only
git -C D:\repos\monochrome log -n 10 --oneline
```

If `D:\repos\monochrome` cannot reach the remote or is unavailable, inspect `https://raw.githubusercontent.com/monochrome-music/monochrome/main/js/source-picker.js`, `playback-session.js`, and `tracks-api.js` directly.

## 2. Key Upstream Files to Check
1. **`js/source-picker.js`**: Canonical `API_ROOT`, `catalogId(...)` prefixes (`newapi:`, `fallback:`, `fallback2:`, `default:`, `pooh:`, `senl:`, `x:`), `listenStream(...)` query params (`q`, `n`, `failed`, `only`), `fetchListen(...)` retry/backoff/`X-Source`/`401` renewal/`429` `Retry-After`, and `fetchAlternate(...)` (`alt=1`).
2. **`js/playback-session.js`**: Canonical `SESSION_ENDPOINT`, `CHALLENGE_ORIGIN`, `PROTECTED_HOSTS`, `RENEW_MARGIN_SECS`, and `?s=` session attachment.
3. **`js/tracks-api.js` & `js/music-api.js`**: `TRACKS_API_BASE_URL` (`/default`), `CATALOG_API_BASE_URL` (`/catalog`), track/album search normalization, explicit/duration/ISRC candidate scoring, and fallback routes.
4. **`js/player.js` & `js/track-version.js`**: Mid-stream retry attempts (`attempt`), audio version filtering, and explicit preference logic.

## 3. Rules When Porting Changes to BitChord-PC
- Keep all BitChord-PC fork rules intact (`AGENTS.md` and `fork-maintenance` skill): manual-only GitHub workflows, never auto-push, keep `tauri://localhost/challenge-wrapper` untouched, and never automate or bypass Cloudflare Turnstile.
- After updating `BitChord-PC`, run `make -C D:\repos\BitChord-PC verify`.
