ifeq ($(OS),Windows_NT)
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
	@Write-Host "  make exe         - Rebuild and package unsigned native Windows NSIS installer .exe"
	@Write-Host "  make installer   - Alias for make exe (Windows NSIS installer)"
	@Write-Host "  make portable    - Rebuild and package unsigned standalone portable .exe"
	@Write-Host "  make deploy - Build NSIS installer and launch native Windows setup wizard"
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

installer: build
	$(WITH_ENV); Set-Location desktop; .\node_modules\.bin\electron-builder.cmd --win nsis --x64 --publish never; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

exe: installer

portable: build
	$(WITH_ENV); Set-Location desktop; .\node_modules\.bin\electron-builder.cmd --win portable --x64 --publish never; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }

deploy: installer
	$$exe = Get-ChildItem "desktop\release\BitChord-*-win-x64.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName; if (-not $$exe) { Write-Error "No built NSIS installer found"; exit 1 }; $$dstDir = Join-Path $$env:LOCALAPPDATA "Programs\BitChord"; $$oldPortable = Join-Path $$dstDir "BitChord.exe"; $$uninstaller = Join-Path $$dstDir "Uninstall BitChord.exe"; if ((Test-Path $$oldPortable) -and -not (Test-Path $$uninstaller)) { Remove-Item -Force $$oldPortable -ErrorAction SilentlyContinue }; Write-Host "Launching native Windows installer: $$exe"; Start-Process -FilePath $$exe -Wait

verify: check build
else
SHELL := /bin/bash
PARTY_URL ?= https://party.bitchord.local
RPM_GLOB := desktop/release/BitChord-*-linux-x64.rpm

.PHONY: help rpm install-rpm deploy-rpm deploy

help:
	@echo "BitChord-PC Linux (Nobara/Fedora dnf) targets:"
	@echo "  make rpm         - Package prebuilt desktop/out + desktop/renderer into a Linux x64 .rpm"
	@echo "  make install-rpm - Install the latest built .rpm with sudo dnf install -y"
	@echo "  make deploy      - Build .rpm and install it with sudo dnf install -y"

rpm:
	bash desktop/scripts/build-rpm.sh

install-rpm:
	@rpm_file=$$(ls -1t $(RPM_GLOB) 2>/dev/null | head -n 1); \
	if [[ -z "$$rpm_file" ]]; then echo "No .rpm found in desktop/release/. Run 'make rpm' first." >&2; exit 1; fi; \
	sudo dnf install -y "$$rpm_file"

deploy-rpm: rpm install-rpm

deploy: deploy-rpm
endif
