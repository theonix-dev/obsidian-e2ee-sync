# UI/UX, Microinteractions & System Feedback Rules

## 1. Core Principle: Zero Silent Actions
- Every user-initiated action (button click, command palette command, ribbon click, settings test) MUST produce immediate, unmistakable visual feedback.
- Never allow a button or command to finish silently. The user must always know: (1) the input registered, (2) what is happening now, and (3) the exact outcome.

## 2. Mandatory UI State Matrix (Async Operations)
Every network, file I/O, or sync operation MUST implement all 4 states:
- **Idle:** Clear default label/icon and tooltip describing what the action does.
- **Loading (within <100ms):** Immediately disable the trigger (or guard against re-entry) to prevent double-clicks and race conditions. Change button text/icon (e.g., `"Pinging..."`, `"Syncing..."`, spinner class) and update the Status Bar if applicable.
- **Success:** Confirm completion with concrete, useful metadata—never generic `"Done"` or `"Success"`.
  - *Examples:* `"Server online (42 ms)"`, `"Sync complete: 3 uploaded, 1 downloaded"`, `"Already up to date"`.
- **Error / Timeout:** Show a human-readable cause plus an actionable next step. Never swallow errors silently or expose raw HTTP codes/stack traces alone.
  - *Examples:* `"Ping failed: timed out after 5s — check server URL."`, `"Sync failed: authentication rejected (401) — verify token in settings."`

## 3. Feedback Channel Routing (Signal vs. Noise)
Route notifications to the right Obsidian UI surface so the plugin feels responsive without spamming:
- **Manual User Actions (Manual Sync, Ping, Test Connection):**
  - Always show a `Notice` AND inline control feedback (button disabled/loading state).
  - For multi-step or slow operations (>1s), instantiate a persistent `Notice("Syncing...", 0)`, update it in place via `notice.setMessage(...)`, and hide/replace it on completion instead of stacking multiple toasts.
- **Background / Auto-Sync Operations:**
  - NEVER fire `Notice` toasts on routine background success. Update the **Status Bar** silently (e.g., icon + `"Synced 14:32"`).
  - Fire a `Notice` in the background ONLY for critical errors or unresolved conflicts, and throttle/deduplicate repeated alerts (e.g., do not spam offline notices every sync interval).
- **Persistent Ambient Indicators (Status Bar & Ribbon):**
  - Reflect current system state visually (`idle`, `syncing`, `offline`, `error`).
  - Keep hover tooltips (`aria-label` / `title`) updated with the last sync timestamp or last error summary.

## 4. Microinteractions & Guardrails
- **Concurrency Lock:** Maintain an `isSyncing` / in-flight lock. If triggered while busy, do not start a parallel operation—either keep controls disabled or show `Notice("Sync already in progress")`.
- **Notice Durations:** Use short durations (`3000–4000ms`) for routine confirmations and longer durations (`6000–8000ms`) for errors so the user has time to read them.
- **Settings Ergonomics:** Validate required inputs (URL format, empty fields) before firing requests; show clear inline hints or disable action buttons when configuration is incomplete.
- **Destructive Actions:** Require an explicit confirmation modal before overwriting data, force-pushing, or resetting sync state.

## 5. Mandatory Self-Audit (Definition of Done)
Before completing any feature, command, or UI change, verify all 4 checks:
1. Does every clickable element and command give feedback within 100ms?
2. Are double-clicks and overlapping async calls prevented?
3. Are timeout, offline, and server error states explicitly handled with readable messages?
4. Are background events kept strictly in the Status Bar while manual actions use `Notice`?
