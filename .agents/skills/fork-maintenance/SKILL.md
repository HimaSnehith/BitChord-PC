---
name: fork-maintenance
description: >-
  Runbook for syncing upstream/main on HimaSnehith/BitChord-PC, protecting fork
  rules and Monochrome desktop architecture, running Electron locally, and
  building unsigned Windows portable executables.
---

# BitChord-PC Fork Maintenance

Use this skill whenever asked to sync upstream (`TeamBitChord/BitChord-PC`), resolve conflicts, run desktop tests, or package Windows builds.

## 1. Upstream Merge Protection Checklist
1. **Workflows (`.github/workflows/*.yml`)**: Verify `checks.yml` and `desktop.yml` keep ONLY `on: workflow_dispatch:` — strip any re-added `push:`, `pull_request:`, or `release:` triggers.
2. **Electron Turnstile Challenge (`desktop/src/monochrome.ts`, `main.ts`)**: Keep `tauri://localhost/challenge-wrapper` (`monochromeScheme`) without `protocol.handle('https', ...)`, and keep `POST /session` Turnstile-to-`?s=` token exchange.
3. **Media & Lookup Resilience (`desktop/src/addons.ts`, `app/src/addons/resolve.ts`, `app/src/playback/youtube/engine.ts`)**: Preserve `serveAddonMedia` transient retries, `recoverAddon` one-shot fresh addon retry, `requireSharedArtist: false` on upgrades, and full-query fallback past lossy floors.
4. **No Auto-Push**: Stop after verification and let the user review and push manually.

## 2. Common Commands (Windows PowerShell)
Enable Corepack pnpm in session:
```powershell
$pnpmDir = "$env:LOCALAPPDATA\node\corepack\v1\pnpm\12.11.2"
$env:PATH = "$pnpmDir;$pnpmDir\bin;$env:PATH"
```

Typecheck, test, build & launch Electron locally:
```powershell
$env:VITE_PARTY_SERVER_URL = 'https://party.bitchord.local'
cd D:\repos\BitChord-PC
corepack pnpm -r typecheck
corepack pnpm -r test
corepack pnpm --filter @bitchord/desktop build:app
cd D:\repos\BitChord-PC\desktop
.\node_modules\.bin\electron.cmd .
```

Build unsigned native Windows NSIS installer `.exe` (`desktop\release\BitChord-<version>-win-x64.exe`):
```powershell
cd D:\repos\BitChord-PC\desktop
node scripts/build.mjs --with-app
.\node_modules\.bin\electron-builder.cmd --win nsis --x64 --publish never
```
