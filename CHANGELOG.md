# Changelog

All notable changes to this project are documented here. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/).

## [0.4.1] — 2026-12-07

### Fixed

- **Atomic upload-first file moves & renames.** `SyncEngine` now tracks in-session renames (`pendingRenames` with chained/round-trip handling) and offline `mtime`-matched moves, executes `uploads` before `delete-remote`, and skips deleting the old server path if uploading the destination fails.
- **Move reporting & mass-move confirmation context.** Paired moves are reported as `moved` in `SyncSummary` and notices instead of `uploaded + deleted`, and `confirmMassDeletion` displays the matching `pullCount` hint when a folder reorganization occurs on another device.
- **Case-only renames across devices (`Note.md` → `note.md`).** `executePlan` runs `delete-local` before `downloads`, and `doDeleteLocal`/`doCaseRename` remove trashed/renamed paths from `planLocals` so `doPull` does not trigger false `_remote-case_` collisions.

## [0.4.0] — 2026-12-05

### Added

- **BK-2 · Deletion log & cursor-based incremental sync (with persistent cold-start cache).** `server/server.js` assigns a monotonic `seq` cursor to every index mutation/tombstone and serves `GET /api/changes?since=<cursor>` (with `reset: true` when `since` predates pruned tombstones); `SyncEngine` persists `syncCursor` and `cachedRemoteFiles` across restarts with automatic fallback to `/api/index`.
- **BK-4 · First-run onboarding wizard.** Added a 3-step `OnboardingWizardModal` (server connection / setup code + live test, E2EE password + server key verification, and initial Sync/Restore choice), triggered automatically on unconfigured installs and via Settings / `Open setup wizard`.
- **BK-5 · Checksums & minisign release signing.** `.github/workflows/release.yml` generates `SHA256SUMS` and signs release artifacts (`*.minisig`) when `MINISIGN_SECRET_KEY` is configured.
- **BK-6 · Server-side chunk reuse & delta downloads.** Added packet format `v4` (`encryptChunkV4` + `encryptManifestV4` preserving rollback and anti-splicing AAD guarantees), server `chunkmaps/` tracking, `reuse` support in `POST /api/upload/begin`, and `GET /api/chunk-map` + HTTP `Range` (`206 Partial Content`) delta pulls so unchanged CDC chunks are neither re-uploaded nor re-downloaded.
- **ESLint + `eslint-plugin-obsidianmd` in CI.** Added `npm run lint` (`plugin/eslint.config.mjs`) to `.github/workflows/ci.yml` and resolved all community-review lint rules (`FileManager.trashFile()`, `no-misused-promises`, `prefer-create-el`, etc.).

### Changed

- **Planner decomposition.** Extracted the pure sync planner, path canonicalization, allowlists, and rollback policy into `plugin/src/planner.ts` (re-exported from `syncEngine.ts`).

## [0.3.10] — 2026-12-05

### Added

- **Server version history UI.** Added `Restore previous version of active note` command and `VersionHistoryModal` to list and restore server-archived snapshots (`GET /api/versions`, `POST /api/restore-version`).
- **Context-menu exclusion & conflict-copy manager.** Added `Exclude from E2EE Sync` in the file/folder context menu, plus `Manage conflict copies` modal (command & **Advanced → Maintenance**) to inspect or trash `*_conflict_*` files.
- **QR code onboarding.** `Copy setup` now renders an SVG QR code modal (`SetupQrModal`) alongside clipboard copy.
- **Server ops templates.** Added `server/Caddyfile.example` (automatic HTTPS) and `tools/backup-data.sh` (encrypted `DATA_DIR` backup).

### Fixed

- **Obsidian review lint (`no-static-styles-assignment`).** Replaced inline `input.style.*` assignments in `ImportSetupModal` with `.e2ee-setup-textarea` in `styles.css`.

## [0.3.9] — 2026-12-05

### Added

- **Progressive disclosure in Settings (`Advanced` sub-page).** Primary settings stay focused on **Connection & Sync**, while rarely used/experimental options (`rememberEncryptionPassword`, `wifiOnly`, `ignorePatterns`, `enableMarkdownAutoMerge`, `configSync.*`) live in an **Advanced** sub-page (`configSync` sub-toggles appear only when enabled).
- **Conflict diff preview & device onboarding.** `ConflictModal` displays file sizes, timestamps, and a compact line diff for text/Markdown files; **Advanced** adds `Copy setup` / `Import setup` (`e2ee-sync-v1:...` codes), **Verify integrity** / **Restore from server** buttons, and a **Recent sync activity** log.
- **Resumable parallel chunked uploads & locked remote-change probe.** Large-file uploads resume across interrupted cycles via `pendingUpload` + `/api/upload/status` and upload chunks in a 4-way pool; session-only locked mode reports pending remote change counts on Status Bar / Ribbon.
- **Server version history & multi-vault isolation (`server.js`).** Retains up to `MAX_FILE_VERSIONS` encrypted snapshots per path (`GET /api/versions`, `POST /api/restore-version`) and supports isolated per-token vaults via `VAULT_TOKENS`.

### Fixed

- **UX & signal/noise polish.** Fixed the missing-password notice on manual sync, renamed `"Force full sync"` command to `"Sync now"`, eliminated secret input blur/click save races, routed background auto-merges silently to Status Bar, and removed unused CSS/exports/server helpers.

## [0.3.8] — 2026-12-04

### Fixed

- **Removed deprecated `PluginSettingTab.display()`.** Replaced `display()`/`hide()` with declarative `SettingDefinitionRender` (`render`) callbacks in `getSettingDefinitions()`, resolving the Obsidian community review warning (`obsidianmd/settings-tab/no-deprecated-display`).
- **Mobile password input & visibility toggle.** Added `autocapitalize="off"`, `autocorrect="off"`, `autocomplete="off"`, `spellcheck={false}`, and a `Show`/`Hide` toggle on `API token`, `E2EE password`, and password modals.
- **Verifier tombstone & password recovery fixes.** `checkVerifier()` now ignores deleted verifier tombstones, reports `local key` vs `server` `keyId` fingerprints on mismatch, and persists recovered passwords via `onPasswordRecovered`.
- **E2EE password check in Test Connection.** `Test connection` now verifies the local `keyId` against the server's live entries and reports `E2EE password verified` or the exact key mismatch.

## [0.3.7] — 2026-12-04

### Added

- **UI/UX & feedback guidelines (`AGENTS.md`).** Documented Zero Silent Actions, Mandatory UI State Matrix, Feedback Channel Routing, and concurrency guardrails for all plugin actions.

### Fixed

- **Zero silent actions & persistent progress notices.** Manual sync, integrity verification, repair, restore from server, and key rotation now guard against concurrent runs (`SyncEngine.isBusy`) and use a persistent `Notice` updated in place with live progress and concrete outcomes (with `3.5–4s` success and `7–8s` error durations).
- **Immediate loading states & settings ergonomics.** `SyncEngine.runFullSync()` emits `'syncing'` before `getIndex()`/PBKDF2 derivation; `Test connection` and `Sync now` in settings show `"Testing…"` / `"Syncing…"`, disable during active operations or incomplete/invalid configuration, and report connection latency in `ms`.
- **Status Bar timestamps & error deduplication.** The Status Bar now displays `synced HH:MM` with hover tooltips (`aria-label`/`title`) and deduplicates repeated background error/offline notices until a sync succeeds or a manual action runs.
- **Modal Esc/backdrop deadlock.** `PasswordPromptModal` and `promptForChangedPassword()` now resolve `null` in `onClose()` so dismissing with Esc never leaves `SyncEngine.running` stuck.
- **Human-readable API errors.** `SyncApi` maps `401`/`403`/`404`/`413`/`429`/`5xx`, timeouts, and network failures to clear causes with actionable next steps.

## [0.3.6] — 2026-12-01

### Fixed

- **Direct masked inputs for API token & E2EE password.** Replaced
  `SecretStorage` (`type: 'secret'`) controls with masked text inputs so
  tokens and passwords are entered directly without Keychain ID/secret
  mismatch across desktop and mobile devices (while still resolving legacy
  `SecretStorage` references if present).
- **Trim API token whitespace.** Automatically trims leading/trailing
  whitespace and newlines from `apiToken` on save, resolution, and in
  `SyncApi`, preventing accidental `401 Unauthorized` errors on mobile paste.

## [0.3.5] — 2026-11-08

Roadmap Section B (improvements register) — see `docs/ROADMAP.md`. Developed
on `beta`; tagged on `main` per the standing rules.

### Added

- **IMP-1 · Three-way merge for Markdown (opt-in).** The new *Auto-merge
  Markdown conflicts* toggle (default **off**) runs a conflicted `.md` note
  through a dependency-free diff3 line merge — non-overlapping edits from two
  devices merge and push automatically; overlapping edits still keep both.
  Trade-off, stated in the settings: the merge base is plaintext note content
  stored in the plugin's `data.json` (and purged everywhere when the toggle
  goes off). Merge bases are captured on every successful push, pull,
  rotation and integrity repair.
- **IMP-2 · Interactive conflict resolution.** Conflicts can now be resolved
  in the moment: *Keep mine* (uploads your version), *Keep remote* (discards
  local edits — warned), *Keep both* (previous default), *Skip* (decide
  nothing, asked again next sync; Esc = keep both). Automatic syncs prompt for
  at most five conflicts per run and batch keep-both for the rest; prompts
  never stack.
- **IMP-3 · Live progress.** The status bar and ribbon show
  `12/87 — uploading notes/x.md` during a run, with a per-file percentage
  while large chunked uploads are in flight.
- **IMP-4 · "Restore from server" command.** Explicit fresh-clone path: shows
  a dry-run count, wipes this device's journal, and re-downloads every live
  file. Local files are never deleted; files the server does not have stay
  put; the case-collision write guard still applies.
- **IMP-5 · User ignore patterns.** A `.syncignore` file in the vault root
  and/or a settings textarea (tiny gitignore-style globs: `**`, `*`, `?`,
  anchoring, directory patterns, `#` comments). Ignored paths plan no sync
  operations of any kind — **ignoring never deletes**: server entries for
  newly-ignored paths are left untouched and flagged `ignored` in the journal.
  The `.syncignore` file itself never syncs.
- **IMP-6 · Hidden-configuration sync (opt-in, experimental).** Allowlisted
  files from `.obsidian/` (`appearance.json`, `app.json`, `hotkeys.json`,
  `snippets/`, `themes/`, plugin bundles) sync through a separate `config/`
  server namespace — same encryption, separate journal section, no server
  change. `plugins/<id>/data.json` and `workspace.json` stay device-local
  unless explicitly opted in. A real root-level vault folder named `config`
  collides with the namespace and blocks the feature with a notice.
- **IMP-8 · Wi-Fi only (mobile connection hygiene).** *Sync only on Wi-Fi*
  skips automatic syncs while the device reports a metered connection
  (cellular, or the OS Data Saver enabled). Manual syncs always run. The
  probe trusts only explicit signals and **never blocks on platforms that do
  not expose a connection type (iOS)** — documented honestly in the settings
  and README instead of shipping a heuristic that lies.
- Password rotation, integrity repair and restore now also carry the new
  journal metadata (merge bases, chunk baselines) for config-namespace
  entries.

### Changed

- **IMP-7 · Content-defined chunking for large files.** Files above 16 MiB
  upload as ~64 KiB content-defined chunks (gear rolling hash, deterministic
  across devices) instead of fixed 8 MiB slices: boundaries stay stable under
  edits, retries re-send only ~64 KiB, and the journal stores the previous
  upload's plaintext chunk hashes as the baseline for a future server-side
  delta protocol (tracked as BK-6 — today every chunk is still re-encrypted
  and re-uploaded; only the boundary stability and journal baseline are
  shipped). Fixed 8 MiB slicing remains as the fallback past the server's
  100 000-chunk staging cap. The server protocol is unchanged.

### Notes

- No release tag exists for this work yet: per the standing rules, tags are
  cut only on `main`. `beta` carries the integration state.

## [0.3.0] — 2026-11-06

Whole of the roadmap's Section A (problems register) — see `docs/ROADMAP.md`.

### Fixed

- **PROB-1 · Password changes no longer brick sync.** In 0.2.0, changing the
  E2EE password made every subsequent sync abort at the verifier. Changing the
  password now starts a coordinated key rotation: the new verifier is seeded
  alongside the old one, every live file is re-encrypted and re-uploaded with
  its version counter carried over (+1), and only when the whole store is
  under the new key is the old verifier removed. The sync journal survives
  (the 0.2.0 journal reset on password change is gone). Other devices see a
  recoverable prompt — *"The E2EE password was changed on another device —
  enter the new password"* — instead of a deadlock. Interrupted rotations are
  resumable: re-running with the same new password skips files already
  converted. A wrong "current" password aborts before anything is modified.
- **PROB-2 · Full-state server rollbacks are now detected.** Every packet
  carries an authenticated per-file version counter (inside the AES-GCM AAD —
  the untrusted server cannot forge or strip it). A pull whose counter is
  lower than the last one recorded in the local journal is refused loudly as a
  rollback; a pre-v3 packet arriving after v3 history is refused the same way.
  This closes the last residual malicious-server attack documented in the
  0.2.0 README (a consistent old snapshot of index + ciphertexts).

### Added

- **PROB-3 · Chunked, resumable transport for large files.** Files above
  16 MiB upload as independently encrypted ~8 MiB chunks through a staging
  protocol (`/api/upload/begin|chunk|status|commit`) with per-chunk SHA-256
  verification, network-only retries with backoff, and resume from the
  server-reported accepted-chunk list. The hard ceiling moves from 256 MiB to
  2 GiB (`MAX_FILE_BYTES`), and client memory per transfer drops from ~4–5×
  the file to roughly the file + one chunk. Every chunk is authenticated with
  a file manifest (SHA-256 over the plaintext chunk hashes), so chunks of two
  different uploads can never be spliced into one decryptable file. Abandoned
  staging uploads are swept after 24 h (`STAGING_TTL_HOURS`).
- **PROB-4 · Case-collision guard.** Two local files differing only by ASCII
  case (a real hazard on case-insensitive filesystems) now keep both: the
  later spelling is renamed `_case-collision_<timestamp>`. A remote file whose
  only local counterpart differs by case is pulled to a `_remote-case_` copy
  instead of silently overwriting it.
- **PROB-5 · Per-device tokens.** `AUTH_TOKENS=a,b,c` accepts a
  comma-separated token list next to `AUTH_TOKEN`; a lost device's token can
  be dropped without re-provisioning everything else.
- **PROB-6 · Idle cycles are nearly free.** `GET /api/index` serves an ETag;
  the client sends `If-None-Match` and a `304` ends the sync cycle before any
  planning — one cheap request instead of a full index download + replan.
- **PROB-10 · "Verify vault integrity" command.** Downloads every live entry,
  checks the hash against the index and decryptability with the local key,
  reports problems grouped by cause, and can repair them by re-uploading the
  intact local copies (version counters advance by one).
- **PROB-9 · `tools/rebuild-index.mjs`.** Rebuilds `index.json` from the
  surviving blobs after index loss/corruption (`--dry-run` supported), with an
  orphan report. Run with the server stopped.

### Changed

- **PROB-7 · Parallel transfers.** Sync executes with a bounded worker pool —
  downloads ×3, uploads ×2, deletions serialized — so initial syncs of large
  vaults no longer crawl at one-request-at-a-time.
- **PROB-8 · CI on every push.** `.github/workflows/ci.yml` runs the server
  suite on a Node 18/20/22 matrix, builds the plugin, asserts bundle
  cleanliness (only `require("obsidian")`, no Node APIs) and runs the plugin
  specs.
- Packet format v3 (see `plugin/src/crypto.ts` for the byte layout). Packets
  now carry a public `keyId` (first 8 bytes of SHA-256 of the derived key —
  routes verifier lookups and detects foreign-key files before an expensive
  decrypt), the version counter, a self-delimiting ciphertext length and a
  chunk index. v2 and v1 packets remain readable (read-only compatibility);
  every re-push upgrades the file to v3. Devices still on 0.2.0 cannot read
  v3 packets — upgrade all devices together.
- Server: `MAX_BODY_BYTES` is now the per-request (per-chunk) cap; the
  assembled-file cap is the new `MAX_FILE_BYTES` (default 2 GiB).

### Notes / deviations from the roadmap's wire sketch

The shipped v3 header extends the ROADMAP sketch with two fields —
`ctLen` (u32) and `chunkIndex` (u32) — because concatenated chunk packets
must be self-delimiting to be parseable on download. The chunk `fileManifest`
is computed over the *plaintext* chunk hashes (the ROADMAP text implied
ciphertext hashes, which is circular: the manifest must be known before
encryption to go into the AAD). Per-chunk ciphertext hashes travel with each
`PUT` (`X-Chunk-Hash`) instead of being declared up-front at `begin`, which
keeps the client memory bounded to one chunk. Design intent (unforgeable
staging, splicing resistance, rollback detection) is unchanged and covered by
tests.

## [0.2.0] — security hardening

- Packet v2: AES-GCM AAD binds every ciphertext to its canonical path
  (anti-swap/anti-replay).
- Downloads are SHA-256-verified against the index before decryption or any
  local write.
- Password verifier prevents wrong-password devices from overwriting the
  store.
- Mass remote deletions require explicit user confirmation.
- Packets carrying a foreign salt are rejected before the PBKDF2 pass
  (anti CPU-exhaustion).
- All paths canonicalized to Unicode NFC on both ends (anti path-forking).

## [0.1.0] / [0.1.1] — initial releases

- File-by-file E2EE sync (AES-256-GCM, PBKDF2-SHA-256 210k), three-way
  reconciliation, keep-both conflicts, tombstones, mobile support, one-line
  installer, Docker/systemd/nginx deployment kit.
