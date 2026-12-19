SHELL := powershell.exe
.SHELLFLAGS := -NoProfile -ExecutionPolicy Bypass -Command

PNPM_BIN ?= $(LOCALAPPDATA)\node\corepack\v1\pnpm\12.11.2
PARTY_URL ?= https://party.bitchord.local

define WITH_ENV
$$env:PATH = '$(PNPM_BIN);$(PNPM_BIN)\bin;' + $$env:PATH; if (-not $$env:VITE_PARTY_SERVER_URL) { $$env:VITE_PARTY_SERVER_URL = '$(PARTY_URL)' }
endef

.PHONY: help install typecheck test check build launch start run portable exe installer install-app verify

help:
	@Write-Host "BitChord-PC Desktop targets:"
	@Write-Host "  make check       - Run workspace typecheck + all unit tests (shared, desktop, app)"
	@Write-Host "  make verify      - Run check + full Electron & Vite production bundle build"
	@Write-Host "  make build       - Build Vite renderer + Electron main/preload bundles"
	@Write-Host "  make start       - Rebuild desktop app and launch Electron window (like npm start)"
	@Write-Host "  make launch      - Launch Electron window immediately using existing build"
	@Write-Host "  make exe         - Rebuild and package unsigned standalone portable .exe"
	@Write-Host "  make portable    - Alias for make exe"
	@Write-Host "  make installer   - Rebuild and package unsigned Windows NSIS installer .exe"
	@Write-Host "  make install-app - Build portable .exe and install to %LOCALAPPDATA%\Programs\BitChord + Start Menu"
	@Write-Host "  make typecheck   - Run tsc across all packages"
	@Write-Host "  make test        - Run vitest across all packages"
	@Write-Host "  make install     - Install workspace dependencies with corepack pnpm"

install:
	$(WITH_ENV); corepack pnpm install; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

typecheck:
	$(WITH_ENV); corepack pnpm -r typecheck; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

test:
	$(WITH_ENV); corepack pnpm -r test; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

check: typecheck test

build:
	$(WITH_ENV); corepack pnpm --filter @bitchord/desktop build:app; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

launch:
	Set-Location desktop; .\node_modules\.bin\electron.cmd .

start: build launch

run: start

portable: build
	Set-Location desktop; .\node_modules\.bin\electron-builder.cmd --win portable --x64 --publish never; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

exe: portable

installer: build
	Set-Location desktop; .\node_modules\.bin\electron-builder.cmd --win nsis --x64 --publish never; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

install-app: portable
	$$exe = Get-ChildItem "desktop\release\BitChord-*-win-x64.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName; if (-not $$exe) { Write-Error "No built portable exe found"; exit 1 }; $$dstDir = Join-Path $$env:LOCALAPPDATA "Programs\BitChord"; New-Item -ItemType Directory -Force -Path $$dstDir | Out-Null; $$dst = Join-Path $$dstDir "BitChord.exe"; Copy-Item -Force $$exe $$dst; $$ws = New-Object -ComObject WScript.Shell; $$lnk = $$ws.CreateShortcut((Join-Path $$env:APPDATA "Microsoft\Windows\Start Menu\Programs\BitChord.lnk")); $$lnk.TargetPath = $$dst; $$lnk.WorkingDirectory = $$dstDir; $$lnk.Save(); Write-Host "Installed $$dst and Start Menu shortcut"

verify: check build
