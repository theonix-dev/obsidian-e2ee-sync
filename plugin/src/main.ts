/**
 * E2EE Vault Sync — plugin entry point.
 *
 * Lifecycle, vault event wiring (deferred until layout is ready so initial
 * vault indexing never looks like user activity), status UI (status bar on
 * desktop, mirrored on the ribbon icon because the status bar is hidden on
 * mobile), the command palette entry, and the security-relevant UI prompts
 * (mass-deletion confirmation, per-session E2EE password).
 */

import { Modal, Notice, Plugin, TFile, TFolder, setIcon } from 'obsidian';
import type { App } from 'obsidian';
import { SyncApi } from './api';
import type { RemoteVersionInfo } from './api';
import { SyncEngine, canonicalPath, countPendingRemoteChanges } from './syncEngine';
import type { ConflictInfo, ConflictResolution, SyncSummary } from './syncEngine';
import { currentConnectionInfo, isAutoSyncAllowed } from './connection';
import { E2eeSyncSettingTab } from './settings';
import { OnboardingWizardModal, shouldShowFirstRunWizard } from './onboarding';
import { DEFAULT_CONFIG_SYNC, DEFAULT_SETTINGS } from './types';
import type { PluginData, PluginSettings, RemoteFileInfo, SyncRecord, SyncStatus } from './types';
import type { ProgressLike } from './util';
import { appendIgnorePattern, errorMessage, findConflictCopies, formatProgress } from './util';

const STARTUP_SYNC_DELAY_MS = 4000;

/** Generic two-button confirmation dialog resolving to true (confirm) / false. */
function confirmDialog(app: App, title: string, body: string, confirmText: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: boolean) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    new (class extends Modal {
      constructor() {
        super(app);
      }
      onOpen(): void {
        this.titleEl.setText(title);
        this.contentEl.createEl('p', { text: body });
        const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
        const cancel = row.createEl('button', { text: 'Cancel' });
        const confirm = row.createEl('button', { text: confirmText, cls: 'mod-cta' });
        cancel.onclick = () => {
          settle(false);
          this.close();
        };
        confirm.onclick = () => {
          settle(true);
          this.close();
        };
      }
      onClose(): void {
        settle(false); // dismissed via Esc/backdrop — treat as "keep local files"
        super.onClose();
      }
    })().open();
  });
}

/** Build a mobile-safe password input with Show/Hide toggle (no autocapitalize/autocorrect). */
function createPasswordField(parentEl: HTMLElement, placeholder: string): HTMLInputElement {
  const wrap = parentEl.createDiv({ cls: 'e2ee-password-row' });
  const input = wrap.createEl('input', { type: 'password' });
  input.placeholder = placeholder;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocomplete', 'off');
  input.spellcheck = false;

  const toggle = wrap.createEl('button', {
    text: 'Show',
    attr: { type: 'button', 'aria-label': 'Show password' },
  });
  toggle.onclick = () => {
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    toggle.textContent = hidden ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', hidden ? 'Hide password' : 'Show password');
  };
  return input;
}

/** One-shot password prompt for session-only password mode. */
class PasswordPromptModal extends Modal {
  private settled = false;

  constructor(app: App, private readonly onSubmit: (password: string | null) => void) {
    super(app);
  }

  private settle(value: string | null): void {
    if (!this.settled) {
      this.settled = true;
      this.onSubmit(value);
    }
  }

  onOpen(): void {
    this.titleEl.setText('E2EE Sync: E2EE password required');
    this.contentEl.createEl('p', {
      text:
        'This device is configured to keep the E2EE password in memory only. ' +
        'Enter it to unlock sync for this session — it will not be written to disk.',
    });
    const input = createPasswordField(this.contentEl, 'E2EE password');
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const cancel = row.createEl('button', { text: 'Not now' });
    const unlock = row.createEl('button', { text: 'Unlock sync', cls: 'mod-cta' });
    const submit = () => {
      this.settle(input.value || null);
      this.close();
    };
    cancel.onclick = () => {
      this.settle(null);
      this.close();
    };
    unlock.onclick = submit;
    input.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter') submit();
    });
    window.setTimeout(() => input.focus(), 50);
  }

  onClose(): void {
    this.settle(null);
    super.onClose();
  }
}

/** PROB-10: integrity report with grouped issues and a repair-all action. */
class IntegrityReportModal extends Modal {
  constructor(
    app: App,
    private readonly hashMismatch: string[],
    private readonly decryptFailed: string[],
    private readonly otherFailures: string[],
    private readonly onAction: (repair: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText('E2EE Sync: integrity problems found');
    const list = (title: string, items: string[]) => {
      if (items.length === 0) return;
      this.contentEl.createEl('h4', { text: `${title} (${items.length})` });
      const ul = this.contentEl.createEl('ul');
      for (const item of items.slice(0, 20)) ul.createEl('li', { text: item });
      if (items.length > 20) ul.createEl('li', { text: `… and ${items.length - 20} more` });
    };
    list('Stored bytes do not match the server index (rollback or corruption)', this.hashMismatch);
    list('Cannot be decrypted with this device\u2019s key (wrong password or foreign key)', this.decryptFailed);
    list('Other failures', this.otherFailures);

    this.contentEl.createEl('p', {
      text:
        'Repair re-uploads the intact local copy of every affected file (version history ' +
        'advances by one). Files without a healthy local copy are skipped.',
    });
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const close = row.createEl('button', { text: 'Close' });
    const repair = row.createEl('button', { text: 'Repair from local copies', cls: 'mod-warning' });
    const done = (value: boolean) => {
      this.close();
      void this.onAction(value);
    };
    close.onclick = () => done(false);
    repair.onclick = () => done(true);
  }
}

/** IMP-2: per-conflict decision modal with diff/metadata preview. Esc/backdrop = keep both. */
class ConflictModal extends Modal {
  constructor(
    app: App,
    private readonly path: string,
    private readonly info: ConflictInfo | undefined,
    private readonly onSubmit: (choice: ConflictResolution | null) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    let settled = false;
    const settle = (value: ConflictResolution | null) => {
      if (!settled) {
        settled = true;
        this.onSubmit(value);
      }
    };
    this.titleEl.setText('E2EE Sync: conflict');
    this.contentEl.createEl('p', {
      text:
        `This device and the server both changed "${this.path}". ` +
        'Choose which version to keep — the other one will not survive this choice.',
    });
    if (this.info) {
      const fmtTime = (ms?: number) => (ms ? new Date(ms).toLocaleString() : 'unknown');
      const fmtSize = (b?: number) => (b !== undefined ? `${b} B` : '?');
      this.contentEl.createEl('p', {
        text: `Local: ${fmtSize(this.info.localSize)} (${fmtTime(this.info.localMtime)}) · Server: ${fmtSize(this.info.remoteSize)} (${fmtTime(this.info.remoteMtime)})`,
        cls: 'setting-item-description',
      });
      if (this.info.diffLines && this.info.diffLines.length > 0) {
        const box = this.contentEl.createDiv({ cls: 'e2ee-diff-box' });
        for (const line of this.info.diffLines) {
          const prefix = line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  ';
          box.createDiv({
            text: prefix + line.text,
            cls: `e2ee-diff-line e2ee-diff-${line.kind}`,
          });
        }
      }
    }
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const button = (text: string, cls: string, choice: ConflictResolution | null, confirm = false) => {
      const b = row.createEl('button', { text, cls: confirm ? 'mod-cta' : cls });
      b.onclick = () => {
        settle(choice);
        this.close();
      };
      return b;
    };
    button('Keep mine', '', 'mine');
    button('Keep remote', '', 'remote');
    button('Keep both', '', 'both', true);
    button('Skip', '', 'skip');
    this.contentEl.createEl('p', {
      text: '"Keep mine" uploads your version (the server copy is replaced). "Keep remote" discards ' +
        'your local edits. "Keep both" saves your version as a _conflict_ copy. "Skip" decides nothing ' +
        'and asks again on the next sync.',
      cls: 'setting-item-description',
    });
  }

  onClose(): void {
    this.onSubmit(null); // settled guard in onSubmit's owner maps null to keep-both
    super.onClose();
  }
}

/** Server-side archived version picker for the active note. */
class VersionHistoryModal extends Modal {
  private restoring = false;

  constructor(
    app: App,
    private readonly filePath: string,
    private readonly versions: RemoteVersionInfo[],
    private readonly onRestore: (versionId: string) => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(`E2EE Sync: version history — ${this.filePath}`);
    if (this.versions.length === 0) {
      this.contentEl.createEl('p', {
        text: 'No archived versions found on the server for this file.',
      });
      return;
    }
    this.contentEl.createEl('p', {
      text: 'Restoring replaces the current local and server copy with the selected snapshot (the current file is archived first).',
      cls: 'setting-item-description',
    });
    const list = this.contentEl.createDiv({ cls: 'e2ee-version-list' });
    for (const v of this.versions) {
      const row = list.createDiv({ cls: 'e2ee-version-row' });
      const when = new Date(v.archivedAt || v.mtime).toLocaleString();
      row.createDiv({ text: `${when} · ${v.size} B (v${v.ver || 0})` });
      const btn = row.createEl('button', { text: 'Restore' });
      btn.onclick = async () => {
        if (this.restoring) return;
        this.restoring = true;
        btn.disabled = true;
        btn.textContent = 'Restoring…';
        try {
          await this.onRestore(v.id);
          this.close();
        } catch {
          this.restoring = false;
          btn.disabled = false;
          btn.textContent = 'Restore';
        }
      };
    }
  }
}

/** Manager for *_conflict_* copies left in the vault. */
class ConflictCopiesModal extends Modal {
  constructor(
    app: App,
    private readonly items: Array<{ file: TFile; originalPath: string }>,
    private readonly onDelete: (files: TFile[]) => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText('E2EE Sync: conflict copies');
    if (this.items.length === 0) {
      this.contentEl.createEl('p', { text: 'No conflict copies found in this vault.' });
      return;
    }
    this.contentEl.createEl('p', {
      text: `Found ${this.items.length} conflict copy file(s). Open them to compare or delete unneeded copies.`,
      cls: 'setting-item-description',
    });
    const list = this.contentEl.createDiv({ cls: 'e2ee-version-list' });
    for (const item of this.items) {
      const row = list.createDiv({ cls: 'e2ee-version-row' });
      const info = row.createDiv();
      info.createDiv({ text: item.file.path });
      info.createDiv({
        text: `Original: ${item.originalPath} · ${item.file.stat.size} B`,
        cls: 'setting-item-description',
      });
      const actions = row.createDiv({ cls: 'e2ee-row-actions' });
      const openBtn = actions.createEl('button', { text: 'Open' });
      openBtn.onclick = () => {
        void this.app.workspace.getLeaf(true).openFile(item.file);
        this.close();
      };
      const delBtn = actions.createEl('button', { text: 'Delete', cls: 'mod-warning' });
      delBtn.onclick = async () => {
        delBtn.disabled = true;
        delBtn.textContent = 'Deleting…';
        await this.onDelete([item.file]);
        row.remove();
      };
    }
    const footer = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const closeBtn = footer.createEl('button', { text: 'Close' });
    const deleteAllBtn = footer.createEl('button', { text: 'Delete all', cls: 'mod-warning' });
    closeBtn.onclick = () => this.close();
    deleteAllBtn.onclick = async () => {
      const ok = await confirmDialog(
        this.app,
        'Delete all conflict copies?',
        `Move ${this.items.length} conflict copy file(s) to trash?`,
        'Delete all',
      );
      if (!ok) return;
      deleteAllBtn.disabled = true;
      await this.onDelete(this.items.map((i) => i.file));
      this.close();
    };
  }
}

export interface SyncLogEntry {
  time: string;
  status: SyncStatus;
  summary: string;
}

export default class E2eeSyncPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };
  journal: Record<string, SyncRecord> = {};
  /** IMP-6: separate journal section for the config/ server namespace. */
  configJournal: Record<string, SyncRecord> = {};
  private syncCursor: number | null = null;
  private cachedRemoteFiles: Record<string, RemoteFileInfo> | null = null;
  engine!: SyncEngine;

  /** Live password when rememberEncryptionPassword is false (never persisted). */
  sessionPassword = '';

  private statusBarEl: HTMLElement | null = null;
  private ribbonEl: HTMLElement | null = null;
  private autoSyncTimer: number | null = null;
  private readonly oneShotTimers = new Set<number>();
  private lastErrorNotice = '';
  private lastErrorSummary: string | null = null;
  private lastSyncedAt: Date | null = null;
  private currentStatus: SyncStatus = 'idle';
  private activeNotice: Notice | null = null;
  private readonly statusListeners = new Set<(status: SyncStatus) => void>();
  private readonly syncLog: SyncLogEntry[] = [];

  getSyncLog(): readonly SyncLogEntry[] {
    return this.syncLog;
  }

  private pushSyncLog(status: SyncStatus, summary: string): void {
    const time = this.formatTime(new Date());
    this.syncLog.unshift({ time, status, summary });
    if (this.syncLog.length > 20) this.syncLog.length = 20;
  }

  get isSyncing(): boolean {
    return this.engine?.isBusy || this.currentStatus === 'syncing';
  }

  onStatusChange(listener: (status: SyncStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Resolve secret reference through Obsidian's SecretStorage, or return plain value if not stored. */
  resolveSecret(val: string): string {
    if (!val) return '';
    return this.app.secretStorage?.getSecret(val) ?? val;
  }

  get effectiveApiToken(): string {
    return this.resolveSecret(this.settings.apiToken).trim();
  }

  /** The password in force right now: persisted value or the session value. */
  get effectivePassword(): string {
    const raw = this.settings.rememberEncryptionPassword
      ? this.settings.encryptionPassword
      : this.sessionPassword;
    return this.resolveSecret(raw);
  }

  async onload(): Promise<void> {
    const data = ((await this.loadData()) ?? {}) as PluginData;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(data.settings ?? {}),
      // Nested group defaults survive partial persisted configSync objects.
      configSync: { ...DEFAULT_CONFIG_SYNC, ...(data.settings?.configSync ?? {}) },
    };
    this.journal = data.journal ?? {};
    this.configJournal = data.configJournal ?? {};
    this.syncCursor = typeof data.syncCursor === 'number' ? data.syncCursor : null;
    this.cachedRemoteFiles = data.cachedRemoteFiles ?? null;

    // Migrate pre-NFC journal keys so records survive the canonicalization of
    // paths (iOS/macOS NFD spellings now share one canonical key). Records
    // from pre-v3 releases gain a zero version counter (no v3 packet seen).
    for (const key of Object.keys(this.journal)) {
      const canonical = canonicalPath(key);
      const record = this.journal[key];
      delete this.journal[key];
      if (record) {
        record.remoteVersion ??= 0;
        if (!this.journal[canonical]) this.journal[canonical] = record;
      }
    }

    this.engine = new SyncEngine({
      app: this.app,
      getSettings: () => ({
        ...this.settings,
        apiToken: this.effectiveApiToken,
        encryptionPassword: this.effectivePassword,
      }),
      getJournal: () => this.journal,
      setJournalEntry: (path, record) => {
        if (record) this.journal[path] = record;
        else delete this.journal[path];
      },
      getConfigJournal: () => this.configJournal,
      setConfigJournalEntry: (path, record) => {
        if (record) this.configJournal[path] = record;
        else delete this.configJournal[path];
      },
      getSyncCursor: () => ({ cursor: this.syncCursor, files: this.cachedRemoteFiles }),
      setSyncCursor: (cursor, files) => {
        this.syncCursor = cursor;
        this.cachedRemoteFiles = files;
      },
      persist: () => this.saveData(this.buildPersistedData()),
      setStatus: (status, message) => this.updateStatus(status, message),
      notify: (message, timeout) => new Notice(message, timeout ?? 6000),
      confirmMassDeletion: (deletedCount, localCount, pullCount) => {
        const moveHint =
          pullCount && pullCount > 0
            ? ` (along with ${pullCount} file(s) to download — this often happens when a folder was moved or renamed on another device)`
            : '';
        return confirmDialog(
          this.app,
          'E2EE Sync: mass deletion detected',
          `The server reports ${deletedCount} of your ${localCount} files as deleted${moveHint}. ` +
            'This can mean another device cleaned or reorganized the vault — or that the server (or API token) was ' +
            'compromised. "Keep my local files" cancels these deletions; the kept files are re-uploaded ' +
            'on the next sync, so nothing is lost either way.',
          'Delete as instructed',
        );
      },
      promptPassword: (reason) => this.promptForChangedPassword(reason),
      onPasswordRecovered: async (password) => {
        if (this.settings.rememberEncryptionPassword) {
          this.settings.encryptionPassword = password;
        } else {
          this.sessionPassword = password;
        }
        await this.saveSettings();
      },
      resolveConflict: (path, info) =>
        new Promise<ConflictResolution | null>((resolve) => {
          new ConflictModal(this.app, path, info, resolve).open();
        }),
      setProgress: (progress) => this.showProgress(progress),
    });

    this.addSettingTab(new E2eeSyncSettingTab(this.app, this));

    this.ribbonEl = this.addRibbonIcon('refresh-cw', 'E2EE Sync: sync now', () => {
      this.requestManualSync();
    });

    // Hidden by Obsidian on mobile — the ribbon icon mirrors the state there.
    this.statusBarEl = this.addStatusBarItem();

    this.addCommand({
      id: 'force-full-sync',
      name: 'Sync now',
      callback: () => this.requestManualSync(),
    });

    this.addCommand({
      id: 'enter-session-password',
      name: 'Enter the E2EE password for this session',
      checkCallback: (checking) => {
        if (this.settings.rememberEncryptionPassword || this.sessionPassword) return false;
        if (!checking) this.promptForSessionPassword(true);
        return true;
      },
    });

    this.addCommand({
      id: 'verify-vault-integrity',
      name: 'Verify vault integrity',
      callback: () => this.runIntegrityCheck(),
    });

    this.addCommand({
      id: 'restore-from-server',
      name: 'Restore from server',
      callback: () => void this.runRestoreFromServer(),
    });

    this.addCommand({
      id: 'restore-note-version',
      name: 'Restore previous version of active note',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) void this.runRestoreNoteVersion(file);
        return true;
      },
    });

    this.addCommand({
      id: 'manage-conflict-copies',
      name: 'Manage conflict copies',
      callback: () => this.openConflictCopiesManager(),
    });

    this.addCommand({
      id: 'open-setup-wizard',
      name: 'Open setup wizard',
      callback: () => this.openOnboardingWizard(),
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, abstractFile) => {
        if (!(abstractFile instanceof TFile) && !(abstractFile instanceof TFolder)) return;
        const cfgPrefix = `${this.app.vault.configDir}/`;
        if (abstractFile.path === this.app.vault.configDir || abstractFile.path.startsWith(cfgPrefix)) return;
        menu.addItem((item) => {
          item
            .setTitle('Exclude from E2EE Sync')
            .setIcon('eye-off')
            .onClick(async () => {
              const res = appendIgnorePattern(
                this.settings.ignorePatterns,
                abstractFile.path,
                abstractFile instanceof TFolder,
              );
              if (!res.added) {
                new Notice(`E2EE Sync: "${res.pattern}" is already excluded.`, 3500);
                return;
              }
              this.settings.ignorePatterns = res.next;
              await this.saveSettings();
              new Notice(`E2EE Sync: excluded "${res.pattern}" from sync.`, 4000);
            });
        });
      }),
    );

    // Event subscriptions happen only once the vault is fully loaded,
    // otherwise initial indexing would masquerade as thousands of edits.
    this.app.workspace.onLayoutReady(() => this.onLayoutReady());

    this.updateStatus('idle');
  }

  onunload(): void {
    // Persist any journal mutations since the last engine flush (up to 19 ops
    // can otherwise be lost when Obsidian closes mid-sync).
    void this.saveData(this.buildPersistedData()).catch(() => {});
    this.engine?.dispose();
    if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
    for (const t of this.oneShotTimers) window.clearTimeout(t);
    this.oneShotTimers.clear();
  }

  // ------------------------------------------------------------- settings

  private buildPersistedData(): PluginData {
    const settings: PluginSettings = {
      ...this.settings,
      encryptionPassword: this.settings.rememberEncryptionPassword
        ? this.settings.encryptionPassword
        : '', // session-only mode: the password never reaches data.json
    };
    return {
      settings,
      journal: this.journal,
      configJournal: this.configJournal,
      syncCursor: this.syncCursor,
      cachedRemoteFiles: this.cachedRemoteFiles,
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.buildPersistedData());
  }

  /**
   * PROB-1: a password change no longer resets the journal — it streams a
   * coordinated rotation (seed new verifier → re-encrypt every live file with
   * version counters carried over → drop the old verifier). Other devices are
   * prompted for the new password on their next sync. The journal survives.
   */
  async onEncryptionPasswordChanged(oldPassword: string): Promise<void> {
    const newPassword = this.effectivePassword;
    if (!oldPassword || oldPassword === newPassword || Object.keys(this.journal).length === 0) {
      await this.saveSettings();
      return;
    }
    const confirmed = await confirmDialog(
      this.app,
      'E2EE Sync: rotate the vault encryption key?',
      'Every file on the server will be downloaded, re-encrypted with the new password and ' +
        're-uploaded (version history is preserved). Run this on the most up-to-date device first; ' +
        'other devices will ask for the new password on their next sync. Keep the device awake ' +
        'until the rotation finishes.',
      'Rotate now',
    );
    if (!confirmed) {
      // Declined: restore the previous password.
      if (this.settings.rememberEncryptionPassword) {
        this.settings.encryptionPassword = oldPassword;
      } else {
        this.sessionPassword = oldPassword;
        this.settings.encryptionPassword = '';
      }
      await this.saveSettings();
      new Notice('E2EE Sync: rotation cancelled — the previous password stays in force.', 8000);
      return;
    }

    this.updateStatus('syncing', 'rotating encryption keys…');
    this.activeNotice = new Notice('E2EE Sync: rotating encryption keys…', 0);
    try {
      await this.engine.rotatePassword(oldPassword, newPassword);
      this.updateStatus('synced');
      this.finishActiveNotice('E2EE Sync: encryption key rotation complete.', 4000);
      this.setAutoSync(this.settings.autoSyncMinutes);
      this.engine.requestSync();
    } catch (error) {
      // Fail-closed: restore the old password, nothing was modified.
      if (this.settings.rememberEncryptionPassword) {
        this.settings.encryptionPassword = oldPassword;
      } else {
        this.sessionPassword = oldPassword;
        this.settings.encryptionPassword = '';
      }
      await this.saveSettings();
      this.updateStatus('error', errorMessage(error));
      this.finishActiveNotice(`E2EE Sync: rotation failed — ${errorMessage(error)}`, 8000);
    }
  }

  /** Engine callback: verifiers of unknown keys exist — the password changed elsewhere. */
  private async promptForChangedPassword(reason: 'changed' | 'wrong'): Promise<string | null> {
    const app = this.app;
    const title = reason === 'changed'
      ? 'E2EE Sync: the E2EE password was changed on another device'
      : 'E2EE Sync: this E2EE password does not match the vault';
    return new Promise((resolve) => {
      let settled = false;
      const settle = (value: string | null) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      new (class extends Modal {
        constructor() {
          super(app);
        }
        onOpen(): void {
          this.titleEl.setText(title);
          this.contentEl.createEl('p', {
            text:
              'Enter the current E2EE password to unlock sync for this vault. ' +
              'Nothing is uploaded until the password is confirmed against the server verifier.',
          });
          const input = createPasswordField(this.contentEl, 'Current E2EE password');
          const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
          const cancel = row.createEl('button', { text: 'Not now' });
          const unlock = row.createEl('button', { text: 'Unlock sync', cls: 'mod-cta' });
          const submit = () => {
            settle(input.value || null);
            this.close();
          };
          cancel.onclick = () => {
            settle(null);
            this.close();
          };
          unlock.onclick = submit;
          input.addEventListener('keydown', (evt) => {
            if (evt.key === 'Enter') submit();
          });
          window.setTimeout(() => input.focus(), 50);
        }
        onClose(): void {
          settle(null);
          super.onClose();
        }
      })().open();
    });
  }

  // ------------------------------------------------------------- syncing

  requestManualSync(): void {
    if (!this.settings.serverUrl || !this.effectiveApiToken) {
      new Notice('E2EE Sync: set the server URL and API token in the plugin settings first.', 6000);
      return;
    }
    if (!this.effectivePassword) {
      if (this.settings.rememberEncryptionPassword) {
        new Notice('E2EE Sync: set your E2EE password in plugin settings first.', 6000);
      } else {
        this.promptForSessionPassword(true);
      }
      return;
    }
    if (this.engine.isBusy) {
      new Notice('E2EE Sync: sync already in progress.', 3500);
      return;
    }
    this.lastErrorNotice = '';
    const notice = new Notice('E2EE Sync: syncing…', 0);
    this.activeNotice = notice;
    void this.runManualSyncWithNotice(notice);
  }

  private async runManualSyncWithNotice(notice: Notice): Promise<void> {
    // Interactive run: conflict modals are allowed without the batch limit.
    const summary = await this.engine.runFullSync(true);
    if (this.activeNotice !== notice) {
      notice.hide();
      return;
    }
    if (summary) {
      const hasFailures = summary.failures.length > 0;
      this.finishActiveNotice(this.formatSyncSummary(summary), hasFailures ? 7000 : 3500);
    } else {
      const err = this.lastErrorSummary ?? 'sync failed — check your settings and connection.';
      this.finishActiveNotice(`E2EE Sync: ${err}`, 7000);
    }
  }

  private formatSyncSummary(summary: SyncSummary): string {
    const parts: string[] = [];
    if (summary.pushed > 0) parts.push(`${summary.pushed} uploaded`);
    if (summary.pulled > 0) parts.push(`${summary.pulled} downloaded`);
    if (summary.moved > 0) parts.push(`${summary.moved} moved`);
    const deleted = summary.deletedLocal + summary.deletedRemote;
    if (deleted > 0) parts.push(`${deleted} deleted`);
    if (summary.merged > 0) parts.push(`${summary.merged} auto-merged`);
    if (summary.conflicts > 0) parts.push(`${summary.conflicts} conflict(s)`);
    if (summary.skipped > 0) parts.push(`${summary.skipped} skipped`);
    if (summary.failures.length > 0) parts.push(`${summary.failures.length} failed`);
    return parts.length === 0
      ? 'E2EE Sync: already up to date.'
      : `E2EE Sync: sync complete (${parts.join(', ')}).`;
  }

  private finishActiveNotice(message: string, durationMs: number): void {
    const notice = this.activeNotice;
    this.activeNotice = null;
    if (!notice) {
      new Notice(message, durationMs);
      return;
    }
    notice.setMessage(message);
    const timer = window.setTimeout(() => {
      this.oneShotTimers.delete(timer);
      notice.hide();
    }, durationMs);
    this.oneShotTimers.add(timer);
  }

  private clearActiveNotice(): void {
    if (this.activeNotice) {
      this.activeNotice.hide();
      this.activeNotice = null;
    }
  }

  /** PROB-10: verify every remote entry (hash + decryptability), offer repair. */
  async runIntegrityCheck(): Promise<void> {
    if (!this.settings.serverUrl || !this.effectiveApiToken || !this.effectivePassword) {
      new Notice('E2EE Sync: configure the plugin before verifying integrity.', 6000);
      return;
    }
    if (this.engine.isBusy) {
      new Notice('E2EE Sync: another sync operation is already in progress.', 3500);
      return;
    }
    this.lastErrorNotice = '';
    this.activeNotice = new Notice('E2EE Sync: verifying vault integrity…', 0);
    this.updateStatus('syncing', 'verifying vault integrity…');
    const report = await this.engine.verifyIntegrity();
    if (!report) {
      const err = this.lastErrorSummary ?? 'integrity verification failed — check connection and settings.';
      this.updateStatus('error', err);
      this.finishActiveNotice(`E2EE Sync: ${err}`, 7000);
      return;
    }

    const issues = [...report.hashMismatch, ...report.decryptFailed];
    if (issues.length === 0 && report.failures.length === 0) {
      this.updateStatus('synced');
      this.finishActiveNotice(
        `E2EE Sync: integrity verified (${report.checked} file(s) checked, no issues).`,
        4000,
      );
      return;
    }

    const problemCount = issues.length + report.failures.length;
    this.updateStatus('error', `${problemCount} integrity problem(s)`);
    this.finishActiveNotice(`E2EE Sync: found ${problemCount} integrity problem(s).`, 6000);
    new IntegrityReportModal(
      this.app,
      report.hashMismatch,
      report.decryptFailed,
      report.failures.map((f) => `${f.path} — ${f.error}`),
      (repair) => {
        if (!repair) return;
        if (this.engine.isBusy) {
          new Notice('E2EE Sync: another sync operation is already in progress.', 3500);
          return;
        }
        this.activeNotice = new Notice('E2EE Sync: repairing damaged files…', 0);
        this.updateStatus('syncing', 'repairing…');
        void (async () => {
          try {
            const { repaired, skipped } = await this.engine.repairPaths(issues);
          this.updateStatus(
            repaired.length > 0 && skipped.length === 0 ? 'synced' : 'error',
            skipped.length > 0 ? `${skipped.length} repair(s) skipped` : undefined,
          );
          this.finishActiveNotice(
            `E2EE Sync: repaired ${repaired.length} file(s) from local copies` +
              (skipped.length > 0 ? `; ${skipped.length} skipped (no intact local copy: ${skipped.slice(0, 3).join(', ')}…)` : '.'),
            skipped.length > 0 ? 8000 : 4000,
          );
        } catch (error) {
          const msg = errorMessage(error);
          this.updateStatus('error', msg);
          this.finishActiveNotice(`E2EE Sync: repair failed — ${msg}`, 7000);
        }
        })();
      },
    ).open();
  }

  /** Ask for the password when session-only mode has nothing in memory. */
  private promptForSessionPassword(interactive = false): void {
    if (this.settings.rememberEncryptionPassword) {
      if (interactive) {
        new Notice('E2EE Sync: password persistence is enabled in settings.', 4000);
      }
      return;
    }
    if (this.sessionPassword) {
      if (interactive) {
        new Notice('E2EE Sync: session password is already unlocked.', 4000);
      }
      return;
    }
    new PasswordPromptModal(this.app, (password) => {
      if (!password) {
        this.updateStatus('error', 'E2EE password not entered (session-only mode)');
        if (interactive) {
          new Notice('E2EE Sync: unlock cancelled — enter password to sync.', 4000);
        }
        void this.checkPendingRemoteChangesWhileLocked();
        return;
      }
      this.sessionPassword = password;
      new Notice('E2EE Sync: session unlocked — starting sync…', 3500);
      this.setAutoSync(this.settings.autoSyncMinutes);
      this.engine.requestSync();
    }).open();
  }

  /**
   * IMP-4: explicit fresh-clone path — wipe this device's journal and pull
   * every live file. The engine reports the dry-run count into the dialog.
   */
  async runRestoreFromServer(): Promise<void> {
    if (!this.settings.serverUrl || !this.effectiveApiToken || !this.effectivePassword) {
      new Notice('E2EE Sync: configure the plugin before restoring.', 6000);
      return;
    }
    if (this.engine.isBusy) {
      new Notice('E2EE Sync: another sync operation is already in progress.', 3500);
      return;
    }
    this.lastErrorNotice = '';
    this.activeNotice = new Notice('E2EE Sync: fetching server index…', 0);
    this.updateStatus('syncing', 'preparing restore…');
    let cancelled = false;
    const result = await this.engine.restoreFromServer(async (liveCount) => {
      this.clearActiveNotice();
      const ok = await confirmDialog(
        this.app,
        'E2EE Sync: restore from server?',
        `The server holds ${liveCount} file(s). This wipes this device's sync journal and re-downloads ` +
          'everything from scratch. Local files are never deleted — files that already exist are ' +
          'overwritten with the server copy, and files the server does not have stay where they are. ' +
          'Use this on a new or broken device.',
        'Restore now',
      );
      if (ok) {
        this.activeNotice = new Notice(`E2EE Sync: restoring ${liveCount} file(s)…`, 0);
      } else {
        cancelled = true;
      }
      return ok;
    });
    if (!result) {
      if (cancelled) {
        this.finishActiveNotice('E2EE Sync: restore cancelled.', 3500);
      } else {
        const err = this.lastErrorSummary ?? 'restore failed — check connection and settings.';
        this.finishActiveNotice(`E2EE Sync: ${err}`, 7000);
      }
      return;
    }
    this.finishActiveNotice(
      `E2EE Sync: restore finished — ${result.pulled} file(s) downloaded` +
        (result.failures > 0 ? `, ${result.failures} failed.` : '.'),
      result.failures > 0 ? 7000 : 4000,
    );
  }

  /** Fetch archived server snapshots for a note and open the picker modal. */
  async runRestoreNoteVersion(file: TFile): Promise<void> {
    if (!this.isConfigured()) {
      new Notice('E2EE Sync: configure Server URL, API token, and E2EE password first.', 6000);
      return;
    }
    if (this.engine.isBusy) {
      new Notice('E2EE Sync: another sync operation is already in progress.', 3500);
      return;
    }
    const notice = new Notice(`E2EE Sync: loading version history for ${file.name}…`, 0);
    try {
      const versions = await this.engine.listRemoteVersions(file.path);
      notice.hide();
      new VersionHistoryModal(this.app, file.path, versions, async (versionId) => {
        const restoreNotice = new Notice(`E2EE Sync: restoring ${file.name}…`, 0);
        try {
          await this.engine.restoreRemoteVersion(file.path, versionId);
          restoreNotice.setMessage(`E2EE Sync: restored "${file.path}".`);
          window.setTimeout(() => restoreNotice.hide(), 4000);
        } catch (error) {
          restoreNotice.setMessage(`E2EE Sync: restore failed — ${errorMessage(error)}`);
          window.setTimeout(() => restoreNotice.hide(), 7000);
          throw error;
        }
      }).open();
    } catch (error) {
      notice.setMessage(`E2EE Sync: could not load versions — ${errorMessage(error)}`);
      window.setTimeout(() => notice.hide(), 7000);
    }
  }

  /** Find and manage *_conflict_* copies in the vault. */
  openConflictCopiesManager(): void {
    const matches = findConflictCopies(this.app.vault.getFiles());
    new ConflictCopiesModal(this.app, matches, async (files) => {
      let deleted = 0;
      for (const f of files) {
        try {
          await this.app.fileManager.trashFile(f);
          deleted++;
        } catch {
          /* skip individual failures */
        }
      }
      new Notice(`E2EE Sync: moved ${deleted} conflict copy file(s) to trash.`, 4000);
    }).open();
  }

  /** (Re)install the periodic sync timer; minutes <= 0 disables it. */
  setAutoSync(minutes: number): void {
    if (this.autoSyncTimer !== null) {
      window.clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    const m = Math.min(Math.max(Math.floor(minutes), 0), 1440);
    if (m <= 0 || !this.isConfigured()) return;
    this.autoSyncTimer = window.setInterval(() => {
      if (!this.isAutoSyncAllowedNow()) return;
      this.engine.requestSync();
    }, m * 60_000);
  }

  /**
   * IMP-8 gate for non-manual syncs (periodic timer, startup sync). Manual
   * syncs bypass it — the user asked explicitly. When the platform exposes
   * no connection type the gate never blocks (documented, not guessed).
   */
  private isAutoSyncAllowedNow(): boolean {
    const allowed = isAutoSyncAllowed(this.settings.wifiOnly, currentConnectionInfo());
    if (!allowed) {
      this.updateStatus('offline', 'auto-sync skipped — metered connection (Wi-Fi only is on)');
    }
    return allowed;
  }

  openOnboardingWizard(): void {
    new OnboardingWizardModal(
      this.app,
      {
        serverUrl: this.settings.serverUrl,
        apiToken: this.effectiveApiToken,
        encryptionPassword: this.effectivePassword,
        rememberEncryptionPassword: this.settings.rememberEncryptionPassword,
      },
      async (result) => {
        this.settings.serverUrl = result.serverUrl;
        this.settings.apiToken = result.apiToken;
        this.settings.rememberEncryptionPassword = result.rememberEncryptionPassword;
        if (result.rememberEncryptionPassword) {
          this.settings.encryptionPassword = result.encryptionPassword;
          this.sessionPassword = '';
        } else {
          this.settings.encryptionPassword = '';
          this.sessionPassword = result.encryptionPassword;
        }
        this.settings.onboardingCompleted = true;
        await this.saveSettings();
        this.setAutoSync(this.settings.autoSyncMinutes);

        if (result.action === 'sync') {
          this.requestManualSync();
        } else if (result.action === 'restore') {
          await this.runRestoreFromServer();
        } else {
          new Notice('E2EE Sync: setup saved.', 3500);
        }
      },
      async () => {
        this.settings.onboardingCompleted = true;
        await this.saveSettings();
        new Notice('E2EE Sync: you can open the setup wizard anytime from Settings or the Command Palette.', 4000);
      },
    ).open();
  }

  private isConfigured(): boolean {
    const s = this.settings;
    return Boolean(s.serverUrl && this.effectiveApiToken && this.effectivePassword);
  }

  private onLayoutReady(): void {
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (file instanceof TFile) this.engine.onLocalCreated(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) this.engine.onLocalModified(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (file instanceof TFile) this.engine.onLocalDeleted(file.path);
      }),
    );
    // rename == DELETE oldPath + UPLOAD newPath (handled by the sync rules).
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFile) this.engine.onLocalRenamed(oldPath, file.path);
      }),
    );

    if (shouldShowFirstRunWizard(this.settings)) {
      const timer = window.setTimeout(() => {
        this.oneShotTimers.delete(timer);
        this.openOnboardingWizard();
      }, 800);
      this.oneShotTimers.add(timer);
    }

    if (this.settings.serverUrl && this.effectiveApiToken) {
      if (!this.effectivePassword && !this.settings.rememberEncryptionPassword) {
        void this.checkPendingRemoteChangesWhileLocked();
        this.promptForSessionPassword();
        return;
      }
      this.setAutoSync(this.settings.autoSyncMinutes);
      const timer = window.setTimeout(() => {
        this.oneShotTimers.delete(timer);
        if (!this.isAutoSyncAllowedNow()) return;
        this.engine.requestSync();
      }, STARTUP_SYNC_DELAY_MS);
      this.oneShotTimers.add(timer);
    }
  }

  // ------------------------------------------------------------- status ui

  /**
   * IMP-3: live cycle progress in the status bar (and the ribbon label, since
   * the status bar is hidden on mobile) while the engine is mid-run. The
   * status class stays 'syncing'; the next updateStatus() call resets the text.
   */
  private async checkPendingRemoteChangesWhileLocked(): Promise<void> {
    if (this.effectivePassword || !this.settings.serverUrl || !this.effectiveApiToken) return;
    try {
      const api = new SyncApi(this.settings.serverUrl, this.effectiveApiToken);
      const { index } = await api.getIndex();
      if (this.effectivePassword) return; // unlocked while request was in flight
      const pending = countPendingRemoteChanges(index.files ?? {}, this.journal, this.configJournal);
      const msg = pending > 0
        ? `locked — ${pending} remote update(s) waiting (click to unlock)`
        : 'locked — up to date (click to unlock)';
      this.updateStatus('idle', msg);
    } catch {
      // Silent background probe while locked: ignore transient offline errors.
    }
  }

  private showProgress(progress: ProgressLike): void {
    const text = formatProgress(progress);
    if (this.statusBarEl) this.statusBarEl.setText(`E2EE Sync: ${text}`);
    if (this.ribbonEl) this.ribbonEl.setAttribute('aria-label', `E2EE Sync: ${text}`);
    if (this.activeNotice) this.activeNotice.setMessage(`E2EE Sync: ${text}`);
  }

  private formatTime(date: Date): string {
    return date.toTimeString().slice(0, 5);
  }

  private updateStatus(status: SyncStatus, message?: string): void {
    this.currentStatus = status;
    const icons: Record<SyncStatus, string> = {
      idle: 'refresh-cw',
      syncing: 'refresh-cw',
      synced: 'check',
      error: 'alert-triangle',
      offline: 'cloud-off',
    };

    if (status === 'synced') {
      this.lastSyncedAt = new Date();
      this.lastErrorSummary = null;
      this.lastErrorNotice = '';
      this.pushSyncLog(status, message ?? 'Synced');
    } else if ((status === 'error' || status === 'offline') && message) {
      this.lastErrorSummary = message;
      this.pushSyncLog(status, message);
    }

    const syncedTime = this.lastSyncedAt ? this.formatTime(this.lastSyncedAt) : null;
    const labels: Record<SyncStatus, string> = {
      idle: 'idle',
      syncing: 'syncing…',
      synced: syncedTime ? `synced ${syncedTime}` : 'synced',
      error: 'error',
      offline: 'offline',
    };

    const tooltip =
      message
        ? `E2EE Sync: ${message}`
        : status === 'synced' && syncedTime
          ? `E2EE Sync: last synced at ${syncedTime}`
          : this.lastErrorSummary && status !== 'syncing'
            ? `E2EE Sync: ${labels[status]} (last error: ${this.lastErrorSummary})`
            : `E2EE Sync: ${labels[status]}`;

    if (this.ribbonEl) {
      setIcon(this.ribbonEl, icons[status]);
      this.ribbonEl.className = `clickable-icon ribbon-clickable e2ee-ribbon-${status}`;
      this.ribbonEl.setAttribute('aria-label', tooltip);
      this.ribbonEl.setAttribute('title', tooltip);
    }

    if (this.statusBarEl) {
      this.statusBarEl.setText(`E2EE Sync: ${labels[status]}`);
      this.statusBarEl.className = `status-bar-item e2ee-${status}`;
      this.statusBarEl.setAttribute('aria-label', tooltip);
      this.statusBarEl.setAttribute('title', tooltip);
    }

    if ((status === 'error' || status === 'offline') && message && !this.activeNotice && message !== this.lastErrorNotice) {
      this.lastErrorNotice = message;
      new Notice(`E2EE Sync: ${message}`, 7000);
    }

    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
}
