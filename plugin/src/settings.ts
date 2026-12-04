/**
 * Settings tab — fully declarative (Obsidian 1.13.2+ settings API).
 *
 * getSettingDefinitions() drives rendering AND settings search; value
 * persistence goes through getControlValue/setControlValue, which map control
 * keys onto PluginSettings fields. Side effects (auto-sync timer reinstall,
 * password-change journal reset) are applied in setControlValue.
 */

import { Notice, PluginSettingTab } from 'obsidian';
import type { App, Setting, SettingDefinitionItem } from 'obsidian';
import { SyncApi } from './api';
import { deriveKey, deriveKeyMaterial, saltFromVaultId, toHex } from './crypto';
import type E2eeSyncPlugin from './main';
import { errorMessage, validateServerUrl } from './util';

const INTRO_TEXT =
  'Files are encrypted on this device (AES-256-GCM, PBKDF2-derived key) before they are uploaded. ' +
  'The server only ever stores ciphertext. File contents never leave this device unencrypted — ' +
  'but note that file paths, sizes and timestamps are visible to the server.';

export class E2eeSyncSettingTab extends PluginSettingTab {
  private isTestingConnection = false;
  private testConnBtn: HTMLButtonElement | null = null;
  private syncNowBtn: HTMLButtonElement | null = null;

  constructor(app: App, private readonly plugin: E2eeSyncPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        type: 'group',
        heading: 'E2EE Vault Sync',
        items: [
          { name: 'How it works', desc: INTRO_TEXT },
          {
            name: 'Server URL',
            desc: 'Base URL of your sync server, e.g. https://sync.example.com. HTTPS is required for remote hosts.',
            control: {
              type: 'text',
              key: 'serverUrl',
              placeholder: 'https://sync.example.com',
              validate: (value) => validateServerUrl(String(value)) ?? undefined,
            },
          },
          {
            name: 'API token',
            desc: 'Bearer token configured on the server (AUTH_TOKEN).',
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
            desc:
              'Derives the encryption key (PBKDF2, 210 000 iterations). Never sent to the server. All devices ' +
              'syncing this vault must use the same password — changing it starts a streamed key rotation ' +
              '(every file is re-encrypted and re-uploaded; other devices are prompted for the new password).',
            render: (setting) => {
              this.renderSecretInput(setting, {
                key: 'encryptionPassword',
                placeholder: 'Enter E2EE password',
                value: this.plugin.effectivePassword,
              });
            },
          },
          {
            name: 'Keep the E2EE password on this device',
            desc:
              'When on (default), the password is stored in this plugin\u2019s data.json inside your vault. ' +
              'Turn it off if the vault is backed up to a cloud you do not fully trust: the password is then ' +
              'kept in memory only and re-asked after each app restart. The API token remains stored either way.',
            control: {
              type: 'toggle',
              key: 'rememberEncryptionPassword',
            },
          },
          {
            name: 'Auto-sync interval (minutes)',
            desc: 'Sync automatically every N minutes (1–1440). 0 disables periodic sync.',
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
            name: 'Ignore patterns',
            desc:
              'One glob per line — these paths never sync and are never deleted from the server: ' +
              '"private/" (a folder at any depth), "*.bak", "notes/draft.md". Patterns with a slash are ' +
              'anchored to the vault root; "*" and "?" stay inside one folder level, "**" crosses them. ' +
              'A .syncignore file in the vault root is merged with this list.',
            control: {
              type: 'textarea',
              key: 'ignorePatterns',
              placeholder: 'private/\n*.bak',
            },
          },
          {
            name: 'Auto-merge Markdown conflicts',
            desc:
              'EXPERIMENTAL, off by default. When two devices edit different parts of the same note, ' +
              'the changes are merged automatically instead of keeping both copies (overlapping edits ' +
              'still keep both). Trade-off: to compute a merge this device stores a plaintext copy of ' +
              'the last synced state of every .md note in the plugin\u2019s data.json — unencrypted at rest ' +
              'inside your vault (the notes themselves are plaintext there too, but tools that read ' +
              'data.json would see note content even if the notes were moved elsewhere).',
            control: {
              type: 'toggle',
              key: 'enableMarkdownAutoMerge',
            },
          },
          {
            name: 'Sync hidden configuration (experimental)',
            desc:
              'Syncs allowlisted files from the vault\u2019s configuration folder (the folder ' +
              'Vault#configDir points to \u2014 not a hardcoded name) through a separate "config/" namespace ' +
              '(same encryption, separate journal section). Default groups: appearance.json, app.json, ' +
              'hotkeys.json, snippets/, themes/ and plugin code (main.js, manifest.json, styles.css). ' +
              'plugins/<id>/data.json and workspace.json stay device-local unless you opt in — they can ' +
              'propagate secrets or per-device UI state between machines.',
            control: {
              type: 'toggle',
              key: 'configSync.enabled',
            },
          },
          {
            name: 'appearance.json',
            desc: 'Theme selection and appearance settings.',
            control: { type: 'toggle', key: 'configSync.appearance' },
          },
          {
            name: 'app.json',
            desc: 'Core app settings (editor behaviour, attachment folder…).',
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
            name: 'Plugin code (main.js / manifest.json / styles.css)',
            desc: 'Installed community plugin bundles — lets a new device skip re-downloading plugins.',
            control: { type: 'toggle', key: 'configSync.pluginCode' },
          },
          {
            name: 'Plugin data (plugins/<id>/data.json)',
            desc: 'CAUTION: plugin settings may contain tokens/secrets and are not designed to merge ' +
              'across devices. Off by default.',
            control: { type: 'toggle', key: 'configSync.pluginData' },
          },
          {
            name: 'workspace.json',
            desc: 'CAUTION: open tabs and layout are per-device by design. Off by default.',
            control: { type: 'toggle', key: 'configSync.workspace' },
          },
          {
            name: 'Sync only on Wi-Fi (skip metered)',
            desc:
              'Skips automatic syncs while the device reports a metered connection (cellular, or the ' +
              'OS Data Saver enabled). Manual syncs always run. Platform support: Android’s WebView ' +
              'reports the connection type; iOS does not expose it at all — there this toggle has no ' +
              'effect and sync proceeds (the plugin will not pretend to know).',
            control: {
              type: 'toggle',
              key: 'wifiOnly',
            },
          },
          {
            name: 'Test connection',
            desc: 'Checks reachability, the API token and key derivation (GET /api/index).',
            render: (setting) => {
              setting.addButton((btn) => {
                btn.setButtonText('Test connection').onClick(() => {
                  void this.runConnectionTest();
                });
                this.testConnBtn = btn.buttonEl;
                this.refreshActionButtons();
              });
              return () => {
                this.testConnBtn = null;
              };
            },
          },
          {
            name: 'Sync now',
            desc: 'Run a full synchronization cycle immediately.',
            render: (setting) => {
              setting.addButton((btn) => {
                btn.setButtonText('Sync now').onClick(() => {
                  this.plugin.requestManualSync();
                });
                this.syncNowBtn = btn.buttonEl;
                this.refreshActionButtons();
              });
              const unsub = this.plugin.onStatusChange(() => this.refreshActionButtons());
              return () => {
                unsub();
                this.syncNowBtn = null;
              };
            },
          },
          {
            name: 'Sync journal',
            desc:
              'This device remembers the last synced state of every file in its plugin data. Conflicts keep both ' +
              `versions: the remote one keeps the original name, the local one is copied to "name_conflict_<timestamp>". ` +
              `The ${this.app.vault.configDir}/ and .trash/ folders are never synchronized.`,
          },
        ],
      },
    ];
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
        void this.setControlValue(opts.key, text.getValue());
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
        this.testConnBtn.setAttribute('aria-label', 'Checks reachability, the API token and key derivation.');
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
