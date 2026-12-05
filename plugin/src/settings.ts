/**
 * Settings tab — fully declarative (Obsidian 1.13.2+ settings API).
 *
 * getSettingDefinitions() drives rendering AND settings search; value
 * persistence goes through getControlValue/setControlValue, which map control
 * keys onto PluginSettings fields. Side effects (auto-sync timer reinstall,
 * password-change journal reset) are applied in setControlValue.
 */

import { Modal, Notice, PluginSettingTab } from 'obsidian';
import type { App, Setting, SettingDefinitionItem } from 'obsidian';
import * as qrcodeNs from 'qrcode-generator';
const qrcode = (qrcodeNs as unknown as { default?: typeof qrcodeNs }).default ?? qrcodeNs;
import { SyncApi } from './api';
import { deriveKey, deriveKeyMaterial, saltFromVaultId, toHex } from './crypto';
import type E2eeSyncPlugin from './main';
import { decodeConnectionProfile, encodeConnectionProfile, errorMessage, validateServerUrl } from './util';

class SetupQrModal extends Modal {
  constructor(app: App, private readonly code: string) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText('E2EE Sync: connection setup');
    this.contentEl.createEl('p', {
      text: 'Scan this QR code or copy the setup string to another device (excludes your E2EE password).',
      cls: 'setting-item-description',
    });

    const qr = qrcode(0, 'M');
    qr.addData(this.code);
    qr.make();
    const count = qr.getModuleCount();
    const pad = 2;
    const size = count + pad * 2;

    const wrap = this.contentEl.createDiv({ cls: 'e2ee-qr-wrap' });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('width', '220');
    svg.setAttribute('height', '220');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Connection setup QR code');

    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('width', String(size));
    bg.setAttribute('height', String(size));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (!qr.isDark(r, c)) continue;
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', String(c + pad));
        rect.setAttribute('y', String(r + pad));
        rect.setAttribute('width', '1');
        rect.setAttribute('height', '1');
        rect.setAttribute('fill', '#000000');
        svg.appendChild(rect);
      }
    }
    wrap.appendChild(svg);

    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const closeBtn = row.createEl('button', { text: 'Close' });
    const copyBtn = row.createEl('button', { text: 'Copy code', cls: 'mod-cta' });
    closeBtn.onclick = () => this.close();
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(this.code);
        new Notice('E2EE Sync: setup code copied to clipboard.', 3500);
      } catch (error) {
        new Notice(`E2EE Sync: copy failed — ${errorMessage(error)}`, 6000);
      }
    };
  }
}

class ImportSetupModal extends Modal {
  constructor(app: App, private readonly onImport: (raw: string) => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText('E2EE Sync: import connection setup');
    this.contentEl.createEl('p', {
      text: 'Paste the "e2ee-sync-v1:..." setup code copied from another device. You will still enter your E2EE password separately.',
    });
    const input = this.contentEl.createEl('textarea', {
      cls: 'e2ee-setup-textarea',
      attr: { rows: '3', placeholder: 'e2ee-sync-v1:...' },
    });
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const cancel = row.createEl('button', { text: 'Cancel' });
    const apply = row.createEl('button', { text: 'Import', cls: 'mod-cta' });
    cancel.onclick = () => this.close();
    apply.onclick = async () => {
      try {
        await this.onImport(input.value);
        this.close();
      } catch (error) {
        new Notice(`E2EE Sync: ${errorMessage(error)}`, 6000);
      }
    };
    window.setTimeout(() => input.focus(), 50);
  }
}

const INTRO_TEXT =
  'Files are encrypted on this device before upload; file paths, sizes, and timestamps remain visible to the server.';

export class E2eeSyncSettingTab extends PluginSettingTab {
  private isTestingConnection = false;
  private testConnBtn: HTMLButtonElement | null = null;
  private syncNowBtn: HTMLButtonElement | null = null;
  private verifyBtn: HTMLButtonElement | null = null;
  private restoreBtn: HTMLButtonElement | null = null;
  private pendingSave: Promise<void> = Promise.resolve();

  constructor(app: App, private readonly plugin: E2eeSyncPlugin) {
    super(app, plugin);
  }

  private enqueueSave(task: () => Promise<void>): void {
    this.pendingSave = this.pendingSave.then(task, task);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        type: 'group',
        heading: 'Connection & Sync',
        items: [
          { name: 'End-to-end encryption', desc: INTRO_TEXT },
          {
            name: 'Server URL',
            desc: 'Base URL of your sync server (HTTPS required for remote hosts).',
            control: {
              type: 'text',
              key: 'serverUrl',
              placeholder: 'https://sync.example.com',
              validate: (value) => validateServerUrl(String(value)) ?? undefined,
            },
          },
          {
            name: 'API token',
            desc: 'Bearer token configured on your server.',
            render: (setting) => {
              this.renderSecretInput(setting, {
                key: 'apiToken',
                placeholder: 'Paste API token',
                value: this.plugin.settings.apiToken,
              });
            },
          },
          {
            name: 'E2EE password',
            desc: 'Never sent to the server. All devices must use the same password; changing it re-encrypts remote files.',
            render: (setting) => {
              this.renderSecretInput(setting, {
                key: 'encryptionPassword',
                placeholder: 'Enter E2EE password',
                value: this.plugin.effectivePassword,
              });
            },
          },
          {
            name: 'Auto-sync interval (minutes)',
            desc: 'Sync automatically every N minutes (1–1440). Set 0 to disable.',
            control: {
              type: 'number',
              key: 'autoSyncMinutes',
              min: 0,
              max: 1440,
              validate: (value) => {
                const n = Number(value);
                if (!Number.isInteger(n) || n < 0 || n > 1440) {
                  return 'Enter an integer between 0 and 1440.';
                }
                return undefined;
              },
            },
          },
          {
            name: 'Actions',
            desc: 'Verify your server connection or start a sync now.',
            render: (setting) => {
              setting.addButton((btn) => {
                btn.setButtonText('Test connection').onClick(() => {
                  void this.runConnectionTest();
                });
                this.testConnBtn = btn.buttonEl;
              });
              setting.addButton((btn) => {
                btn
                  .setButtonText('Sync now')
                  .setCta()
                  .onClick(() => {
                    void this.pendingSave.then(() => {
                      this.plugin.requestManualSync();
                    });
                  });
                this.syncNowBtn = btn.buttonEl;
              });
              this.refreshActionButtons();
              const unsub = this.plugin.onStatusChange(() => this.refreshActionButtons());
              return () => {
                unsub();
                this.testConnBtn = null;
                this.syncNowBtn = null;
              };
            },
          },
        ],
      },
      {
        type: 'page',
        name: 'Advanced',
        desc: 'Session password, Wi-Fi only, ignore patterns, auto-merge, and hidden config sync.',
        items: [
          {
            type: 'group',
            heading: 'Security & Network',
            items: [
              {
                name: 'Keep E2EE password on this device',
                desc: 'When off, the password stays in memory only and is asked again after each restart.',
                control: {
                  type: 'toggle',
                  key: 'rememberEncryptionPassword',
                },
              },
              {
                name: 'Sync only on Wi-Fi',
                desc: 'Skip automatic syncs on metered connections (supported on Android; manual syncs always run).',
                control: {
                  type: 'toggle',
                  key: 'wifiOnly',
                },
              },
            ],
          },
          {
            type: 'group',
            heading: 'Exclusions & Conflicts',
            items: [
              {
                name: 'Ignore patterns',
                desc: 'One glob per line (merged with .syncignore). Ignored paths never sync or delete.',
                control: {
                  type: 'textarea',
                  key: 'ignorePatterns',
                  placeholder: 'private/\n*.bak',
                },
              },
              {
                name: 'Auto-merge Markdown conflicts',
                desc: 'Experimental: merges non-overlapping edits automatically (stores last synced note text in plugin data).',
                control: {
                  type: 'toggle',
                  key: 'enableMarkdownAutoMerge',
                },
              },
              {
                name: 'Conflicts & exclusions',
                desc:
                  'Unmerged conflicts keep both copies. ' +
                  `The ${this.app.vault.configDir}/ and .trash/ folders are excluded unless enabled below.`,
              },
            ],
          },
          {
            type: 'group',
            heading: 'Hidden Configuration Sync (experimental)',
            items: [
              {
                name: 'Sync hidden configuration',
                desc: `Sync selected settings, themes, and plugins from ${this.app.vault.configDir}/.`,
                control: {
                  type: 'toggle',
                  key: 'configSync.enabled',
                },
              },
            ],
          },
          {
            type: 'group',
            heading: 'Synced configuration items',
            visible: () => this.plugin.settings.configSync.enabled,
            items: [
              {
                name: 'appearance.json',
                desc: 'Theme selection and appearance settings.',
                control: { type: 'toggle', key: 'configSync.appearance' },
              },
              {
                name: 'app.json',
                desc: 'Core app settings.',
                control: { type: 'toggle', key: 'configSync.app' },
              },
              {
                name: 'hotkeys.json',
                desc: 'Custom keyboard shortcuts.',
                control: { type: 'toggle', key: 'configSync.hotkeys' },
              },
              {
                name: 'snippets/',
                desc: 'CSS snippets.',
                control: { type: 'toggle', key: 'configSync.snippets' },
              },
              {
                name: 'themes/',
                desc: 'Installed themes.',
                control: { type: 'toggle', key: 'configSync.themes' },
              },
              {
                name: 'Plugin code',
                desc: 'Installed plugin bundles (main.js, manifest.json, styles.css).',
                control: { type: 'toggle', key: 'configSync.pluginCode' },
              },
              {
                name: 'Plugin data (plugins/<id>/data.json)',
                desc: 'Caution: may contain device-local tokens or secrets. Off by default.',
                control: { type: 'toggle', key: 'configSync.pluginData' },
              },
              {
                name: 'workspace.json',
                desc: 'Caution: open tabs and layout are per-device. Off by default.',
                control: { type: 'toggle', key: 'configSync.workspace' },
              },
            ],
          },
          {
            type: 'group',
            heading: 'Device Onboarding & Recovery',
            items: [
              {
                name: 'Connection setup',
                desc: 'Copy Server URL and API token to another device (excludes your E2EE password).',
                render: (setting) => {
                  setting.addButton((btn) => {
                    btn.setButtonText('Copy setup').onClick(() => {
                      void this.copySetupCode();
                    });
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText('Import setup').onClick(() => {
                      new ImportSetupModal(this.app, (raw) => this.importSetupCode(raw)).open();
                    });
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText('Setup wizard').onClick(() => {
                      this.plugin.openOnboardingWizard();
                    });
                  });
                },
              },
              {
                name: 'Maintenance',
                desc: 'Check remote file hashes/decryption or re-download everything from the server.',
                render: (setting) => {
                  setting.addButton((btn) => {
                    btn.setButtonText('Verify integrity').onClick(() => {
                      void this.plugin.runIntegrityCheck();
                    });
                    this.verifyBtn = btn.buttonEl;
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText('Restore from server').onClick(() => {
                      void this.plugin.runRestoreFromServer();
                    });
                    this.restoreBtn = btn.buttonEl;
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText('Conflict copies').onClick(() => {
                      this.plugin.openConflictCopiesManager();
                    });
                  });
                  this.refreshActionButtons();
                  const unsub = this.plugin.onStatusChange(() => this.refreshActionButtons());
                  return () => {
                    unsub();
                    this.verifyBtn = null;
                    this.restoreBtn = null;
                  };
                },
              },
              {
                name: 'Recent sync activity',
                desc: 'Latest sync outcomes for this session.',
                render: (setting) => {
                  const box = setting.settingEl.createDiv({ cls: 'e2ee-sync-log' });
                  const renderLog = () => {
                    box.empty();
                    const entries = this.plugin.getSyncLog();
                    if (entries.length === 0) {
                      box.createDiv({ text: 'No sync activity recorded yet.', cls: 'e2ee-sync-log-row' });
                      return;
                    }
                    for (const entry of entries) {
                      box.createDiv({
                        text: `[${entry.time}] ${entry.status}: ${entry.summary}`,
                        cls: 'e2ee-sync-log-row',
                      });
                    }
                  };
                  renderLog();
                  const unsub = this.plugin.onStatusChange(renderLog);
                  return unsub;
                },
              },
            ],
          },
        ],
      },
    ];
  }

  private async copySetupCode(): Promise<void> {
    await this.pendingSave;
    const url = this.plugin.settings.serverUrl.trim();
    const token = this.plugin.effectiveApiToken;
    if (!url || !token) {
      new Notice('E2EE Sync: enter Server URL and API token first.', 5000);
      return;
    }
    const urlProblem = validateServerUrl(url);
    if (urlProblem) {
      new Notice(`E2EE Sync: ${urlProblem}`, 6000);
      return;
    }
    try {
      const code = encodeConnectionProfile({ serverUrl: url, apiToken: token });
      await navigator.clipboard.writeText(code).catch(() => {});
      new SetupQrModal(this.app, code).open();
    } catch (error) {
      new Notice(`E2EE Sync: could not generate setup code — ${errorMessage(error)}`, 6000);
    }
  }

  private async importSetupCode(raw: string): Promise<void> {
    const profile = decodeConnectionProfile(raw);
    this.plugin.settings.serverUrl = profile.serverUrl;
    this.plugin.settings.apiToken = profile.apiToken;
    await this.plugin.saveSettings();
    this.update();
    this.refreshActionButtons();
    new Notice('E2EE Sync: connection setup imported. Enter your E2EE password if needed.', 4500);
  }

  private renderSecretInput(
    setting: Setting,
    opts: { key: string; placeholder: string; value: string },
  ): void {
    let inputEl: HTMLInputElement | null = null;
    setting.addText((text) => {
      inputEl = text.inputEl;
      inputEl.type = 'password';
      inputEl.setAttribute('autocapitalize', 'off');
      inputEl.setAttribute('autocorrect', 'off');
      inputEl.setAttribute('autocomplete', 'off');
      inputEl.spellcheck = false;
      text.setPlaceholder(opts.placeholder).setValue(opts.value);
      inputEl.addEventListener('change', () => {
        this.enqueueSave(() => this.setControlValue(opts.key, text.getValue()));
      });
    });
    setting.addExtraButton((btn) => {
      btn
        .setIcon('eye')
        .setTooltip('Show value')
        .onClick(() => {
          if (!inputEl) return;
          const hidden = inputEl.type === 'password';
          inputEl.type = hidden ? 'text' : 'password';
          btn.setIcon(hidden ? 'eye-off' : 'eye');
          btn.setTooltip(hidden ? 'Hide value' : 'Show value');
        });
    });
  }

  private refreshActionButtons(): void {
    const s = this.plugin.settings;
    const hasUrl = Boolean(s.serverUrl.trim());
    const urlProblem = hasUrl ? validateServerUrl(s.serverUrl) : null;
    const hasToken = Boolean(this.plugin.effectiveApiToken);
    const hasPassword = Boolean(this.plugin.effectivePassword);

    if (this.testConnBtn) {
      this.testConnBtn.classList.toggle('e2ee-btn-loading', this.isTestingConnection);
      if (this.isTestingConnection) {
        this.testConnBtn.disabled = true;
        this.testConnBtn.textContent = 'Testing…';
        this.testConnBtn.setAttribute('aria-label', 'Testing server connection…');
      } else if (!hasUrl || !hasToken || Boolean(urlProblem)) {
        const hint = urlProblem ?? 'Enter Server URL and API token first.';
        this.testConnBtn.disabled = true;
        this.testConnBtn.textContent = 'Test connection';
        this.testConnBtn.setAttribute('aria-label', hint);
        this.testConnBtn.title = hint;
      } else {
        this.testConnBtn.disabled = false;
        this.testConnBtn.textContent = 'Test connection';
        this.testConnBtn.setAttribute('aria-label', 'Verify server reachability, API token, and password.');
        this.testConnBtn.title = '';
      }
    }

    if (this.syncNowBtn) {
      const syncing = this.plugin.isSyncing;
      this.syncNowBtn.classList.toggle('e2ee-btn-loading', syncing);
      if (syncing) {
        this.syncNowBtn.disabled = true;
        this.syncNowBtn.textContent = 'Syncing…';
        this.syncNowBtn.setAttribute('aria-label', 'Sync already in progress.');
      } else if (!hasUrl || !hasToken || !hasPassword || Boolean(urlProblem)) {
        const hint = urlProblem ?? 'Configure Server URL, API token, and E2EE password first.';
        this.syncNowBtn.disabled = true;
        this.syncNowBtn.textContent = 'Sync now';
        this.syncNowBtn.setAttribute('aria-label', hint);
        this.syncNowBtn.title = hint;
      } else {
        this.syncNowBtn.disabled = false;
        this.syncNowBtn.textContent = 'Sync now';
        this.syncNowBtn.setAttribute('aria-label', 'Run a full synchronization cycle immediately.');
        this.syncNowBtn.title = '';
      }
    }

    const busyOrIncomplete = this.plugin.isSyncing || !hasUrl || !hasToken || !hasPassword || Boolean(urlProblem);
    if (this.verifyBtn) {
      this.verifyBtn.disabled = busyOrIncomplete;
    }
    if (this.restoreBtn) {
      this.restoreBtn.disabled = busyOrIncomplete;
    }
  }

  getControlValue(key: string): unknown {
    // Dotted keys address the nested configSync groups (IMP-6).
    const dot = key.indexOf('.');
    if (dot > 0) {
      const [group, field] = [key.slice(0, dot), key.slice(dot + 1)];
      const nested = (this.plugin.settings as unknown as Record<string, Record<string, unknown>>)[group];
      return nested?.[field];
    }
    return (this.plugin.settings as unknown as Record<string, unknown>)[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const plugin = this.plugin;

    const dot = key.indexOf('.');
    if (dot > 0) {
      const [group, field] = [key.slice(0, dot), key.slice(dot + 1)];
      const nested = (plugin.settings as unknown as Record<string, Record<string, unknown>>)[group];
      if (nested) {
        nested[field] = value;
        await plugin.saveSettings();
        if (key === 'configSync.enabled') {
          this.update();
        }
      }
      return;
    }

    // The E2EE password may live in memory only (session-only mode).
    if (key === 'encryptionPassword') {
      const password = String(value ?? '');
      const oldPassword = plugin.effectivePassword; // rotation verifies against it
      if (plugin.settings.rememberEncryptionPassword) {
        plugin.settings.encryptionPassword = password;
      } else {
        plugin.sessionPassword = password;
        plugin.settings.encryptionPassword = ''; // never persisted
      }
      await plugin.onEncryptionPasswordChanged(oldPassword);
      this.refreshActionButtons();
      return;
    }

    if (key === 'rememberEncryptionPassword') {
      const remember = Boolean(value);
      if (remember) {
        // Persist what is currently in memory.
        plugin.settings.encryptionPassword = plugin.sessionPassword;
      } else {
        // Move the persisted password into memory and blank the stored copy.
        plugin.sessionPassword = plugin.settings.encryptionPassword;
        plugin.settings.encryptionPassword = '';
      }
      plugin.settings.rememberEncryptionPassword = remember;
      await plugin.saveSettings();
      this.refreshActionButtons();
      return;
    }

    if (key === 'apiToken') {
      plugin.settings.apiToken = String(value ?? '').trim();
      await plugin.saveSettings();
      this.refreshActionButtons();
      return;
    }

    (plugin.settings as unknown as Record<string, unknown>)[key] = value;
    await plugin.saveSettings();
    if (key === 'autoSyncMinutes') {
      this.plugin.setAutoSync(Number(value) || 0);
    }
    this.refreshActionButtons();
  }

  private async runConnectionTest(): Promise<void> {
    await this.pendingSave;
    if (this.isTestingConnection) return;

    const s = this.plugin.settings;
    const apiToken = this.plugin.effectiveApiToken;
    if (!s.serverUrl.trim() || !apiToken) {
      new Notice('E2EE Sync: enter the server URL and API token first.', 6000);
      return;
    }
    const urlProblem = validateServerUrl(s.serverUrl);
    if (urlProblem) {
      new Notice(`E2EE Sync: ${urlProblem}`, 6000);
      return;
    }

    this.isTestingConnection = true;
    this.refreshActionButtons();
    const notice = new Notice('E2EE Sync: testing connection…', 0);
    const startedAt = Date.now();
    try {
      const api = new SyncApi(s.serverUrl, apiToken);
      const result = await api.testConnection();
      const salt = await saltFromVaultId(result.vaultId);

      // Sanity-check that Web Crypto + PBKDF2 work on this device.
      await deriveKey('probe', salt, 1000);

      const elapsedMs = Date.now() - startedAt;
      const password = this.plugin.effectivePassword;
      if (password) {
        const km = await deriveKeyMaterial(password, salt);
        const localKeyId = toHex(km.keyId);
        if (result.serverKeyIds.length > 0 && !result.serverKeyIds.includes(localKeyId)) {
          const serverHints = result.serverKeyIds.map((k) => k.slice(0, 8)).join(', ');
          notice.setMessage(
            `E2EE Sync: server online (${elapsedMs} ms), but E2EE password does NOT match this vault ` +
              `(local key ${localKeyId.slice(0, 8)}, server ${serverHints}).`,
          );
          window.setTimeout(() => notice.hide(), 7000);
          return;
        }
        const pwNote = result.serverKeyIds.length > 0 ? ', E2EE password verified' : '';
        notice.setMessage(
          `E2EE Sync: server online (${elapsedMs} ms) — ${result.fileCount} file(s) on server${pwNote}.`,
        );
      } else {
        notice.setMessage(
          `E2EE Sync: server online (${elapsedMs} ms) — ${result.fileCount} file(s) on server (vault ${result.vaultId.slice(0, 8)}…).`,
        );
      }
      window.setTimeout(() => notice.hide(), 4000);
    } catch (error) {
      notice.setMessage(`E2EE Sync: connection test failed — ${errorMessage(error)}`);
      window.setTimeout(() => notice.hide(), 7000);
    } finally {
      this.isTestingConnection = false;
      this.refreshActionButtons();
    }
  }
}
