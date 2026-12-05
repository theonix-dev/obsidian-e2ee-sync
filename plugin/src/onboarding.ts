/**
 * BK-4: First-run onboarding wizard.
 *
 * Pure validation/gating helpers live at the top of this module so Node unit
 * specs can test them without mocking Obsidian's Modal class.
 */

import { Modal, Notice, Setting } from 'obsidian';
import type { App } from 'obsidian';
import { SyncApi } from './api';
import { deriveKeyMaterial, saltFromVaultId, toHex } from './crypto';
import type { PluginSettings } from './types';
import { decodeConnectionProfile, errorMessage, validateServerUrl } from './util';

export type OnboardingFinishAction = 'sync' | 'restore' | 'save-only';

export interface OnboardingResult {
  serverUrl: string;
  apiToken: string;
  encryptionPassword: string;
  rememberEncryptionPassword: boolean;
  action: OnboardingFinishAction;
}

/**
 * Show the wizard automatically only on a fresh, unconfigured install that
 * has not previously completed or dismissed onboarding.
 */
export function shouldShowFirstRunWizard(
  settings: Pick<PluginSettings, 'onboardingCompleted' | 'serverUrl' | 'apiToken'>,
): boolean {
  return (
    !settings.onboardingCompleted &&
    !settings.serverUrl.trim() &&
    !settings.apiToken.trim()
  );
}

/** Validate Step 1 (server URL + API token). Returns an error string or null. */
export function validateWizardStep1(serverUrl: string, apiToken: string): string | null {
  const trimmedUrl = serverUrl.trim();
  const trimmedToken = apiToken.trim();
  if (!trimmedUrl) return 'Enter your sync server URL.';
  const urlProblem = validateServerUrl(trimmedUrl);
  if (urlProblem) return urlProblem;
  if (!trimmedToken) return 'Enter your API token.';
  return null;
}

/** Validate Step 2 (E2EE password + confirmation). Returns an error string or null. */
export function validateWizardStep2(password: string, confirmPassword: string): string | null {
  if (!password) return 'Enter an E2EE encryption password.';
  if (password !== confirmPassword) return 'Passwords do not match.';
  return null;
}

/**
 * 3-step onboarding modal:
 *   1. Server connection (manual or setup code) + live connection test
 *   2. E2EE password + optional keyId verification against existing server entries
 *   3. First sync choice (Sync now / Restore from server / Save only)
 */
export class OnboardingWizardModal extends Modal {
  private step: 1 | 2 | 3 = 1;
  private serverUrl: string;
  private apiToken: string;
  private password: string;
  private confirmPassword: string;
  private rememberPassword: boolean;

  private isTesting = false;
  private connectionStatus: { ok: boolean; text: string } | null = null;
  private serverInfo: { fileCount: number; vaultId: string; serverKeyIds: string[] } | null = null;
  private passwordStatus: { ok: boolean; text: string } | null = null;

  constructor(
    app: App,
    initial: {
      serverUrl: string;
      apiToken: string;
      encryptionPassword: string;
      rememberEncryptionPassword: boolean;
    },
    private readonly onComplete: (result: OnboardingResult) => Promise<void> | void,
    private readonly onSkip: () => Promise<void> | void,
  ) {
    super(app);
    this.serverUrl = initial.serverUrl;
    this.apiToken = initial.apiToken;
    this.password = initial.encryptionPassword;
    this.confirmPassword = initial.encryptionPassword;
    this.rememberPassword = initial.rememberEncryptionPassword;
  }

  onOpen(): void {
    this.renderStep();
  }

  private renderStep(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText(`E2EE Sync setup — Step ${this.step} of 3`);

    if (this.step === 1) {
      this.renderStep1(contentEl);
    } else if (this.step === 2) {
      this.renderStep2(contentEl);
    } else {
      this.renderStep3(contentEl);
    }
  }

  private renderStep1(root: HTMLElement): void {
    root.createEl('p', {
      text: 'Connect to your self-hosted sync server. You can paste a setup code from another device or enter the details manually.',
      cls: 'setting-item-description',
    });

    let setupCode = '';
    new Setting(root)
      .setName('Setup code (optional)')
      .setDesc('Paste an e2ee-sync-v1:... string copied from another device.')
      .addText((text) => {
        text.setPlaceholder('e2ee-sync-v1:...').onChange((v) => {
          setupCode = v;
        });
      })
      .addButton((btn) => {
        btn.setButtonText('Apply').onClick(() => {
          try {
            const profile = decodeConnectionProfile(setupCode);
            this.serverUrl = profile.serverUrl;
            this.apiToken = profile.apiToken;
            this.connectionStatus = null;
            this.serverInfo = null;
            new Notice('E2EE Sync: setup code applied.', 3000);
            this.renderStep();
          } catch (error) {
            new Notice(`E2EE Sync: ${errorMessage(error)}`, 5000);
          }
        });
      });

    new Setting(root)
      .setName('Server URL')
      .setDesc('Base URL of your sync server (HTTPS recommended).')
      .addText((text) => {
        text.setPlaceholder('https://sync.example.com').setValue(this.serverUrl);
        text.inputEl.setAttribute('autocapitalize', 'off');
        text.inputEl.setAttribute('autocorrect', 'off');
        text.inputEl.spellcheck = false;
        text.onChange((v) => {
          this.serverUrl = v.trim();
          this.connectionStatus = null;
          this.serverInfo = null;
        });
      });

    const tokenSetting = new Setting(root)
      .setName('API token')
      .setDesc('Bearer token configured on your server (AUTH_TOKEN / AUTH_TOKENS / VAULT_TOKENS).');
    this.addMaskedInput(tokenSetting, 'Paste API token', this.apiToken, (v) => {
      this.apiToken = v.trim();
      this.connectionStatus = null;
      this.serverInfo = null;
    });

    const testSetting = new Setting(root)
      .setName('Verify connection')
      .setDesc('Checks server reachability, authentication, and existing vault state.');
    testSetting.addButton((btn) => {
      btn.setButtonText(this.isTesting ? 'Testing…' : 'Test connection');
      if (this.isTesting) btn.setDisabled(true);
      btn.onClick(() => void this.runStep1Test());
    });

    if (this.connectionStatus) {
      root.createEl('p', {
        text: this.connectionStatus.text,
        cls: this.connectionStatus.ok ? 'e2ee-wizard-status-ok' : 'e2ee-wizard-status-err',
      });
    }

    const nav = new Setting(root);
    nav.addButton((btn) => {
      btn.setButtonText('Skip for now').onClick(() => {
        void Promise.resolve(this.onSkip()).finally(() => this.close());
      });
    });
    nav.addButton((btn) => {
      btn
        .setButtonText('Next →')
        .setCta()
        .onClick(() => {
          const err = validateWizardStep1(this.serverUrl, this.apiToken);
          if (err) {
            new Notice(`E2EE Sync: ${err}`, 5000);
            return;
          }
          this.step = 2;
          this.renderStep();
        });
    });
  }

  private async runStep1Test(): Promise<void> {
    if (this.isTesting) return;
    const err = validateWizardStep1(this.serverUrl, this.apiToken);
    if (err) {
      this.connectionStatus = { ok: false, text: err };
      this.renderStep();
      return;
    }

    this.isTesting = true;
    this.connectionStatus = null;
    this.renderStep();
    const started = Date.now();
    try {
      const api = new SyncApi(this.serverUrl, this.apiToken);
      const info = await api.testConnection();
      const ms = Date.now() - started;
      this.serverInfo = info;
      this.connectionStatus = {
        ok: true,
        text: `Server online (${ms} ms) — ${info.fileCount} file(s) on server (vault ${info.vaultId.slice(0, 8)}…).`,
      };
    } catch (error) {
      this.serverInfo = null;
      this.connectionStatus = {
        ok: false,
        text: `Connection failed: ${errorMessage(error)}`,
      };
    } finally {
      this.isTesting = false;
      this.renderStep();
    }
  }

  private renderStep2(root: HTMLElement): void {
    const hasExistingKeys = Boolean(this.serverInfo && this.serverInfo.serverKeyIds.length > 0);
    root.createEl('p', {
      text: hasExistingKeys
        ? 'This server already contains encrypted files. Enter the exact E2EE password used on your other devices.'
        : 'Choose a strong E2EE password. It encrypts your vault locally and never leaves this device.',
      cls: 'setting-item-description',
    });

    const pwSetting = new Setting(root).setName('E2EE password');
    this.addMaskedInput(pwSetting, 'Enter encryption password', this.password, (v) => {
      this.password = v;
      this.passwordStatus = null;
    });

    const confirmSetting = new Setting(root).setName('Confirm password');
    this.addMaskedInput(confirmSetting, 'Re-enter encryption password', this.confirmPassword, (v) => {
      this.confirmPassword = v;
      this.passwordStatus = null;
    });

    new Setting(root)
      .setName('Remember password on this device')
      .setDesc('When off, the password is kept in memory only and prompted once per Obsidian session.')
      .addToggle((toggle) => {
        toggle.setValue(this.rememberPassword).onChange((v) => {
          this.rememberPassword = v;
        });
      });

    if (hasExistingKeys) {
      new Setting(root)
        .setName('Verify password against server')
        .setDesc('Checks whether this password matches the encrypted files already on the server.')
        .addButton((btn) => {
          btn.setButtonText('Verify password').onClick(() => void this.verifyStep2Password());
        });
    }

    if (this.passwordStatus) {
      root.createEl('p', {
        text: this.passwordStatus.text,
        cls: this.passwordStatus.ok ? 'e2ee-wizard-status-ok' : 'e2ee-wizard-status-err',
      });
    }

    const nav = new Setting(root);
    nav.addButton((btn) => {
      btn.setButtonText('← Back').onClick(() => {
        this.step = 1;
        this.renderStep();
      });
    });
    nav.addButton((btn) => {
      btn
        .setButtonText('Next →')
        .setCta()
        .onClick(() => {
          const err = validateWizardStep2(this.password, this.confirmPassword);
          if (err) {
            new Notice(`E2EE Sync: ${err}`, 5000);
            return;
          }
          this.step = 3;
          this.renderStep();
        });
    });
  }

  private async verifyStep2Password(): Promise<void> {
    const err = validateWizardStep2(this.password, this.confirmPassword);
    if (err) {
      this.passwordStatus = { ok: false, text: err };
      this.renderStep();
      return;
    }
    if (!this.serverInfo) return;
    try {
      const salt = await saltFromVaultId(this.serverInfo.vaultId);
      const km = await deriveKeyMaterial(this.password, salt);
      const localKeyId = toHex(km.keyId);
      if (this.serverInfo.serverKeyIds.includes(localKeyId)) {
        this.passwordStatus = {
          ok: true,
          text: `Password verified (key ${localKeyId.slice(0, 8)} matches server).`,
        };
      } else {
        const hints = this.serverInfo.serverKeyIds.map((k) => k.slice(0, 8)).join(', ');
        this.passwordStatus = {
          ok: false,
          text: `Password mismatch: local key ${localKeyId.slice(0, 8)}, server ${hints}.`,
        };
      }
    } catch (error) {
      this.passwordStatus = { ok: false, text: errorMessage(error) };
    }
    this.renderStep();
  }

  private renderStep3(root: HTMLElement): void {
    root.createEl('p', {
      text: 'Ready to save your configuration and start syncing.',
      cls: 'setting-item-description',
    });

    const summary = root.createDiv({ cls: 'e2ee-wizard-summary' });
    summary.createEl('div', { text: `Server: ${this.serverUrl}` });
    summary.createEl('div', {
      text: `Password storage: ${this.rememberPassword ? 'saved in plugin data' : 'session-only (memory)'}`,
    });
    if (this.serverInfo) {
      summary.createEl('div', {
        text: `Remote vault: ${this.serverInfo.fileCount} file(s) on server`,
      });
    }

    const finish = (action: OnboardingFinishAction): void => {
      const result: OnboardingResult = {
        serverUrl: this.serverUrl.trim(),
        apiToken: this.apiToken.trim(),
        encryptionPassword: this.password,
        rememberEncryptionPassword: this.rememberPassword,
        action,
      };
      void Promise.resolve(this.onComplete(result)).finally(() => this.close());
    };

    const actions = new Setting(root);
    actions.addButton((btn) => {
      btn.setButtonText('← Back').onClick(() => {
        this.step = 2;
        this.renderStep();
      });
    });
    actions.addButton((btn) => {
      btn.setButtonText('Save only').onClick(() => finish('save-only'));
    });
    if (this.serverInfo && this.serverInfo.fileCount > 0) {
      actions.addButton((btn) => {
        btn.setButtonText('Restore from server').onClick(() => finish('restore'));
      });
    }
    actions.addButton((btn) => {
      btn
        .setButtonText('Save & Sync now')
        .setCta()
        .onClick(() => finish('sync'));
    });
  }

  private addMaskedInput(
    setting: Setting,
    placeholder: string,
    value: string,
    onChange: (value: string) => void,
  ): void {
    let inputEl: HTMLInputElement | null = null;
    setting.addText((text) => {
      inputEl = text.inputEl;
      inputEl.type = 'password';
      inputEl.setAttribute('autocapitalize', 'off');
      inputEl.setAttribute('autocorrect', 'off');
      inputEl.setAttribute('autocomplete', 'off');
      inputEl.spellcheck = false;
      text.setPlaceholder(placeholder).setValue(value);
      text.onChange(onChange);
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
}
