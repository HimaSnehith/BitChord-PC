# BitChord-PC Fork Guidelines

These rules apply across `D:\repos\BitChord-PC` in every session, especially when syncing `upstream/main` (`TeamBitChord/BitChord-PC`).

## Hard Constraints
1. **Push policy (merges vs new features)**:
   - **Upstream merges** (`upstream/main`, `upstream/v*`) **may be committed and pushed** once everything is verified clean against the protection checklist below.
   - **New feature development** must **NOT** be pushed automatically — leave edits uncommitted or unpushed so the user can review and commit/push manually.
2. **Keep GitHub Actions manual-only**: All files in `.github/workflows/*.yml` MUST stay triggered only by `workflow_dispatch:`. Never allow an upstream merge to re-enable `push`, `pull_request`, or `release` CI triggers.
3. **Keep upstream version/update prompts disabled**: Keep `UPSTREAM_UPDATES_DISABLED = true` in `desktop/src/updates.ts` so `checkForUpdate()` never polls `TeamBitChord/BitChord-PC` releases or triggers upstream update popups/badges unless the user explicitly asks to configure custom fork updates.
4. **Preserve Monochrome, Bit-Perfect & Connect customizations during upstream merges**:
   - **Shared Bridge (`shared/src/bridge/protocol.ts`)**: Keep `MonochromeSessionState`, `monochrome.*` methods/events, and `AddonFetchParams.responseEncoding`.
   - **Electron Main (`desktop/src/monochrome.ts`, `desktop/src/monochromePreload.ts`, `desktop/src/addons.ts`, `desktop/src/main.ts`, `desktop/scripts/build.mjs`)**:
     - Keep `monochromeScheme` (`tauri://localhost/challenge-wrapper`) — **NEVER** intercept `https://` in `challengeSession`, which breaks Cloudflare Turnstile.
     - Keep `exchangeTurnstileToken()` (`POST {apiEndpoint}/session`) and strict `isAllowedSubframeUrl()` guards preventing navigation into the full `monochrome.st` player.
     - Keep `?s=` and `User-Agent: BitChord/1.0` scoped only to `*.monochrome.st` hosts, `base64` header probe size cap, and `serveAddonMedia` HTTP/network retries.
   - **Renderer & Matching (`app/src/addons/monochrome.ts`, `monochromeSession.ts`, `store.ts`, `resolve.ts`, `trackMatcher.ts`, `engine.ts`, `AddonsPage.tsx`, `AppShell.tsx`)**:
     - Keep `requireSharedArtist: false` on upgrades (`findBetter` / `recoverAddon`), multi-query `bestFloor` continuation in `resolve.ts`, `TrackMatcher` (`asideLanguages`, `secondaryArtistQuery`, `- Topic`), `MonochromeSessionSection` in `AddonsPage.tsx`, and `checkMonochromeAtLaunch` in `AppShell.tsx`.

Use the `fork-maintenance` skill (`.agents/skills/fork-maintenance/SKILL.md`) for upstream merge conflict resolution, local Electron run, and portable EXE packaging commands, and the `monochrome-sync` skill (`.agents/skills/monochrome-sync/SKILL.md`) to run `git pull` on `D:\repos\monochrome` before debugging or optimizing Monochrome lookups, endpoints, or sessions.
