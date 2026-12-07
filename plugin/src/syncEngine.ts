/**
 * Three-way sync engine (packet v3).
 *
 * For every path it compares three states:
 *   Local      — the file as it exists in the vault right now (mtime).
 *   Record     — the local sync journal (what local + remote looked like at
 *                the last successful sync of that path).
 *   Remote     — the server index entry (ciphertext hash, tombstone flag,
 *                version counter, key id).
 *
 * Decisions therefore never rely on comparing local vs. server wall clocks,
 * which makes the engine immune to clock drift between devices:
 *
 *   local changed only  (mtime > record.localMtime, remote hash unchanged)  -> PUSH
 *   remote changed only (hash != record.remoteHash, local mtime unchanged)  -> PULL
 *   both changed                                                            -> CONFLICT
 *     (keep both: local copy -> *_conflict_<timestamp>.<ext>, remote -> original)
 *   remote tombstoned, local untouched                                      -> DELETE LOCAL
 *   remote tombstoned, local modified                                       -> PUSH (resurrect)
 *   local deleted, remote unchanged since record                            -> DELETE REMOTE
 *
 * Renames need no special casing: the generic rules see the old path as
 * "deleted locally, remote unchanged" (tombstone) and the new path as a new
 * local file (push) — exactly DELETE oldPath + UPLOAD newPath.
 *
 * Security invariants against a malicious server:
 *   - Every path is canonicalized to Unicode NFC before it is journaled,
 *     hashed, used as AES-GCM AAD or sent to the server (iOS/macOS produce
 *     NFD filenames; a single canonical form prevents forked entries).
 *   - Downloaded ciphertext is verified against the index hash before it is
 *     decrypted or written (rollback/replay defense).
 *   - Per-key verifiers (.e2ee-verifier.<keyId>) prove this device derives
 *     the same key as the vault's current encryptor BEFORE anything is pushed
 *     (wrong-password devices cannot clobber the store). A verifier belonging
 *     to an unknown key means the password was rotated elsewhere — a
 *     recoverable prompt, not a deadlock (PROB-1).
 *   - Every v3 packet carries an authenticated per-file version counter. A
 *     packet whose counter is lower than the last one recorded in the journal
 *     is a full-state or per-file server rollback and is refused loudly
 *     (PROB-2). The untrusted server cannot forge or strip the counter.
 *   - Mass remote deletions require explicit user confirmation.
 *   - Chunk-assembled blobs are authenticated per chunk against a file
 *     manifest (SHA-256 over the plaintext chunk hashes) — chunks of two
 *     different uploads can never be spliced into one decryptable file.
 */

import { TFile, TFolder } from 'obsidian';
import type { App } from 'obsidian';
import { ApiError, SyncApi } from './api';
import type { RemoteVersionInfo } from './api';
import {
  IGNORE_FILE,
  VERIFIER_LEGACY_PATH,
  canonicalPath,
  countPendingRemoteChanges,
  findCaseVariant,
  isConfigSyncablePath,
  isSyncablePath,
  isVerifierPath,
  planSync,
  rollbackReason,
  verifierPathFor,
} from './planner';
import type { FileStatLike, SyncAction } from './planner';

// Re-exported so embedders and specs can classify engine failures without a
// second module instance of the api layer.
export {
  ApiError,
  IGNORE_FILE,
  canonicalPath,
  countPendingRemoteChanges,
  findCaseVariant,
  isConfigSyncablePath,
  isSyncablePath,
  planSync,
  rollbackReason,
};
export type { FileStatLike, SyncAction };
import {
  CryptoError,
  CryptoManager,
  bytesEqual,
  peekV3,
  saltFromVaultId,
  sha256Bytes,
  sha256Hex,
  toHex,
} from './crypto';
import type { PluginSettings, RemoteFileInfo, RemoteIndex, SyncRecord, SyncStatus } from './types';
import { cdcChunkSlices } from './cdc';
import { ignoreMatcherFromSources } from './ignore';
import type { IgnoreMatcher } from './ignore';
import { MERGE_MAX_BYTES, merge3 } from './merge';
import type { DiffLine, ProgressLike } from './util';
import { computeLineDiff, errorMessage } from './util';

/** Per-file debounce window for local vault events (ms). */
const DEBOUNCE_MS = 2500;
/** How long a path stays in the ignore set after our own write (ms). */
const IGNORE_WINDOW_MS = 500;
/** Persist the journal at least every N mutations (plus once per sync run). */
const JOURNAL_FLUSH_EVERY = 20;

const VERIFIER_PLAINTEXT = new TextEncoder().encode('e2ee-verifier-v1\u0000');

/** 64-hex string -> 32 bytes (manifest parsing). */
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Largest single file the engine will sync — mirrors the server's
 * MAX_FILE_BYTES default (assembled cap of the chunked transport).
 */
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** Files above this size travel through the chunked, resumable path. */
const CHUNKED_ABOVE_BYTES = 16 * 1024 * 1024;
/** Plaintext bytes per chunk on the chunked path (≤ the server's per-request cap). */
const CHUNK_PLAINTEXT_BYTES = 8 * 1024 * 1024;
/** Per-chunk network retries (network-level failures only), with backoff. */
const CHUNK_RETRIES = 2;
/** Concurrent chunk uploads per large file. */
const CHUNK_UPLOAD_CONCURRENCY = 4;
/** Server-side staging cap (server.js: chunkCount <= 100000). */
const MAX_STAGING_CHUNKS = 100_000;
/** IMP-7: journal bound for stored chunk hashes (~128 KiB per record). */
const MAX_BASE_CHUNK_HASHES = 2048;

/** IMP-2: user's choice for a conflicted file (null = Esc = keep both). */
export type ConflictResolution = 'mine' | 'remote' | 'both' | 'skip';

/** Auto-sync runs ask for at most this many conflicts; the rest batch keep-both. */
const CONFLICT_PROMPT_LIMIT = 5;

export interface SyncSummary {
  pushed: number;
  pulled: number;
  moved: number;
  conflicts: number;
  /** IMP-1: conflicts resolved by the opt-in Markdown three-way merge. */
  merged: number;
  /** IMP-2: conflicts the user chose to leave untouched for a later cycle. */
  skipped: number;
  deletedLocal: number;
  deletedRemote: number;
  failures: Array<{ path: string; error: string }>;
}

interface PlannedOp {
  action: SyncAction;
  /**
   * Canonical SERVER path — journal key and AAD input. Vault-namespace ops
   * carry the vault-relative path here; config-namespace ops carry
   * `config/<rest>` and the vault path in `localPath`.
   */
  path: string;
  /** Raw index key for API calls when it differs from the canonical form
   *  (pre-NFC entries uploaded by 0.1.x clients). */
  remoteKey?: string;
  /** IMP-6: true for ops of the config/ namespace (separate journal section). */
  config?: boolean;
  /** IMP-6: vault-relative path for config ops (under the config folder). */
  localPath?: string;
  local?: FileStatLike;
  remote?: RemoteFileInfo;
}

/** A remote index entry resolved under its canonical key. */
interface RemoteEntry {
  key: string;
  info: RemoteFileInfo;
}

interface SyncSetup {
  api: SyncApi;
  crypto: CryptoManager;
  salt: Uint8Array;
  keyIdHex: string;
}

/** Result of one upload: the server's index entry plus (chunked uploads only)
 *  the plaintext chunk hashes the file manifest was built from (IMP-7). */
interface UploadResult {
  entry: RemoteFileInfo;
  /** Hex SHA-256 of every plaintext chunk; null for single-shot uploads. */
  chunkHashes: string[] | null;
  /** BK-6: hex SHA-256 of every ciphertext data chunk (1:1 with chunkHashes). */
  cipherHashes?: string[] | null;
}

export interface ConflictInfo {
  path: string;
  localMtime?: number;
  remoteMtime?: number;
  localSize?: number;
  remoteSize?: number;
  diffLines?: DiffLine[];
}

export interface EngineContext {
  app: App;
  getSettings: () => PluginSettings;
  getJournal: () => Record<string, SyncRecord>;
  /** record === null removes the entry. */
  setJournalEntry: (path: string, record: SyncRecord | null) => void;
  persist: () => Promise<void>;
  setStatus: (status: SyncStatus, message?: string) => void;
  notify: (message: string, timeout?: number) => void;
  /** Return false to veto a batch of remote-reported deletions (mass-wipe guard). */
  confirmMassDeletion?(deletedCount: number, localCount: number, pullCount?: number): Promise<boolean>;
  /**
   * The server presented verifiers belonging to a key this device does not
   * know — the E2EE password was changed on another device (or is wrong).
   * Ask the user; resolve with the password to use, or null to abort.
   */
  promptPassword?(reason: 'changed' | 'wrong'): Promise<string | null>;
  /** Called after promptPassword() yields a password that passes server verification. */
  onPasswordRecovered?(password: string): Promise<void> | void;
  /**
   * Test seam: construct the REST client. Production callers omit it and the
   * engine builds SyncApi itself; specs inject a fake server transport.
   */
  createApi?(serverUrl: string, token: string): SyncApi;
  /**
   * IMP-2: ask the user how to resolve a conflicted file. Resolve with the
   * choice, or null for "keep both" (Esc). Omitted => silent keep-both.
   */
  resolveConflict?(path: string, info?: ConflictInfo): Promise<ConflictResolution | null>;
  /**
   * IMP-3: progress of the running cycle — emitted on every op start/completion
   * and per chunk of large-file uploads. Omitted => no progress UI.
   */
  setProgress?(progress: ProgressLike): void;
  /**
   * IMP-6: separate journal section for the config/ server namespace. Both
   * omitted => config sync is unavailable (the planner skips it).
   */
  getConfigJournal?(): Record<string, SyncRecord>;
  setConfigJournalEntry?(path: string, record: SyncRecord | null): void;
  /** Persisted cursor + cached remote index across Obsidian restarts. */
  getSyncCursor?(): { cursor: number | null; files: Record<string, RemoteFileInfo> | null };
  setSyncCursor?(cursor: number | null, files: Record<string, RemoteFileInfo> | null): void;
}

// ------------------------------------------------------------ pure planner --
// Extracted as pure functions so the exhaustive decision matrix
// (plugin/test/planSync.spec.mjs, PROB-4) can exercise every cell without I/O.

// --------------------------------------------------------------- engine ----

export class SyncEngine {
  private api: SyncApi | null = null;
  private apiSignature = '';
  private crypto: CryptoManager | null = null;
  private cryptoPassword = '';
  private vaultId = '';
  private salt: Uint8Array | null = null;
  private keyIdHex = '';
  /** Live password override set after a successful password-challenge prompt. */
  private passwordOverride: string | null = null;
  /** ETag of the last fully processed index (PROB-6 idle-cycle shortcut). */
  private lastIndexEtag = '';
  /** BK-2: last monotonic server cursor + cached remote index for delta polling. */
  private lastSyncCursor: number | null = null;
  private cachedRemoteFiles: Record<string, RemoteFileInfo> | null = null;
  private changesSupported = true;
  /** True while a password rotation is streaming re-encryption (PROB-1). */
  private rotating = false;
  /** True while the current run was started explicitly by the user (IMP-2). */
  private runInteractive = false;
  /** Conflicts asked so far in the current run (IMP-2 batching rule). */
  private conflictsAsked = 0;
  /** Serializes conflict prompts — one modal at a time despite the pool. */
  private conflictPromptChain: Promise<void> = Promise.resolve();
  /** Where the running cycle's progress counter stands (IMP-3). */
  private progressState: { done: number; total: number; phase: string; path: string } | null = null;
  /** IMP-5: compiled ignore matcher, cached by (settings + .syncignore) text. */
  private ignoreCache: { signature: string; matcher: IgnoreMatcher } | null = null;
  /**
   * Tracks in-session local moves/renames as canonical `newPath -> oldPath`
   * so executePlan uploads the destination before deleting the old server path
   * and reports paired renames as moves rather than deletions.
   */
  private pendingRenames = new Map<string, string>();

  /** Read the vault-root `.syncignore` (device-local policy; never synced). */
  private async readSyncIgnoreFile(): Promise<string> {
    const file = this.ctx.app.vault.getAbstractFileByPath(IGNORE_FILE);
    if (!(file instanceof TFile)) return '';
    try {
      return new TextDecoder().decode(await this.ctx.app.vault.readBinary(file));
    } catch {
      return '';
    }
  }

  /** Fresh matcher from the settings textarea + `.syncignore`, cached by content. */
  private async currentIgnoreMatcher(): Promise<IgnoreMatcher> {
    const fileText = await this.readSyncIgnoreFile();
    const signature = `${this.ctx.getSettings().ignorePatterns ?? ''}\u0000${fileText}`;
    if (this.ignoreCache && this.ignoreCache.signature === signature) {
      return this.ignoreCache.matcher;
    }
    const matcher = ignoreMatcherFromSources(this.ctx.getSettings().ignorePatterns, fileText);
    this.ignoreCache = { signature, matcher };
    return matcher;
  }

  /** Synchronous matcher for event hot paths (uses the last cached compile). */
  private ignoreMatcherSync(): IgnoreMatcher {
    return (
      this.ignoreCache?.matcher ??
      ignoreMatcherFromSources(this.ctx.getSettings().ignorePatterns)
    );
  }

  // ------------------------------------------------ config namespace (IMP-6)

  private static readonly CONFIG_PREFIX = 'config/';

  private configEnabled(): boolean {
    return this.ctx.getSettings().configSync?.enabled === true;
  }

  /**
   * A real vault folder named `config` at the root would collide with the
   * config/ server namespace — config sync refuses to run alongside it.
   */
  private hasRealConfigFolder(): boolean {
    const existing = this.ctx.app.vault.getAbstractFileByPath('config');
    return existing !== null && !(existing instanceof TFile);
  }

  /** 'config/<rest>' -> '<configDir>/<rest>'; null for vault-namespace paths. */
  private serverPathToLocal(serverPath: string): string | null {
    if (!serverPath.startsWith(SyncEngine.CONFIG_PREFIX)) return null;
    return `${this.configDir}/${serverPath.slice(SyncEngine.CONFIG_PREFIX.length)}`;
  }

  /** '<configDir>/<rest>' -> 'config/<rest>'; null outside the config folder. */
  private localPathToServer(localPath: string): string | null {
    const prefix = `${this.configDir}/`;
    if (!localPath.startsWith(prefix)) return null;
    return `${SyncEngine.CONFIG_PREFIX}${localPath.slice(prefix.length)}`;
  }

  /** Journal record for a server path, whichever namespace owns it. */
  private recordFor(serverPath: string): SyncRecord | undefined {
    if (serverPath.startsWith(SyncEngine.CONFIG_PREFIX)) {
      return this.ctx.getConfigJournal?.()[serverPath];
    }
    return this.ctx.getJournal()[serverPath];
  }

  /** Journal write for a server path, routed to the owning namespace. */
  private putRecord(serverPath: string, record: SyncRecord | null): void {
    if (serverPath.startsWith(SyncEngine.CONFIG_PREFIX)) {
      this.ctx.setConfigJournalEntry?.(serverPath, record);
      return;
    }
    this.ctx.setJournalEntry(serverPath, record);
  }

  /**
   * Plan the hidden-configuration namespace: locals are the allowlisted files
   * the config folder, mapped to their config/ server paths; the remote subset
   * is everything with the config/ prefix; the journal is the separate
   * section. With `emptyLocals` (restore) every live entry plans a pull.
   */
  private planConfigSync(
    remote: Map<string, RemoteEntry>,
    emptyLocals = false,
  ): PlannedOp[] {
    if (!this.configEnabled() || !this.ctx.getConfigJournal || !this.ctx.setConfigJournalEntry) {
      return [];
    }
    if (this.hasRealConfigFolder()) {
      this.ctx.notify(
        'E2EE Sync: hidden-configuration sync skipped — this vault has a real root-level "config" ' +
          'folder whose paths would collide with the config/ namespace.',
        12000,
      );
      return [];
    }
    const allow = this.ctx.getSettings().configSync;
    const locals = new Map<string, FileStatLike>();
    if (!emptyLocals) {
      const prefix = `${this.configDir}/`;
      for (const file of this.ctx.app.vault.getFiles()) {
        if (!file.path.startsWith(prefix)) continue;
        const rest = file.path.slice(prefix.length);
        if (!isConfigSyncablePath(rest, allow)) continue;
        const serverPath = `${SyncEngine.CONFIG_PREFIX}${rest}`;
        if (!locals.has(serverPath)) locals.set(serverPath, { path: file.path, stat: file.stat });
      }
    }
    const remoteConfig = new Map<string, RemoteEntry>();
    for (const [key, entry] of remote) {
      if (key.startsWith(SyncEngine.CONFIG_PREFIX)) remoteConfig.set(key, entry);
    }
    const cfgJournal = this.ctx.getConfigJournal();
    const ops = planSync(locals, remoteConfig, cfgJournal, '', null);
    return ops.map((op) => ({
      ...op,
      config: true,
      localPath: op.local ? op.local.path : this.serverPathToLocal(op.path) ?? op.path,
    }));
  }

  /** Canonical paths we are writing ourselves; vault events for them are ignored. */
  private readonly ignorePaths = new Set<string>();
  /** Per-path debounce timers, keyed by canonical path. */
  private readonly debounces = new Map<string, number>();
  /** All pending raw timer ids so dispose() can clear everything. */
  private readonly pendingTimers = new Set<number>();

  private running = false;
  private rerunRequested = false;

  /** True while any sync, restore, integrity check, repair, or key rotation is active. */
  get isBusy(): boolean {
    return this.running || this.rotating;
  }
  private journalOpsSinceFlush = 0;
  /** Obsidian's configuration folder (Vault#configDir) — excluded from sync. */
  private readonly configDir: string;
  /** Local files snapshot of the running cycle (case-collision checks). */
  private planLocals: Map<string, TFile> | null = null;

  constructor(private readonly ctx: EngineContext) {
    this.configDir = ctx.app.vault.configDir;
  }

  dispose(): void {
    for (const t of this.debounces.values()) window.clearTimeout(t);
    this.debounces.clear();
    for (const t of this.pendingTimers) window.clearTimeout(t);
    this.pendingTimers.clear();
    this.ignorePaths.clear();
  }

  /** Drop cached key material (password changed, or plugin unloading). */
  invalidateCrypto(): void {
    this.crypto = null;
    this.cryptoPassword = '';
    this.vaultId = '';
    this.salt = null;
    this.keyIdHex = '';
  }

  // ------------------------------------------------------------ event input

  onLocalCreated(path: string): void {
    this.onLocalTouched(path);
  }

  onLocalModified(path: string): void {
    this.onLocalTouched(path);
  }

  onLocalDeleted(path: string): void {
    this.pendingRenames.delete(canonicalPath(path));
    this.onLocalTouched(path);
  }

  /**
   * A rename is equivalent to deleting oldPath and creating newPath on the
   * wire, but we record the pairing so executePlan uploads newPath before
   * deleting oldPath and skips the remote delete if the upload fails.
   */
  onLocalRenamed(rawOldPath: string, rawNewPath: string): void {
    const oldPath = canonicalPath(rawOldPath);
    const newPath = canonicalPath(rawNewPath);
    const ignores = this.ignoreMatcherSync();
    const oldSyncable = isSyncablePath(oldPath, this.configDir, ignores);
    const newSyncable = isSyncablePath(newPath, this.configDir, ignores);
    const rootOld = this.pendingRenames.get(oldPath) ?? oldPath;
    this.pendingRenames.delete(oldPath);
    if (oldSyncable && newSyncable && rootOld !== newPath) {
      this.pendingRenames.set(newPath, rootOld);
    }
    if (oldSyncable) this.onLocalTouched(oldPath);
    if (newSyncable) this.onLocalTouched(newPath);
  }

  /** IMP-6: allowed files under the config folder also feed the sync cycle. */
  private isConfigWatched(rawPath: string): boolean {
    if (!this.configEnabled()) return false;
    const prefix = `${this.configDir}/`;
    if (!rawPath.startsWith(prefix)) return false;
    return isConfigSyncablePath(rawPath.slice(prefix.length), this.ctx.getSettings().configSync);
  }

  private onLocalTouched(rawPath: string): void {
    const path = canonicalPath(rawPath);
    if (!isSyncablePath(path, this.configDir, this.ignoreMatcherSync()) || this.ignorePaths.has(path)) {
      if (!this.isConfigWatched(path)) return;
    }
    const existing = this.debounces.get(path);
    if (existing !== undefined) window.clearTimeout(existing);

    const timer = window.setTimeout(() => {
      this.debounces.delete(path);
      this.pendingTimers.delete(timer);
      this.requestSync();
    }, DEBOUNCE_MS);
    this.debounces.set(path, timer);
    this.pendingTimers.add(timer);
  }

  /** Fire-and-forget entry point (ribbon, debounced events, auto-sync). */
  requestSync(): void {
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    void this.runFullSync().catch(() => {
      // runFullSync never rethrows — this is purely a safety net.
    });
  }

  // ------------------------------------------------------------ main cycle

  async runFullSync(interactive = false): Promise<SyncSummary | null> {
    if (this.running) {
      this.rerunRequested = true;
      return null;
    }
    this.running = true;
    this.runInteractive = interactive;
    this.conflictsAsked = 0;
    try {
      const settings = this.ctx.getSettings();
      const password = this.passwordOverride ?? settings.encryptionPassword;
      if (!settings.serverUrl || !settings.apiToken || !password) {
        this.ctx.setStatus('error', 'not configured (see plugin settings)');
        this.ctx.notify('E2EE Sync: set server URL, API token and E2EE password in the plugin settings first.');
        return null;
      }

      this.ctx.setStatus('syncing');
      const api = this.ensureApi(settings);

      // BK-2 + PROB-6: use cursor-based delta polling when we already hold a
      // baseline snapshot (including across restarts via ctx.getSyncCursor);
      // otherwise fetch /api/index conditionally via ETag.
      if (this.lastSyncCursor === null && this.ctx.getSyncCursor) {
        const persisted = this.ctx.getSyncCursor();
        if (persisted.cursor !== null && persisted.files !== null) {
          this.lastSyncCursor = persisted.cursor;
          this.cachedRemoteFiles = { ...persisted.files };
        }
      }
      let remoteIndex: RemoteIndex;
      let nextEtag = this.lastIndexEtag;
      if (
        this.changesSupported &&
        this.lastSyncCursor !== null &&
        this.cachedRemoteFiles !== null &&
        typeof (api as { getChanges?: unknown }).getChanges === 'function'
      ) {
        try {
          const delta = await api.getChanges(this.lastSyncCursor);
          if (delta.reset) {
            this.cachedRemoteFiles = { ...(delta.files ?? {}) };
          } else if (delta.changes) {
            Object.assign(this.cachedRemoteFiles, delta.changes);
          }
          this.lastSyncCursor = delta.cursor;
          this.ctx.setSyncCursor?.(this.lastSyncCursor, this.cachedRemoteFiles);
          remoteIndex = { files: this.cachedRemoteFiles, cursor: delta.cursor };
          nextEtag = '';
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            this.changesSupported = false;
            this.lastSyncCursor = null;
            this.cachedRemoteFiles = null;
            this.ctx.setSyncCursor?.(null, null);
            const indexResult = await api.getIndex(this.lastIndexEtag || undefined);
            if (indexResult.notModified) {
              this.ctx.setStatus('synced');
              return {
                pushed: 0, pulled: 0, moved: 0, conflicts: 0, merged: 0, skipped: 0,
                deletedLocal: 0, deletedRemote: 0, failures: [],
              };
            }
            remoteIndex = indexResult.index;
            nextEtag = indexResult.etag;
          } else {
            throw err;
          }
        }
      } else {
        const indexResult = await api.getIndex(this.lastIndexEtag || undefined);
        if (indexResult.notModified) {
          this.ctx.setStatus('synced');
          return {
            pushed: 0, pulled: 0, moved: 0, conflicts: 0, merged: 0, skipped: 0,
            deletedLocal: 0, deletedRemote: 0, failures: [],
          };
        }
        remoteIndex = indexResult.index;
        nextEtag = indexResult.etag;
        if (typeof remoteIndex.cursor === 'number') {
          this.lastSyncCursor = remoteIndex.cursor;
          this.cachedRemoteFiles = { ...(remoteIndex.files ?? {}) };
          this.ctx.setSyncCursor?.(this.lastSyncCursor, this.cachedRemoteFiles);
        }
      }

      const setup = await this.ensureSetup(api, password, remoteIndex);
      this.lastIndexEtag = nextEtag;

      const remoteAll = this.canonicalizeRemote(remoteIndex.files ?? {});
      // IMP-6: config/* entries belong to the hidden-configuration namespace
      // and never take part in the vault plan — otherwise they would surface
      // as junk files in a root "config" folder on every device.
      const remote = new Map<string, RemoteEntry>();
      for (const [key, entry] of remoteAll) {
        if (!key.startsWith(SyncEngine.CONFIG_PREFIX)) remote.set(key, entry);
      }
      const ignores = await this.currentIgnoreMatcher();
      const locals = this.collectLocalFiles(ignores);
      const journal = this.ctx.getJournal();

      // IMP-1 hygiene: with the toggle off no merge base may stay at rest in
      // data.json — purge every stored plaintext copy.
      if (!settings.enableMarkdownAutoMerge) {
        for (const record of Object.values(journal)) {
          if (record?.basePlain !== undefined) delete record.basePlain;
        }
      }

      const plan: PlannedOp[] = planSync(locals, remote, journal, this.configDir, ignores);
      // IMP-6: hidden-configuration namespace rides the same plan and the
      // same executor — the mass-deletion guard below sees both namespaces.
      plan.push(...this.planConfigSync(remoteAll));

      // IMP-5 bookkeeping: flag records of newly-ignored paths ("ignored",
      // left untouched on the server) and clear the flag when a path becomes
      // syncable again.
      let ignoreFlagsChanged = false;
      for (const [path, rec] of Object.entries(journal)) {
        if (!rec) continue;
        if (isSyncablePath(path, this.configDir, ignores)) {
          if (rec.ignored) {
            delete rec.ignored;
            ignoreFlagsChanged = true;
          }
        } else if (!rec.ignored) {
          rec.ignored = true;
          ignoreFlagsChanged = true;
        }
      }
      if (ignoreFlagsChanged) this.markJournalDirty();
      this.planLocals = locals;

      // Mass-wipe guard: a compromised server (or stolen token) can forge
      // tombstones. Unusual volumes of remote deletions require consent.
      const deletes = plan.filter((op) => op.action === 'delete-local');
      const pullsCount = plan.filter((op) => op.action === 'pull').length;
      if (
        deletes.length > 0 &&
        deletes.length >= this.massDeleteThreshold(locals.size) &&
        this.ctx.confirmMassDeletion &&
        !(await this.ctx.confirmMassDeletion(deletes.length, locals.size, pullsCount))
      ) {
        for (const op of deletes) op.action = 'forget'; // keep local files; they re-upload next cycle
        this.ctx.notify(
          `E2EE Sync: refused ${deletes.length} remote deletion(s) without confirmation — ` +
            'the local files were kept and will be re-uploaded. Verify the server before syncing again.',
          15000,
        );
      }

      const summary = await this.executePlan(plan, setup);

      await this.flushJournal(true);
      this.ctx.setStatus(summary.failures.length === 0 ? 'synced' : 'error',
        summary.failures.length === 0 ? undefined : `${summary.failures.length} file(s) failed`);

      if (!this.runInteractive && (summary.conflicts > 0 || summary.skipped > 0 || summary.failures.length > 0)) {
        const parts = [
          `${summary.pushed} pushed`,
          `${summary.pulled} pulled`,
          ...(summary.moved > 0 ? [`${summary.moved} moved`] : []),
          `${summary.conflicts} conflicts`,
          ...(summary.skipped > 0 ? [`${summary.skipped} skipped`] : []),
          `${summary.deletedLocal + summary.deletedRemote} deletions`,
        ];
        this.ctx.notify(`E2EE Sync finished — ${parts.join(', ')}.`, 8000);
      }
      return summary;
    } catch (error) {
      const offline = error instanceof ApiError && error.isNetworkError;
      this.ctx.setStatus(offline ? 'offline' : 'error', errorMessage(error));
      return null;
    } finally {
      this.running = false;
      this.planLocals = null;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        const timer = window.setTimeout(() => {
          this.pendingTimers.delete(timer);
          this.requestSync();
        }, 100);
        this.pendingTimers.add(timer);
      }
    }
  }

  // ------------------------------------------------------------- planning

  /**
   * Fold the raw index into a canonical-key map. When an NFD and an NFC
   * spelling of the same path both exist (pre-normalization 0.1.x data), the
   * live entry wins over a tombstone; API operations keep using the raw key.
   */
  private canonicalizeRemote(files: Record<string, RemoteFileInfo>): Map<string, RemoteEntry> {
    const remote = new Map<string, RemoteEntry>();
    for (const [key, info] of Object.entries(files)) {
      if (!info) continue;
      const canon = canonicalPath(key);
      const prev = remote.get(canon);
      if (!prev || (prev.info.deleted && !info.deleted)) {
        remote.set(canon, { key, info });
      }
    }
    return remote;
  }

  private collectLocalFiles(ignores?: IgnoreMatcher | null): Map<string, TFile> {
    const out = new Map<string, TFile>();
    for (const file of this.ctx.app.vault.getFiles()) {
      const path = canonicalPath(file.path);
      if (!isSyncablePath(path, this.configDir, ignores)) continue;
      // Two local files canonicalizing to the same key (an NFD/NFC pair on a
      // normalization-sensitive FS): the first one wins; the duplicate is
      // re-planned as an unsynced file once the primary is resolved.
      if (!out.has(path)) out.set(path, file);
    }
    return out;
  }

  /** More than this many (or this fraction of) remote deletions in one cycle
   *  requires the user's explicit consent — guards against server-side wipes. */
  private massDeleteThreshold(localCount: number): number {
    return Math.max(5, Math.floor(localCount * 0.1));
  }

  // ------------------------------------------------------------ execution

  /**
   * Fixed-size worker pool (PROB-7): pulls N items through `fn` with at most
   * `concurrency` in flight. JS single-threadedness makes the shared `next`
   * index race-free.
   */
  private async runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(concurrency, items.length)) },
      async () => {
        for (;;) {
          const idx = next++;
          if (idx >= items.length) return;
          await fn(items[idx]);
        }
      },
    );
    await Promise.all(workers);
  }

  /** IMP-3: map a planned action to its progress phase. */
  private static progressPhase(action: SyncAction): string {
    switch (action) {
      case 'push': return 'push';
      case 'pull': return 'pull';
      case 'conflict':
      case 'case-rename': return 'conflict';
      case 'delete-local':
      case 'delete-remote': return 'delete';
      case 'forget': return 'forget';
    }
  }

  /** IMP-3: report progress to the context, if a UI subscribed. */
  private emitProgress(chunk?: { index: number; count: number }): void {
    const s = this.progressState;
    if (!s || !this.ctx.setProgress) return;
    const p: ProgressLike = { done: s.done, total: s.total, phase: s.phase, currentPath: s.path };
    if (chunk) p.chunk = chunk;
    this.ctx.setProgress(p);
  }

  /**
   * Execute the plan with bounded parallelism (PROB-7): downloads ×3, uploads
   * (pushes + conflicts) ×2, destructive/local-mutating ops serialized ×1.
   * The planner emits exactly one op per path, so per-path ordering is
   * preserved by construction; memory stays bounded because payloads are
   * ≤ CHUNK_PLAINTEXT_BYTES per transfer after PROB-3.
   */
  private async executePlan(plan: PlannedOp[], setup: SyncSetup): Promise<SyncSummary> {
    const summary: SyncSummary = {
      pushed: 0,
      pulled: 0,
      moved: 0,
      conflicts: 0,
      merged: 0,
      skipped: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      failures: [],
    };

    // Pair oldPath -> newPath for moved/renamed files so we upload the
    // destination before deleting the source on the server and report moves
    // accurately instead of counting them as deletions.
    const pushTargets = new Map<string, PlannedOp>();
    const deleteSources = new Map<string, PlannedOp>();
    for (const op of plan) {
      if (op.action === 'push') pushTargets.set(op.path, op);
      else if (op.action === 'delete-remote') deleteSources.set(op.path, op);
    }
    const moveSourceToTarget = new Map<string, string>();
    const usedTargets = new Set<string>();
    for (const [newPath, oldPath] of this.pendingRenames) {
      if (pushTargets.has(newPath) && deleteSources.has(oldPath) && !moveSourceToTarget.has(oldPath)) {
        moveSourceToTarget.set(oldPath, newPath);
        usedTargets.add(newPath);
      }
    }
    // Offline-move heuristic: OS move/rename preserves stat.mtime. Pair 1-to-1
    // when both paths have a unique matching mtime.
    const journal = this.ctx.getJournal();
    const pushesByMtime = new Map<number, string[]>();
    for (const [newPath, op] of pushTargets) {
      if (op.config || usedTargets.has(newPath)) continue;
      const mtime = op.local?.stat.mtime;
      if (mtime && mtime > 0) {
        const list = pushesByMtime.get(mtime) ?? [];
        list.push(newPath);
        pushesByMtime.set(mtime, list);
      }
    }
    for (const [oldPath, delOp] of deleteSources) {
      if (delOp.config || moveSourceToTarget.has(oldPath)) continue;
      const oldMtime = journal[oldPath]?.localMtime;
      if (!oldMtime || oldMtime <= 0) continue;
      const candidates = pushesByMtime.get(oldMtime);
      if (candidates && candidates.length === 1) {
        const newPath = candidates[0];
        if (!usedTargets.has(newPath)) {
          moveSourceToTarget.set(oldPath, newPath);
          usedTargets.add(newPath);
        }
      }
    }

    const succeededPushes = new Set<string>();
    let done = 0;
    const total = plan.length;
    const runOp = async (op: PlannedOp): Promise<void> => {
      this.progressState = {
        done,
        total,
        phase: SyncEngine.progressPhase(op.action),
        path: op.localPath ?? op.path, // config ops display their vault path
      };
      this.emitProgress();
      try {
        switch (op.action) {
          case 'forget':
            this.putRecord(op.path, null);
            this.markJournalDirty();
            break;
          case 'push':
            await this.doPush(op, setup, summary);
            succeededPushes.add(op.path);
            break;
          case 'pull':
            await this.doPull(op, setup, summary);
            break;
          case 'conflict':
            await this.doConflict(op, setup, summary);
            break;
          case 'case-rename':
            await this.doCaseRename(op, summary);
            break;
          case 'delete-local':
            await this.doDeleteLocal(op, summary);
            break;
          case 'delete-remote': {
            const moveTarget = moveSourceToTarget.get(op.path);
            if (moveTarget !== undefined) {
              if (!succeededPushes.has(moveTarget)) {
                // Destination upload failed — keep the old server file intact.
                break;
              }
              await this.doDeleteRemote(op, setup, summary);
              this.pendingRenames.delete(moveTarget);
              summary.deletedRemote = Math.max(0, summary.deletedRemote - 1);
              summary.pushed = Math.max(0, summary.pushed - 1);
              summary.moved++;
            } else {
              await this.doDeleteRemote(op, setup, summary);
            }
            break;
          }
        }
      } catch (error) {
        summary.failures.push({ path: op.path, error: errorMessage(error) });
      } finally {
        done++;
        if (this.progressState) this.progressState.done = done;
        this.emitProgress();
      }
    };

    // Journal bookkeeping first, then local mutations (case-rename & delete-local
    // before downloads so case-only renames free the disk path), then uploads
    // BEFORE remote deletions (so interrupted moves never leave a file deleted),
    // and finally downloads.
    const forgets: PlannedOp[] = [];
    const caseRenames: PlannedOp[] = [];
    const localDeletes: PlannedOp[] = [];
    const uploads: PlannedOp[] = [];
    const remoteDeletes: PlannedOp[] = [];
    const downloads: PlannedOp[] = [];
    for (const op of plan) {
      if (op.action === 'forget') forgets.push(op);
      else if (op.action === 'case-rename') caseRenames.push(op);
      else if (op.action === 'delete-local') localDeletes.push(op);
      else if (op.action === 'push' || op.action === 'conflict') uploads.push(op);
      else if (op.action === 'delete-remote') remoteDeletes.push(op);
      else downloads.push(op);
    }
    for (const op of forgets) await runOp(op);
    await this.runPool(caseRenames, 1, runOp);
    await this.runPool(localDeletes, 1, runOp);
    await this.runPool(uploads, 2, runOp);
    await this.runPool(remoteDeletes, 1, runOp);
    await this.runPool(downloads, 3, runOp);
    this.progressState = null;

    if (summary.failures.length > 0 && !this.runInteractive) {
      const first = summary.failures[0];
      this.ctx.notify(
        `E2EE Sync: ${summary.failures.length} file(s) failed. First: ${first.path} — ${first.error}`,
        10000,
      );
    }
    return summary;
  }

  /** Read, encrypt and upload one vault file; then update its journal entry. */
  private async doPush(op: PlannedOp, setup: SyncSetup, summary: SyncSummary): Promise<void> {
    // Look the file up under its on-disk name; the op.path is canonical.
    const file = this.ctx.app.vault.getAbstractFileByPath(
      op.localPath ?? (op.local ? op.local.path : op.path),
    );
    if (!(file instanceof TFile)) return; // deleted mid-sync; next cycle tombstones it

    if (file.stat.size > MAX_FILE_BYTES) {
      throw new Error(
        `${op.path} is ${Math.round(file.stat.size / 1048576)} MB — above the sync limit of ` +
          `${Math.round(MAX_FILE_BYTES / 1048576)} MB.`,
      );
    }

    const plaintext = await this.ctx.app.vault.readBinary(file);
    const record = this.recordFor(op.path);
    const version = (record?.remoteVersion ?? 0) + 1;
    const uploaded = await this.encryptAndUpload(
      setup, op.path, plaintext, file.stat.mtime, version,
    );

    const journalEntry: SyncRecord = {
      localMtime: file.stat.mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version,
    };
    // After a successful push local == remote, so the pushed content is the
    // next merge base (IMP-1; only stored when the toggle is on).
    this.setMergeBase(op.path, journalEntry, plaintext);
    this.setBaseChunkHashes(journalEntry, uploaded.chunkHashes, uploaded.cipherHashes ?? null);
    this.putRecord(op.path, journalEntry);
    this.markJournalDirty();
    summary.pushed++;
  }

  /**
   * Encrypt `plaintext` for `path` under the setup's key at `version` and
   * upload it — single-shot for small files, chunked and resumable above
   * CHUNKED_ABOVE_BYTES (PROB-3). Large files are cut by content-defined
   * boundaries (IMP-7); the chunked result carries the plaintext chunk hashes
   * for the journal's delta planning.
   */
  private async encryptAndUpload(
    setup: SyncSetup,
    path: string,
    plaintext: ArrayBuffer,
    clientMtime: number,
    version: number,
  ): Promise<UploadResult> {
    const bytes = new Uint8Array(plaintext);
    if (plaintext.byteLength <= CHUNKED_ABOVE_BYTES) {
      const packet = await setup.crypto.encrypt(plaintext, setup.salt, path, version);
      const entry = await setup.api.upload(
        path, packet, clientMtime, await sha256Hex(new Uint8Array(packet)), {
          keyId: setup.keyIdHex,
          fileVersion: version,
        },
      );
      return { entry, chunkHashes: null };
    }

    // ---- chunked path: one v3 packet per content-defined plaintext slice
    // (IMP-7, ~64 KiB average), all bound to a single file manifest
    // (SHA-256 over the plaintext chunk hashes). Fixed 8 MiB cuts remain as
    // the fallback when CDC would exceed the server's chunk-count cap.
    let slices = cdcChunkSlices(bytes);
    if (slices.length + 1 > MAX_STAGING_CHUNKS) {
      slices = [];
      for (let o = 0; o < bytes.length; o += CHUNK_PLAINTEXT_BYTES) {
        slices.push([o, Math.min(o + CHUNK_PLAINTEXT_BYTES, bytes.length)]);
      }
    }
    const chunkHashes = new Array<string>(slices.length);
    const chunkHashBytes = new Array<Uint8Array>(slices.length);
    let manifestInput = new Uint8Array(slices.length * 32);
    for (let i = 0; i < slices.length; i++) {
      const [o, end] = slices[i];
      const h = await sha256Bytes(bytes.subarray(o, end));
      chunkHashBytes[i] = h;
      chunkHashes[i] = toHex(h);
      manifestInput.set(h, i * 32);
    }
    const fileManifest = await sha256Bytes(manifestInput);
    const manifestHex = toHex(fileManifest);
    manifestInput = new Uint8Array(0); // release the intermediate buffer

    // BK-6: use v4 (manifest part 0 + content-addressed data chunks 1..N) so
    // unchanged chunks can be reused verbatim on the server.
    const existingRecord = this.recordFor(path);
    const totalParts = slices.length + 1;
    const reuseMap: Record<string, string> = {};
    if (
      existingRecord?.baseChunkHashes &&
      existingRecord?.baseCipherHashes &&
      existingRecord.baseChunkHashes.length === existingRecord.baseCipherHashes.length
    ) {
      const prevByPlain = new Map<string, string>();
      for (let j = 0; j < existingRecord.baseChunkHashes.length; j++) {
        prevByPlain.set(existingRecord.baseChunkHashes[j], existingRecord.baseCipherHashes[j]);
      }
      for (let i = 0; i < chunkHashes.length; i++) {
        const cHash = prevByPlain.get(chunkHashes[i]);
        if (cHash) reuseMap[String(i + 1)] = cHash;
      }
    }

    // Resume an interrupted chunked upload if the manifest matches and the
    // server still holds the staging directory; otherwise open a new upload.
    let uploadId: string | null = null;
    let accepted = new Set<number>();
    if (existingRecord?.pendingUpload?.manifest === manifestHex) {
      try {
        const status = await setup.api.uploadStatus(existingRecord.pendingUpload.uploadId);
        if (status.chunkCount === totalParts) {
          uploadId = existingRecord.pendingUpload.uploadId;
          accepted = new Set(status.accepted);
        }
      } catch {
        uploadId = null;
      }
    }

    const reusedSet = new Set<number>();
    if (!uploadId) {
      const begun = await setup.api.beginUpload({
        path,
        // Declared assembled-size bound: plaintext + per-chunk header/tag
        // overhead + v4 manifest packet overhead.
        totalBytes: plaintext.byteLength + totalParts * 128 + chunkHashBytes.length * 32 + 256,
        chunkCount: totalParts,
        fileManifest: manifestHex,
        ...(Object.keys(reuseMap).length > 0 ? { reuse: reuseMap } : {}),
      });
      uploadId = begun.uploadId;
      for (const idx of begun.reused ?? []) {
        reusedSet.add(idx);
      }
      if (existingRecord) {
        existingRecord.pendingUpload = { uploadId, manifest: manifestHex };
        this.putRecord(path, existingRecord);
        this.markJournalDirty();
        await this.flushJournal(true);
      }
    }

    const cipherHashes = new Array<string>(slices.length);
    let completedChunks = 0;
    for (let i = 0; i < slices.length; i++) {
      const partIdx = i + 1;
      if (reusedSet.has(partIdx)) {
        cipherHashes[i] = reuseMap[String(partIdx)];
        completedChunks++;
      } else if (accepted.has(partIdx)) {
        completedChunks++;
      }
    }
    if (completedChunks > 0) {
      this.emitProgress({ index: completedChunks, count: slices.length });
    }

    const pendingParts: number[] = [];
    if (!accepted.has(0)) pendingParts.push(0);
    for (let i = 0; i < slices.length; i++) {
      const partIdx = i + 1;
      if (!accepted.has(partIdx) && !reusedSet.has(partIdx)) {
        pendingParts.push(partIdx);
      }
    }

    const activeUploadId = uploadId;
    await this.runPool(pendingParts, CHUNK_UPLOAD_CONCURRENCY, async (partIdx) => {
      if (partIdx === 0) {
        const manifestPacket = await setup.crypto.encryptManifestV4(
          chunkHashBytes, setup.salt, path, version, fileManifest,
        );
        await this.putChunkWithRetry(setup, activeUploadId, 0, manifestPacket);
        return;
      }
      const i = partIdx - 1;
      const [o, end] = slices[i];
      const chunkPlain = bytes.slice(o, end);
      const packet = await setup.crypto.encryptChunkV4(
        chunkPlain.buffer, setup.salt, path, chunkHashBytes[i],
      );
      cipherHashes[i] = await sha256Hex(new Uint8Array(packet));
      await this.putChunkWithRetry(setup, activeUploadId, partIdx, packet);
      completedChunks++;
      this.emitProgress({ index: completedChunks, count: slices.length });
    });

    const entry = await setup.api.commitUpload(activeUploadId, {
      clientMtime,
      keyId: setup.keyIdHex,
      fileVersion: version,
    });
    if (existingRecord?.pendingUpload) {
      delete existingRecord.pendingUpload;
    }
    return {
      entry,
      chunkHashes,
      cipherHashes: cipherHashes.every((h) => typeof h === 'string' && h.length === 64) ? cipherHashes : null,
    };
  }

  /** PUT one chunk with bounded retries (network errors) and status-based resume. */
  private async putChunkWithRetry(
    setup: SyncSetup,
    uploadId: string,
    n: number,
    packet: ArrayBuffer,
  ): Promise<void> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= CHUNK_RETRIES; attempt++) {
      try {
        await setup.api.uploadChunk(uploadId, n, packet, await sha256Hex(new Uint8Array(packet)));
        return;
      } catch (error) {
        lastError = error;
        if (!(error instanceof ApiError) || !error.isNetworkError) throw error;
        await new Promise((r) => window.setTimeout(r, 500 * (attempt + 1)));
      }
    }
    // One resume pass: ask the server what it actually holds.
    try {
      const status = await setup.api.uploadStatus(uploadId);
      if (status.accepted.includes(n)) return;
    } catch {
      /* fall through to rethrow */
    }
    throw lastError;
  }

  /** Download, decrypt and write one remote file; then update its journal. */
  private async doPull(op: PlannedOp, setup: SyncSetup, summary: SyncSummary): Promise<void> {
    const remote = op.remote;
    if (!remote) throw new Error('Pull planned without remote metadata.');

    const record = this.recordFor(op.path);
    const manifest = remote.manifest && remote.manifest.length === 64 ? remote.manifest : null;

    // Cheap pre-decrypt rollback check from the (untrusted) index counters —
    // authoritative verification happens on the authenticated packet below.
    if (record && (remote.ver ?? 0) > 0 && (remote.ver ?? 0) < record.remoteVersion) {
      throw new Error(
        `Rollback detected: server reports version ${remote.ver} for ${op.path}, ` +
          `but this device already synced version ${record.remoteVersion} — refusing the pull.`,
      );
    }

    let plaintext: ArrayBuffer | null = null;
    let packetVersion = 0;
    let deltaChunkHashes: string[] | null = null;
    let deltaCipherHashes: string[] | null = null;

    // Delta download (BK-6 paired): when a local copy exists and the server
    // exposes a v4 chunk map + Range download, fetch only changed chunks.
    const localCandidate = op.local
      ? this.ctx.app.vault.getAbstractFileByPath(op.local.path)
      : this.ctx.app.vault.getAbstractFileByPath(op.localPath ?? op.path);
    if (manifest && localCandidate instanceof TFile) {
      const delta = await this.tryDeltaPull(op, remote, manifest, localCandidate, record, setup);
      if (delta) {
        plaintext = delta.plaintext;
        packetVersion = delta.packetVersion;
        deltaChunkHashes = delta.chunkHashes;
        deltaCipherHashes = delta.cipherHashes;
      }
    }

    if (plaintext === null) {
      let packet: ArrayBuffer;
      try {
        packet = await setup.api.download(op.remoteKey ?? op.path);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          // Deleted on another device between index and download — accept it.
          this.putRecord(op.path, null);
          this.markJournalDirty();
          return;
        }
        throw error;
      }

      // The index hash is the only server-issued claim we can independently
      // check: reject rollback/replay and disk-vs-index divergence loudly,
      // before decryption or any local write.
      const actualHash = await sha256Hex(new Uint8Array(packet));
      if (actualHash !== remote.hash) {
        throw new Error(
          `Integrity check failed: downloaded bytes do not match the server index ` +
            `(rollback or corruption) — refusing to overwrite ${op.path}.`,
        );
      }

      if (manifest) {
        const manifestBytes = hexToBytes(manifest);
        const peek = peekV3(new Uint8Array(packet));
        if (peek && peek.keyId && peek.keyId !== setup.keyIdHex) {
          throw new CryptoError(
            `${op.path} was encrypted with a different E2EE password (key ${peek.keyId.slice(0, 8)}…). ` +
              'If the password was changed on another device, update it in the plugin settings.',
          );
        }
        const res = await setup.crypto.decryptChunked(packet, op.path, manifestBytes);
        plaintext = res.plaintext;
        packetVersion = res.version;
      } else {
        const peek = peekV3(new Uint8Array(packet));
        if (peek && peek.keyId && peek.keyId !== setup.keyIdHex) {
          throw new CryptoError(
            `${op.path} was encrypted with a different E2EE password (key ${peek.keyId.slice(0, 8)}…). ` +
              'If the password was changed on another device, update it in the plugin settings.',
          );
        }
        const res = await setup.crypto.decrypt(packet, op.path); // CryptoError on wrong password
        plaintext = res.plaintext;
        packetVersion = res.version ?? 0;
      }
    }

    // PROB-2: the authenticated version counter must never move backwards.
    const refusal = record ? rollbackReason(record.remoteVersion, packetVersion) : null;
    if (refusal) throw new Error(`${refusal} (${op.path})`);

    // PROB-4: on case-insensitive filesystems a pull must never overwrite a
    // different local file that differs only by ASCII case. Config-namespace
    // pulls write under their vault path (op.localPath).
    const localTarget = op.localPath ?? op.path;
    const caseVariant = findCaseVariant(localTarget, this.planLocals?.keys() ?? []);
    const targetLocal = caseVariant
      ? this.uniqueConflictPath(localTarget, '_remote-case_')
      : localTarget;
    const targetPath = op.config
      ? this.localPathToServer(targetLocal) ?? op.path // journal/AAD key stays in config/
      : targetLocal;
    if (caseVariant) {
      this.ctx.notify(
        `Case collision: "${localTarget}" and "${caseVariant}" differ only by letter case — ` +
          `the downloaded copy was saved as "${targetLocal}".`,
        12000,
      );
    }

    // Match the local counterpart under its on-disk name when we know it.
    const existing = this.ctx.app.vault.getAbstractFileByPath(
      !caseVariant && op.local ? op.local.path : targetLocal,
    );
    if (existing && !(existing instanceof TFile)) {
      throw new Error(`Local path exists but is a folder: ${targetLocal}`);
    }

    this.beginIgnore(targetLocal); // our own write must not re-trigger sync
    try {
      if (existing) {
        await this.ctx.app.vault.modifyBinary(existing, plaintext);
      } else {
        await this.ensureParentFolder(targetLocal);
        await this.ctx.app.vault.createBinary(targetLocal, plaintext);
      }
    } catch (error) {
      this.ignorePaths.delete(targetLocal);
      throw error;
    }

    // The write bumps the local mtime to "now" — the journal must record that
    // exact value, otherwise the next cycle would mistake our own pull for a
    // local modification and push it right back.
    const written = this.ctx.app.vault.getAbstractFileByPath(targetLocal);
    const journalEntry: SyncRecord = {
      localMtime: written instanceof TFile ? written.stat.mtime : Date.now(),
      remoteHash: remote.hash,
      remoteMtime: remote.mtime,
      remoteVersion: packetVersion,
    };
    // The pulled copy is the next merge base (IMP-1) + delta baseline if pulled via chunk-map.
    this.setMergeBase(targetPath, journalEntry, plaintext);
    if (deltaChunkHashes) {
      this.setBaseChunkHashes(journalEntry, deltaChunkHashes, deltaCipherHashes);
    }
    this.putRecord(targetPath, journalEntry);
    if (caseVariant) this.putRecord(op.path, null);
    this.markJournalDirty();
    summary.pulled++;
  }

  /**
   * Attempt a v4 delta download using `/api/chunk-map` + `Range` requests,
   * reusing unchanged local CDC chunks from disk. Returns null if the server
   * or blob does not support v4 delta downloads (caller falls back to full GET).
   */
  private async tryDeltaPull(
    op: PlannedOp,
    remote: RemoteFileInfo,
    manifestHex: string,
    localFile: TFile,
    record: SyncRecord | undefined,
    setup: SyncSetup,
  ): Promise<{
    plaintext: ArrayBuffer;
    packetVersion: number;
    chunkHashes: string[];
    cipherHashes: string[];
  } | null> {
    if (
      typeof (setup.api as { getChunkMap?: unknown }).getChunkMap !== 'function' ||
      typeof (setup.api as { downloadRange?: unknown }).downloadRange !== 'function' ||
      typeof (setup.crypto as { decryptManifestV4?: unknown }).decryptManifestV4 !== 'function' ||
      typeof (setup.crypto as { decryptChunkV4?: unknown }).decryptChunkV4 !== 'function'
    ) {
      return null;
    }

    const remoteKey = op.remoteKey ?? op.path;
    const parts = await setup.api.getChunkMap(remoteKey);
    if (!parts || parts.length < 2) return null;

    const p0Meta = parts[0];
    const p0Buf = await setup.api.downloadRange(remoteKey, p0Meta.offset, p0Meta.offset + p0Meta.length - 1);
    if ((await sha256Hex(new Uint8Array(p0Buf))) !== p0Meta.hash) {
      throw new Error(`Integrity check failed for ${op.path} manifest chunk.`);
    }
    const p0Bytes = new Uint8Array(p0Buf);
    if (p0Bytes[0] !== 0x04) return null; // legacy v3 chunked blob
    const peek = peekV3(p0Bytes);
    if (peek && peek.keyId && peek.keyId !== setup.keyIdHex) {
      throw new CryptoError(
        `${op.path} was encrypted with a different E2EE password (key ${peek.keyId.slice(0, 8)}…). ` +
          'If the password was changed on another device, update it in the plugin settings.',
      );
    }

    const mf = await setup.crypto.decryptManifestV4(p0Buf, op.path, hexToBytes(manifestHex));
    if (parts.length !== mf.chunkCount + 1) return null;

    const refusal = record ? rollbackReason(record.remoteVersion, mf.version) : null;
    if (refusal) throw new Error(`${refusal} (${op.path})`);

    // Index existing local CDC chunks by plaintext SHA-256.
    const localBytes = new Uint8Array(await this.ctx.app.vault.readBinary(localFile));
    const localSlices = cdcChunkSlices(localBytes);
    const localByHash = new Map<string, Uint8Array>();
    for (const [o, end] of localSlices) {
      const slice = localBytes.subarray(o, end);
      const h = await sha256Hex(slice);
      if (!localByHash.has(h)) localByHash.set(h, slice);
    }

    const assembledChunks = new Array<Uint8Array>(mf.chunkCount);
    const chunkHashes = new Array<string>(mf.chunkCount);
    let totalBytes = 0;

    // Fetch missing/changed chunks in parallel via bounded pool.
    const missingIndices: number[] = [];
    for (let i = 0; i < mf.chunkCount; i++) {
      const plainHex = toHex(mf.plainHashes[i]);
      chunkHashes[i] = plainHex;
      const localSlice = localByHash.get(plainHex);
      if (localSlice) {
        assembledChunks[i] = localSlice;
        totalBytes += localSlice.byteLength;
      } else {
        missingIndices.push(i);
      }
    }

    await this.runPool(missingIndices, CHUNK_UPLOAD_CONCURRENCY, async (i) => {
      const partMeta = parts[i + 1];
      const partBuf = await setup.api.downloadRange(
        remoteKey,
        partMeta.offset,
        partMeta.offset + partMeta.length - 1,
      );
      if ((await sha256Hex(new Uint8Array(partBuf))) !== partMeta.hash) {
        throw new Error(`Integrity check failed for ${op.path} chunk ${i}.`);
      }
      const pt = await setup.crypto.decryptChunkV4(partBuf, op.path, mf.plainHashes[i], mf.keyId);
      const bytes = new Uint8Array(pt);
      assembledChunks[i] = bytes;
      totalBytes += bytes.byteLength;
    });

    const out = new Uint8Array(totalBytes);
    let outOff = 0;
    for (const c of assembledChunks) {
      out.set(c, outOff);
      outOff += c.byteLength;
    }

    return {
      plaintext: out.buffer,
      packetVersion: mf.version,
      chunkHashes,
      cipherHashes: parts.slice(1).map((p) => p.hash),
    };
  }

  // ------------------------------------------------- Markdown merge (IMP-1)

  /** Is the opt-in three-way Markdown merge active for this cycle? */
  private mergeBaseEnabled(): boolean {
    return this.ctx.getSettings().enableMarkdownAutoMerge === true;
  }

  /** Only .md notes up to the merge size cap are auto-merge candidates. */
  private isMergeCandidate(path: string, byteLength: number): boolean {
    return /\.md$/i.test(path) && byteLength <= MERGE_MAX_BYTES;
  }

  /**
   * IMP-7: store (or drop) the plaintext chunk hashes of the last upload —
   * the delta-planning baseline. Capped to bound data.json growth.
   */
  private setBaseChunkHashes(
    entry: SyncRecord,
    chunkHashes: string[] | null,
    cipherHashes: string[] | null = null,
  ): void {
    if (chunkHashes && chunkHashes.length > 0 && chunkHashes.length <= MAX_BASE_CHUNK_HASHES) {
      entry.baseChunkHashes = chunkHashes;
      if (cipherHashes && cipherHashes.length === chunkHashes.length) {
        entry.baseCipherHashes = cipherHashes;
      } else {
        delete entry.baseCipherHashes;
      }
    } else {
      delete entry.baseChunkHashes;
      delete entry.baseCipherHashes;
    }
  }

  /**
   * Record (or drop) the merge base on a fresh journal entry. The base is
   * plaintext at rest in data.json — stored only while the toggle is on and
   * only for eligible notes, purged otherwise.
   */
  private setMergeBase(path: string, entry: SyncRecord, plaintext: ArrayBuffer | null): void {
    if (plaintext !== null && this.mergeBaseEnabled() && this.isMergeCandidate(path, plaintext.byteLength)) {
      entry.basePlain = new TextDecoder().decode(plaintext);
    } else {
      delete entry.basePlain;
    }
  }

  /**
   * IMP-1: attempt a three-way merge of a conflicted Markdown note.
   * base = the journal's stored copy, ours = the local file, theirs = the
   * decrypted remote packet (integrity-checked like a pull). On a clean merge
   * the result is written locally and pushed to the original path; any
   * overlap returns false and the caller falls back to keep-both. Hard
   * failures (network, crypto) propagate — the next cycle retries.
   */
  private async tryMarkdownMerge(
    op: PlannedOp,
    setup: SyncSetup,
    summary: SyncSummary,
    record: SyncRecord | undefined,
  ): Promise<boolean> {
    if (!op.local || !op.remote || !record?.basePlain) return false;
    if (!this.isMergeCandidate(op.path, record.basePlain.length)) return false;

    const local = this.ctx.app.vault.getAbstractFileByPath(op.local.path);
    if (!(local instanceof TFile)) return false;
    if (local.stat.size > MERGE_MAX_BYTES) return false;

    // theirs: download + verify + decrypt exactly like doPull would.
    const remote = op.remote;
    let packet: ArrayBuffer;
    try {
      packet = await setup.api.download(op.remoteKey ?? op.path);
    } catch {
      return false; // remote vanished mid-sync — keep-both flow re-checks
    }
    if ((await sha256Hex(new Uint8Array(packet))) !== remote.hash) return false;
    const manifest = remote.manifest && remote.manifest.length === 64 ? remote.manifest : null;
    const theirs = manifest
      ? (await setup.crypto.decryptChunked(packet, op.path, hexToBytes(manifest))).plaintext
      : (await setup.crypto.decrypt(packet, op.path)).plaintext;

    const ours = await this.ctx.app.vault.readBinary(local);
    const decoder = new TextDecoder();
    const result = merge3(record.basePlain, decoder.decode(ours), decoder.decode(theirs));
    if (result.kind !== 'merged') return false;

    // 1. Write the merged note locally (our own write must not re-trigger sync).
    const mergedBytes = new TextEncoder().encode(result.text);
    const mergedBuffer = mergedBytes.buffer;
    const localPath = op.localPath ?? op.local.path;
    this.beginIgnore(localPath);
    try {
      await this.ctx.app.vault.modifyBinary(local, mergedBuffer);
    } catch (error) {
      this.ignorePaths.delete(localPath);
      throw error;
    }

    // 2. Push the merged content to the original path. A failure here leaves
    //    the merged local file unjournaled — the next cycle plans a push and
    //    converges (no data can be lost: theirs is untouched on the server).
    const written = this.ctx.app.vault.getAbstractFileByPath(localPath);
    const mtime = written instanceof TFile ? written.stat.mtime : local.stat.mtime;
    const version = Math.max(record.remoteVersion ?? 0, remote.ver ?? 0) + 1;
    const uploaded = await this.encryptAndUpload(setup, op.path, mergedBuffer, mtime, version);
    const journalEntry: SyncRecord = {
      localMtime: mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version,
    };
    this.setMergeBase(op.path, journalEntry, mergedBuffer);
    this.setBaseChunkHashes(journalEntry, uploaded.chunkHashes, uploaded.cipherHashes ?? null);
    this.putRecord(op.path, journalEntry);
    this.markJournalDirty();

    summary.merged++;
    if (this.runInteractive) {
      this.ctx.notify(`Conflict in ${op.path} resolved by Markdown auto-merge.`, 6000);
    }
    return true;
  }

  /**
   * IMP-2: route a conflict to the user's choice. Auto-sync runs prompt for
   * at most CONFLICT_PROMPT_LIMIT conflicts and batch keep-both for the rest
   * (UI-storm guard); prompts are serialized so the upload pool can never
   * stack two modals. Null (Esc) resolves to keep-both.
   */
  private askConflictResolution(path: string, info?: ConflictInfo): Promise<ConflictResolution | null> {
    const ask = this.ctx.resolveConflict?.bind(this.ctx);
    if (!ask) return Promise.resolve('both');
    if (!this.runInteractive && this.conflictsAsked >= CONFLICT_PROMPT_LIMIT) {
      return Promise.resolve('both');
    }
    this.conflictsAsked++;
    const run = this.conflictPromptChain.then(() => ask(path, info));
    this.conflictPromptChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Build metadata + optional line diff for the interactive conflict modal. */
  private async buildConflictInfo(
    op: PlannedOp,
    local: TFile,
    setup: SyncSetup,
  ): Promise<ConflictInfo> {
    const info: ConflictInfo = {
      path: op.path,
      localMtime: local.stat.mtime,
      localSize: local.stat.size,
      remoteMtime: op.remote?.mtime,
      remoteSize: op.remote?.size,
    };
    const isText = /\.(md|txt|json|css|ya?ml|csv)$/i.test(op.path);
    const maxPreviewBytes = 256 * 1024;
    if (!isText || !op.remote || op.remote.size > maxPreviewBytes || local.stat.size > maxPreviewBytes) {
      return info;
    }
    try {
      const [localBuf, packet] = await Promise.all([
        this.ctx.app.vault.readBinary(local),
        setup.api.download(op.remoteKey ?? op.path),
      ]);
      const decrypted = await setup.crypto.decrypt(packet, op.path);
      const dec = new TextDecoder();
      info.diffLines = computeLineDiff(dec.decode(decrypted.plaintext), dec.decode(localBuf));
    } catch {
      // Preview failure must never block conflict resolution.
    }
    return info;
  }

  /** IMP-2 "keep mine": overwrite the remote original with the local version. */
  private async pushLocalOverRemote(
    op: PlannedOp,
    setup: SyncSetup,
    summary: SyncSummary,
    record: SyncRecord | undefined,
  ): Promise<void> {
    const local = this.ctx.app.vault.getAbstractFileByPath(
      op.localPath ?? (op.local ? op.local.path : op.path),
    );
    if (!(local instanceof TFile)) return;
    const plaintext = await this.ctx.app.vault.readBinary(local);
    const version = Math.max(record?.remoteVersion ?? 0, op.remote?.ver ?? 0) + 1;
    const uploaded = await this.encryptAndUpload(
      setup, op.path, plaintext, local.stat.mtime, version,
    );
    const entry: SyncRecord = {
      localMtime: local.stat.mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version,
    };
    this.setMergeBase(op.path, entry, plaintext);
    this.setBaseChunkHashes(entry, uploaded.chunkHashes, uploaded.cipherHashes ?? null);
    this.putRecord(op.path, entry);
    this.markJournalDirty();
    summary.pushed++;
    this.ctx.notify(`Conflict in ${op.path} resolved: your version was kept.`, 6000);
  }

  /**
   * "Keep both" conflict resolution — ordered so a failure never leaves
   * duplicate debris and a retry is idempotent:
   *  1. upload the local version to <name>_conflict_<timestamp>.<ext> FIRST,
   *  2. only then create the local copy of it and journal it,
   *  3. download the remote version into the original path.
   * When the Markdown auto-merge (IMP-1) is enabled and produces a clean
   * three-way merge, the conflict resolves without any duplicate copy.
   * With the interactive hook (IMP-2) the user picks the outcome instead.
   */
  private async doConflict(op: PlannedOp, setup: SyncSetup, summary: SyncSummary): Promise<void> {
    if (!op.local) return;
    const local = this.ctx.app.vault.getAbstractFileByPath(op.local.path);
    if (!(local instanceof TFile)) return; // vanished mid-sync; next cycle retries

    const record = this.recordFor(op.path);
    if (this.mergeBaseEnabled()) {
      const merged = await this.tryMarkdownMerge(op, setup, summary, record);
      if (merged) return;
    }

    const info = this.ctx.resolveConflict && (this.runInteractive || this.conflictsAsked < CONFLICT_PROMPT_LIMIT)
      ? await this.buildConflictInfo(op, local, setup)
      : undefined;
    const choice = await this.askConflictResolution(op.path, info);
    if (choice === 'skip') {
      // Leave local and remote untouched; the conflict re-plans next cycle.
      summary.skipped++;
      this.ctx.notify(`Conflict in ${op.path} skipped — it will be offered again next sync.`, 6000);
      return;
    }
    if (choice === 'mine') {
      await this.pushLocalOverRemote(op, setup, summary, record);
      return;
    }
    if (choice === 'remote') {
      // The local edits are discarded (the modal says so up front).
      // doPull journals and counts the pull itself.
      await this.doPull({ ...op, local: undefined, remoteKey: op.remoteKey }, setup, summary);
      this.ctx.notify(`Conflict in ${op.path} resolved: the server version was kept.`, 6000);
      return;
    }

    // Conflict copies live next to the original (vault path); their server
    // key follows the namespace (config ops -> config/<copy name>).
    const conflictLocal = this.uniqueConflictPath(op.localPath ?? op.path);
    const conflictPath = op.config
      ? this.localPathToServer(conflictLocal) ?? conflictLocal
      : conflictLocal;
    const localCopy = await this.ctx.app.vault.readBinary(local);
    const version = (record?.remoteVersion ?? 0) + 1;

    // 1. Preserve the local version remotely first — a network failure here
    //    leaves no local debris and the next cycle simply retries.
    const uploaded = await this.encryptAndUpload(
      setup, conflictPath, localCopy, local.stat.mtime, version,
    );

    // 2. Materialize the copy locally and journal it.
    this.beginIgnore(conflictLocal);
    try {
      await this.ctx.app.vault.createBinary(conflictLocal, localCopy);
    } catch (error) {
      this.ignorePaths.delete(conflictLocal);
      throw error;
    }
    const written = this.ctx.app.vault.getAbstractFileByPath(conflictLocal);
    const conflictEntry: SyncRecord = {
      localMtime: written instanceof TFile ? written.stat.mtime : local.stat.mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version,
    };
    // A fresh conflict copy has no common ancestor yet — no merge base and
    // no delta baseline.
    this.setMergeBase(conflictPath, conflictEntry, null);
    this.setBaseChunkHashes(conflictEntry, uploaded.chunkHashes, uploaded.cipherHashes ?? null);
    this.putRecord(conflictPath, conflictEntry);
    this.markJournalDirty();

    // 3. Remote wins the original path.
    await this.doPull({ ...op, local: undefined, remoteKey: op.remoteKey }, setup, summary);

    summary.conflicts++;
    this.ctx.notify(
      `Conflict detected in file: ${op.localPath ?? op.path}\nBoth versions kept — local copy saved as: ${conflictLocal}`,
      10000,
    );
  }

  /** Keep-both for two local files differing only by ASCII case (PROB-4). */
  private async doCaseRename(
    op: PlannedOp,
    summary: SyncSummary,
  ): Promise<void> {
    const file = op.local instanceof TFile ? op.local : null;
    const target = file ?? this.ctx.app.vault.getAbstractFileByPath(op.localPath ?? op.path);
    if (!(target instanceof TFile)) return;
    const localPath = op.localPath ?? op.path;
    const renamed = this.uniqueConflictPath(localPath, '_case-collision_');
    this.beginIgnore(localPath);
    this.beginIgnore(renamed);
    try {
      await this.ctx.app.vault.rename(target, renamed);
    } catch (error) {
      this.ignorePaths.delete(localPath);
      this.ignorePaths.delete(renamed);
      throw error;
    }
    // The renamed file is untracked; the old key is forgotten so a possible
    // remote entry under it resolves through the normal rules next cycle.
    this.planLocals?.delete(localPath);
    this.putRecord(op.path, null);
    this.markJournalDirty();
    summary.conflicts++;
    this.ctx.notify(
      `Case collision: "${localPath}" and another file differ only by letter case — ` +
        `renamed to "${renamed}" so both are kept.`,
      12000,
    );
  }

  private async doDeleteLocal(op: PlannedOp, summary: SyncSummary): Promise<void> {
    const localPath = op.localPath ?? (op.local ? op.local.path : op.path);
    const file = this.ctx.app.vault.getAbstractFileByPath(localPath);
    if (file instanceof TFile) {
      this.beginIgnore(localPath);
      try {
        await this.ctx.app.fileManager.trashFile(file); // respects user's deletion preference; .trash is excluded from sync
      } catch (error) {
        this.ignorePaths.delete(localPath);
        throw error;
      }
    }
    this.planLocals?.delete(localPath);
    this.planLocals?.delete(op.path);
    this.putRecord(op.path, null);
    this.markJournalDirty();
    summary.deletedLocal++;
  }

  private async doDeleteRemote(op: PlannedOp, setup: SyncSetup, summary: SyncSummary): Promise<void> {
    try {
      await setup.api.deleteFile(op.remoteKey ?? op.path);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        // Already deleted on another device (tombstone still present for us).
      } else {
        throw error;
      }
    }
    this.putRecord(op.path, null);
    this.markJournalDirty();
    summary.deletedRemote++;
  }

  // --------------------------------------------------- restore from server (IMP-4)

  /**
   * Fresh-clone path: wipe this device's sync journal and re-download every
   * live file from the server. Never deletes — with an empty journal and an
   * empty local snapshot the planner can only plan pulls, so the
   * mass-deletion guard is inapplicable by construction. Existing local files
   * are overwritten with the server copy (that is the point of a restore);
   * local files absent from the server are left untouched.
   *
   * `confirm` receives the dry-run live-file count before anything is wiped;
   * a false resolve aborts without changes. Rollback version checks do not
   * apply to the wiped journal — a restore intentionally re-baselines the
   * device on the server's current state.
   */
  async restoreFromServer(
    confirm?: (liveCount: number) => Promise<boolean>,
  ): Promise<{ pulled: number; failures: number } | null> {
    const settings = this.ctx.getSettings();
    const password = this.passwordOverride ?? settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      this.ctx.notify('E2EE Sync: set server URL, API token and E2EE password in the plugin settings first.');
      return null;
    }
    if (this.running) {
      this.ctx.notify('E2EE Sync: a sync is already running — try again when it finishes.');
      return null;
    }
    this.running = true;
    try {
      const api = this.ensureApi(settings);
      const { index } = await api.getIndex(); // unconditional — no 304 shortcut
      const setup = await this.ensureSetup(api, password, index);

      const liveCount = Object.entries(index.files ?? {}).filter(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p)),
      ).length;
      if (confirm && !(await confirm(liveCount))) {
        this.ctx.setStatus('idle');
        return null;
      }

      for (const path of Object.keys(this.ctx.getJournal())) {
        this.ctx.setJournalEntry(path, null);
      }
      // IMP-6: the config namespace re-baselines together with the vault.
      const cfgJournal = this.ctx.getConfigJournal?.();
      if (cfgJournal) {
        for (const path of Object.keys(cfgJournal)) this.ctx.setConfigJournalEntry?.(path, null);
      }
      this.lastIndexEtag = '';
      this.lastSyncCursor = null;
      this.cachedRemoteFiles = null;
      this.ctx.setSyncCursor?.(null, null);

      const remoteAll = this.canonicalizeRemote(index.files ?? {});
      const remote = new Map<string, RemoteEntry>();
      for (const [key, entry] of remoteAll) {
        if (!key.startsWith(SyncEngine.CONFIG_PREFIX)) remote.set(key, entry);
      }
      const ignores = await this.currentIgnoreMatcher();
      const plan: PlannedOp[] = planSync(new Map(), remote, {}, this.configDir, ignores);
      // Every live config/ entry plans a pull (locals treated as empty).
      plan.push(...this.planConfigSync(remoteAll, true));
      // planLocals feeds the write-time case-collision guard in doPull.
      this.planLocals = this.collectLocalFiles(ignores);
      this.ctx.setStatus('syncing', `restoring ${liveCount} file(s)…`);
      const summary = await this.executePlan(plan, setup);
      await this.flushJournal(true);
      this.ctx.setStatus(
        summary.failures.length === 0 ? 'synced' : 'error',
        summary.failures.length === 0 ? undefined : `${summary.failures.length} file(s) failed`,
      );
      return { pulled: summary.pulled, failures: summary.failures.length };
    } catch (error) {
      const offline = error instanceof ApiError && error.isNetworkError;
      this.ctx.setStatus(offline ? 'offline' : 'error', errorMessage(error));
      return null;
    } finally {
      this.planLocals = null;
      this.running = false;
    }
  }

  // ---------------------------------------------------- integrity audit (PROB-10)

  /** Result of a full-store integrity verification. */
  async verifyIntegrity(): Promise<{
    checked: number;
    hashMismatch: string[];
    decryptFailed: string[];
    failures: Array<{ path: string; error: string }>;
  } | null> {
    const settings = this.ctx.getSettings();
    const password = this.passwordOverride ?? settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      this.ctx.notify('E2EE Sync: set server URL, API token and E2EE password first.');
      return null;
    }
    if (this.running || this.rotating) {
      this.ctx.notify('E2EE Sync: a sync is already running — try again when it finishes.');
      return null;
    }
    this.running = true;
    try {
      const api = this.ensureApi(settings);
      const { index } = await api.getIndex();
      const setup = await this.ensureSetup(api, password, index);

      const targets = Object.entries(index.files)
        .filter(([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p)))
        .map(([key, info]) => ({ key, path: canonicalPath(key), info }));

      const report = {
        checked: 0,
        hashMismatch: [] as string[],
        decryptFailed: [] as string[],
        failures: [] as Array<{ path: string; error: string }>,
      };

      let done = 0;
      await this.runPool(targets, 3, async ({ key, path, info }) => {
        try {
          const blob = await api.download(key);
          report.checked++;
          if ((await sha256Hex(new Uint8Array(blob))) !== info.hash) {
            report.hashMismatch.push(path); // server index and stored bytes disagree
            return;
          }
          if (info.manifest && info.manifest.length === 64) {
            await setup.crypto.decryptChunked(blob, path, hexToBytes(info.manifest));
          } else {
            await setup.crypto.decrypt(blob, path);
          }
        } catch (error) {
          if (error instanceof CryptoError) report.decryptFailed.push(path);
          else report.failures.push({ path, error: errorMessage(error) });
        } finally {
          done++;
          this.ctx.setProgress?.({ done, total: targets.length, phase: 'pull', currentPath: path });
        }
      });
      return report;
    } catch (error) {
      this.ctx.setStatus('error', errorMessage(error));
      return null;
    } finally {
      this.running = false;
    }
  }

  /**
   * Re-push the intact local copies of the given paths (ver + 1), repairing
   * server-side damage detected by verifyIntegrity. Paths without a healthy
   * local file are skipped and reported.
   */
  async repairPaths(paths: string[]): Promise<{ repaired: string[]; skipped: string[] }> {
    if (this.running || this.rotating) {
      throw new Error('A sync operation is already in progress.');
    }
    this.running = true;
    try {
      const settings = this.ctx.getSettings();
      const password = this.passwordOverride ?? settings.encryptionPassword;
      const api = this.ensureApi(settings);
      const meta = await api.getMeta();
      const salt = await saltFromVaultId(meta.vaultId);
      const cryptoMgr = new CryptoManager(password, salt);
      const km = await cryptoMgr.keyMaterial(salt);
      const setup: SyncSetup = { api, crypto: cryptoMgr, salt, keyIdHex: toHex(km.keyId) };

      const repaired: string[] = [];
      const skipped: string[] = [];
      let done = 0;
      await this.runPool(paths, 2, async (path) => {
        try {
          const localPath = this.serverPathToLocal(path) ?? path;
          const file = this.ctx.app.vault.getAbstractFileByPath(localPath);
          if (!(file instanceof TFile)) {
            skipped.push(path);
            return;
          }
          const plaintext = await this.ctx.app.vault.readBinary(file);
          const record = this.recordFor(path);
          const version = (record?.remoteVersion ?? 0) + 1;
          const uploaded = await this.encryptAndUpload(setup, path, plaintext, file.stat.mtime, version);
          const repairEntry: SyncRecord = {
            localMtime: file.stat.mtime,
            remoteHash: uploaded.entry.hash,
            remoteMtime: uploaded.entry.mtime,
            remoteVersion: version,
          };
          this.setMergeBase(path, repairEntry, plaintext);
          this.setBaseChunkHashes(repairEntry, uploaded.chunkHashes, uploaded.cipherHashes ?? null);
          this.putRecord(path, repairEntry);
          this.markJournalDirty();
          repaired.push(path);
        } catch {
          skipped.push(path);
        } finally {
          done++;
          this.ctx.setProgress?.({ done, total: paths.length, phase: 'push', currentPath: path });
        }
      });
      await this.flushJournal(true);
      return { repaired, skipped };
    } finally {
      this.running = false;
    }
  }

  // ---------------------------------------------------- password rotation

  /**
   * PROB-1 — rotate the vault's E2EE password without bricking sync:
   *  1. verify the OLD password against the current verifier (fail-closed,
   *     nothing is modified on a mismatch),
   *  2. seed a verifier for the new key (both coexist),
   *  3. re-encrypt and re-push every live file under the new key, version
   *     counters carrying over (+1),
   *  4. once every live entry carries the new keyId, remove the old verifier.
   * The journal survives — version counters, not hashes, carry the history.
   * Interrupted rotations are resumable: files already under the new key are
   * skipped when the same rotation is rerun.
   */
  async rotatePassword(oldPassword: string, newPassword: string): Promise<void> {
    if (oldPassword === newPassword) {
      throw new Error('The new E2EE password must differ from the current one.');
    }
    if (this.rotating) throw new Error('A password rotation is already in progress.');
    this.rotating = true;
    try {
      const settings = this.ctx.getSettings();
      const api = this.ensureApi(settings);
      const meta = await api.getMeta();
      const salt = await saltFromVaultId(meta.vaultId);

      const oldManager = new CryptoManager(oldPassword, salt);
      const oldKm = await oldManager.keyMaterial(salt);
      const oldHex = toHex(oldKm.keyId);
      const newManager = new CryptoManager(newPassword, salt);
      const newKm = await newManager.keyMaterial(salt);
      const newHex = toHex(newKm.keyId);

      // 1. Fail-closed check of the old password before touching anything.
      const oldSetup: SyncSetup = {
        api, crypto: oldManager, salt, keyIdHex: oldHex,
      };
      const { index } = await api.getIndex();
      await this.checkVerifier(oldSetup, index);

      // 1b. On a vault that predates verifiers (0.1.x) the verifier check
      // cannot distinguish right from wrong passwords — prove the old key
      // against one live file before mutating anything.
      const probeEntry = Object.entries(index.files).find(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p)),
      );
      if (probeEntry && probeEntry[1].keyId !== '' && probeEntry[1].keyId !== oldHex) {
        throw new Error(
          'The current password does not match this vault (files carry a different key id). ' +
            'Rotation aborted before any change.',
        );
      }
      if (probeEntry && !probeEntry[1].keyId) {
        const blob = await api.download(probeEntry[0]);
        try {
          await oldManager.decrypt(blob, canonicalPath(probeEntry[0]));
        } catch {
          throw new Error(
            'The current password does not match this vault (probe file failed to decrypt). ' +
              'Rotation aborted before any change.',
          );
        }
      }

      // 2. Seed the new verifier (old and new coexist until completion).
      const newSetup: SyncSetup = {
        api, crypto: newManager, salt, keyIdHex: newHex,
      };
      await this.seedVerifier(newSetup);

      // 3. Re-encrypt every live file (verifier entries excluded).
      const remoteFiles = Object.entries(index.files).filter(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p)),
      );
      let done = 0;
      for (const [rawKey, entry] of remoteFiles) {
        const path = canonicalPath(rawKey);
        if (entry.keyId === newHex) {
          done++; // previous interrupted rotation already converted this file
          continue;
        }
        const blob = await api.download(rawKey);
        const actualHash = await sha256Hex(new Uint8Array(blob));
        if (actualHash !== entry.hash) {
          throw new Error(
            `Integrity check failed for ${path} during rotation — the server index and stored ` +
              'bytes disagree. Rotation aborted; nothing was overwritten.',
          );
        }
        const manifest = entry.manifest && entry.manifest.length === 64 ? entry.manifest : null;
        let plaintext: ArrayBuffer;
        if (manifest) {
          plaintext = (await oldManager.decryptChunked(blob, path, hexToBytes(manifest))).plaintext;
        } else {
          plaintext = (await oldManager.decrypt(blob, path)).plaintext;
        }
        const record = this.recordFor(path);
        const version = Math.max(record?.remoteVersion ?? 0, entry.ver ?? 0) + 1;
        const uploaded = await this.encryptAndUpload(newSetup, path, plaintext, Date.now(), version);
        const rotationEntry: SyncRecord = {
          localMtime: record?.localMtime ?? Date.now(),
          remoteHash: uploaded.entry.hash,
          remoteMtime: uploaded.entry.mtime,
          remoteVersion: version,
        };
        this.setMergeBase(path, rotationEntry, plaintext);
        this.setBaseChunkHashes(rotationEntry, uploaded.chunkHashes, uploaded.cipherHashes ?? null);
        this.putRecord(path, rotationEntry);
        this.markJournalDirty();
        done++;
        if (done % 10 === 0 || done === remoteFiles.length) {
          this.ctx.setStatus('syncing', `rotating keys — ${done}/${remoteFiles.length} files`);
          await this.flushJournal();
        }
      }

      // 4. Completion check: every live entry under the new key -> drop the
      //    old verifier. Otherwise keep it (mid-rotation state) and warn.
      const { index: fresh } = await api.getIndex();
      const stale = Object.entries(fresh.files).filter(
        ([p, f]) =>
          f && !f.deleted && !isVerifierPath(canonicalPath(p)) && f.keyId !== newHex,
      );
      if (stale.length === 0) {
        for (const oldPath of [verifierPathFor(oldHex), VERIFIER_LEGACY_PATH]) {
          try {
            await api.deleteFile(oldPath);
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
          }
        }
        this.ctx.notify(
          `E2EE password rotated: ${done} file(s) re-encrypted. ` +
            'Enter the same new password on every other device when prompted.',
          12000,
        );
      } else {
        this.ctx.notify(
          `E2EE password rotation left ${stale.length} file(s) under the old key ` +
            '(they decrypt with the old password only). Run the rotation again from this device ' +
            'to finish converting them.',
          15000,
        );
      }

      this.passwordOverride = newPassword;
      this.invalidateCrypto();
      this.lastIndexEtag = ''; // force a full cycle next run
      this.lastSyncCursor = null;
      this.cachedRemoteFiles = null;
      this.ctx.setSyncCursor?.(null, null);
      this.lastSyncCursor = null;
      this.cachedRemoteFiles = null;
      await this.flushJournal(true);
    } finally {
      this.rotating = false;
    }
  }

  // ------------------------------------------------------------- plumbing

  private ensureApi(settings: PluginSettings): SyncApi {
    const signature = `${settings.serverUrl}\u0000${settings.apiToken}`;
    if (!this.api || this.apiSignature !== signature) {
      this.api = this.ctx.createApi
        ? this.ctx.createApi(settings.serverUrl, settings.apiToken)
        : new SyncApi(settings.serverUrl, settings.apiToken);
      this.apiSignature = signature;
    }
    return this.api;
  }

  private async ensureSetup(
    api: SyncApi,
    password: string,
    index: RemoteIndex,
  ): Promise<SyncSetup> {
    // Fetch meta every changed cycle: it is one tiny request and detects a
    // server wipe (new vaultId) whose salt change invalidates the cached key.
    // Idle cycles never reach this point (304 shortcut in runFullSync).
    const meta = await api.getMeta();
    if (
      !this.crypto ||
      this.cryptoPassword !== password ||
      this.vaultId !== meta.vaultId
    ) {
      const salt = await saltFromVaultId(meta.vaultId);
      // expectedSalt: packets carrying a foreign salt are rejected before the
      // expensive PBKDF2 pass (hostile-server CPU exhaustion defense).
      this.salt = salt;
      this.crypto = new CryptoManager(password, salt);
      this.cryptoPassword = password;
      this.vaultId = meta.vaultId;
      const km = await this.crypto.keyMaterial(salt);
      this.keyIdHex = toHex(km.keyId);
    }
    const salt = this.salt;
    if (!salt || !this.crypto) throw new Error('Crypto setup failed unexpectedly.');
    const setup: SyncSetup = { api, crypto: this.crypto, salt, keyIdHex: this.keyIdHex };
    await this.ensurePasswordVerifier(setup, index);
    // The verifier flow may have replaced the crypto state (password prompt);
    // always hand out a setup built from the CURRENT engine fields.
    return {
      api,
      crypto: this.crypto,
      salt: this.salt ?? salt,
      keyIdHex: this.keyIdHex,
    };
  }

  /**
   * Fail-closed key check built on per-key verifiers (PROB-1):
   *
   *  - our verifier present + decrypts  -> current key, proceed;
   *  - our verifier absent, a legacy 0.2.0 verifier decrypts -> pre-v3 vault,
   *    upgrade by seeding our per-key verifier;
   *  - verifiers exist for keys we do not know -> the password was rotated on
   *    another device (or is wrong): recoverable prompt, then one retry with
   *    the supplied password;
   *  - a legacy verifier exists but does NOT decrypt -> genuinely wrong
   *    password against a 0.2.0 vault: fatal (nothing is seeded, nothing is
   *    modified) — the 0.2.0 anti-clobber guarantee is preserved;
   *  - populated vault with no verifiers at all (0.1.x-era data), or an empty
   *    vault -> seed our verifier.
   */
  private async ensurePasswordVerifier(setup: SyncSetup, index: RemoteIndex): Promise<void> {
    try {
      await this.checkVerifier(setup, index);
      return;
    } catch (error) {
      if (!(error instanceof CryptoError)) throw error;
      const reason = /changed on another device/.test(error.message) ? 'changed' : 'wrong';
      const prompted = await this.promptForNewPassword(reason);
      if (!prompted) throw error;
    }
    // Retried with a user-supplied password — the engine's crypto state was
    // rebuilt by the prompt flow, so re-check with the CURRENT key material.
    const salt = this.salt;
    const crypto = this.crypto;
    if (!salt || !crypto) throw new Error('Crypto setup failed unexpectedly.');
    const freshSetup: SyncSetup = {
      api: setup.api, crypto, salt, keyIdHex: this.keyIdHex,
    };
    const { index: freshIndex } = await setup.api.getIndex();
    await this.checkVerifier(freshSetup, freshIndex);
    if (this.passwordOverride) {
      await this.ctx.onPasswordRecovered?.(this.passwordOverride);
    }
  }

  /** Ask the user for the current vault password (rotation on another device). */
  private async promptForNewPassword(reason: 'changed' | 'wrong'): Promise<boolean> {
    if (!this.ctx.promptPassword) return false;
    const settings = this.ctx.getSettings();
    const api = this.ensureApi(settings);
    const password = await this.ctx.promptPassword(reason);
    if (!password) return false;
    this.passwordOverride = password;
    this.invalidateCrypto();
    const meta = await api.getMeta();
    const salt = await saltFromVaultId(meta.vaultId);
    this.salt = salt;
    this.crypto = new CryptoManager(password, salt);
    this.cryptoPassword = password;
    this.vaultId = meta.vaultId;
    const km = await this.crypto.keyMaterial(salt);
    this.keyIdHex = toHex(km.keyId);
    return true;
  }

  /** Verifier check + seeding; throws CryptoError with the classified reason. */
  private async checkVerifier(setup: SyncSetup, index: RemoteIndex): Promise<void> {
    const ourPath = verifierPathFor(setup.keyIdHex);

    /** 'yes' | 'no' | 'missing' — did the entry at `path` decrypt with our key? */
    const decrypts = async (path: string): Promise<'yes' | 'no' | 'missing'> => {
      let packet: ArrayBuffer;
      try {
        packet = await setup.api.download(path);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return 'missing';
        throw error;
      }
      try {
        const { plaintext } = await setup.crypto.decrypt(packet, path);
        const plain = new Uint8Array(plaintext);
        return plain.length === VERIFIER_PLAINTEXT.length && bytesEqual(plain, VERIFIER_PLAINTEXT)
          ? 'yes'
          : 'no';
      } catch (error) {
        if (error instanceof CryptoError) return 'no';
        throw error;
      }
    };

    // 1. Our per-key verifier present and decrypting -> done.
    if ((await decrypts(ourPath)) === 'yes') return;

    // 2. Classify the vault from the index (ignoring deleted tombstones).
    const otherVerifiers: string[] = [];
    const serverKeyIds = new Set<string>();
    let liveForeign = 0;
    for (const [p, f] of Object.entries(index.files)) {
      if (!f || f.deleted) continue;
      const canon = canonicalPath(p);
      if (isVerifierPath(canon)) {
        if (canon !== ourPath) {
          otherVerifiers.push(canon);
          if (f.keyId) serverKeyIds.add(f.keyId.slice(0, 8));
        }
        continue;
      }
      if (f.keyId && f.keyId !== setup.keyIdHex) {
        liveForeign++;
        serverKeyIds.add(f.keyId.slice(0, 8));
      }
    }

    // 3. Verifiers for unknown keys / foreign-keyed files -> the password was
    //    rotated on another device (or is wrong). Recoverable via prompt.
    if (otherVerifiers.length > 0 || liveForeign > 0) {
      const localHint = setup.keyIdHex.slice(0, 8);
      const serverHint = serverKeyIds.size > 0 ? [...serverKeyIds].slice(0, 2).join(', ') : 'unknown';
      throw new CryptoError(
        'The E2EE password was changed on another device (or this password is wrong). ' +
          `Enter the current password to continue syncing (local key ${localHint}, server ${serverHint}).`,
      );
    }

    // 4. Legacy verifier (0.1/0.2 vault): decrypting -> upgrade to per-key;
    //    present but NOT decrypting -> genuinely wrong password, fail closed.
    const legacy = await decrypts(VERIFIER_LEGACY_PATH);
    if (legacy === 'yes') {
      await this.seedVerifier(setup);
      return;
    }
    if (legacy === 'no') {
      throw new CryptoError(
        'Wrong E2EE password for this vault (verifier check failed). Correct it in the ' +
          'plugin settings before syncing — nothing was changed on the server.',
      );
    }

    // 5. No verifiers at all: a 0.1.x-era vault (never had one) or an empty
    //    vault — seed ours. A wrong password on a populated 0.1.x vault is
    //    caught later by per-file decryption failures, never by overwriting.
    await this.seedVerifier(setup);
  }

  /** Create (or refresh) the verifier entry for the setup's key. */
  private async seedVerifier(setup: SyncSetup): Promise<void> {
    const path = verifierPathFor(setup.keyIdHex);
    const packet = await setup.crypto.encrypt(
      VERIFIER_PLAINTEXT.buffer,
      setup.salt,
      path,
      1,
    );
    await setup.api.upload(path, packet, Date.now(), await sha256Hex(new Uint8Array(packet)), {
      keyId: setup.keyIdHex,
      fileVersion: 1,
    });
  }

  private beginIgnore(path: string): void {
    this.ignorePaths.add(path);
    const timer = window.setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.ignorePaths.delete(path);
    }, IGNORE_WINDOW_MS);
    this.pendingTimers.add(timer);
  }

  /** createFolder() is not reliably recursive — walk each segment down. */
  private async ensureParentFolder(filePath: string): Promise<void> {
    const slash = filePath.lastIndexOf('/');
    if (slash <= 0) return;
    const folderPath = filePath.slice(0, slash);
    const existing = this.ctx.app.vault.getAbstractFileByPath(folderPath);
    if (existing instanceof TFolder) return;
    if (existing) throw new Error(`'${folderPath}' exists and is not a folder.`);

    let current = '';
    for (const segment of folderPath.split('/')) {
      current = current ? `${current}/${segment}` : segment;
      const entry = this.ctx.app.vault.getAbstractFileByPath(current);
      if (entry instanceof TFolder) continue;
      if (entry) throw new Error(`'${current}' exists and is not a folder.`);
      try {
        await this.ctx.app.vault.createFolder(current);
      } catch {
        // Raced with a concurrent pull creating the same folder (worker pool):
        // tolerate it if the folder now exists.
        const raced = this.ctx.app.vault.getAbstractFileByPath(current);
        if (!(raced instanceof TFolder)) throw new Error(`'${current}' exists and is not a folder.`);
      }
    }
  }

  private conflictStamp(d = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      `_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
    );
  }

  /** filename.md -> filename<marker>YYYY-MM-DD_HH-mm-ss[_N].md */
  private uniqueConflictPath(original: string, marker = '_conflict_'): string {
    const slash = original.lastIndexOf('/');
    const dir = slash >= 0 ? original.slice(0, slash + 1) : '';
    const name = slash >= 0 ? original.slice(slash + 1) : original;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';

    let candidate = `${dir}${base}${marker}${this.conflictStamp()}${ext}`;
    let attempt = 2;
    while (this.ctx.app.vault.getAbstractFileByPath(candidate)) {
      candidate = `${dir}${base}${marker}${this.conflictStamp()}_${attempt++}${ext}`;
    }
    return candidate;
  }

  private markJournalDirty(): void {
    this.journalOpsSinceFlush++;
    if (this.journalOpsSinceFlush >= JOURNAL_FLUSH_EVERY) {
      this.journalOpsSinceFlush = 0;
      void this.ctx.persist().catch(() => {});
    }
  }

  private async flushJournal(force = false): Promise<void> {
    if (force || this.journalOpsSinceFlush > 0) {
      this.journalOpsSinceFlush = 0;
      await this.ctx.persist();
    }
  }

  /** List server-archived ciphertext snapshots for a vault path. */
  async listRemoteVersions(path: string): Promise<RemoteVersionInfo[]> {
    const settings = this.ctx.getSettings();
    const password = this.passwordOverride ?? settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      throw new Error('Set Server URL, API token, and E2EE password in settings first.');
    }
    const api = this.ensureApi(settings);
    return api.listVersions(canonicalPath(path));
  }

  /** Restore a specific server-archived version and pull it into the local vault. */
  async restoreRemoteVersion(path: string, versionId: string): Promise<void> {
    const settings = this.ctx.getSettings();
    const password = this.passwordOverride ?? settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      throw new Error('Set Server URL, API token, and E2EE password in settings first.');
    }
    if (this.isBusy) {
      throw new Error('Another sync operation is already in progress.');
    }
    this.running = true;
    try {
      const cPath = canonicalPath(path);
      const api = this.ensureApi(settings);
      const restored = await api.restoreVersion(cPath, versionId);
      const { index } = await api.getIndex();
      const setup = await this.ensureSetup(api, password, index);
      const packet = await api.download(cPath);
      let plaintext: ArrayBuffer;
      let packetVersion: number;
      if (restored.manifest && restored.manifest.length === 64) {
        const res = await setup.crypto.decryptChunked(packet, cPath, hexToBytes(restored.manifest));
        plaintext = res.plaintext;
        packetVersion = res.version;
      } else {
        const res = await setup.crypto.decrypt(packet, cPath);
        plaintext = res.plaintext;
        packetVersion = res.version ?? 0;
      }

      const existing = this.ctx.app.vault.getAbstractFileByPath(cPath);
      this.beginIgnore(cPath);
      try {
        if (existing instanceof TFile) {
          await this.ctx.app.vault.modifyBinary(existing, plaintext);
        } else {
          await this.ensureParentFolder(cPath);
          await this.ctx.app.vault.createBinary(cPath, plaintext);
        }
      } catch (error) {
        this.ignorePaths.delete(cPath);
        throw error;
      }
      const written = this.ctx.app.vault.getAbstractFileByPath(cPath);
      const entry: SyncRecord = {
        localMtime: written instanceof TFile ? written.stat.mtime : Date.now(),
        remoteHash: restored.hash,
        remoteMtime: restored.mtime,
        remoteVersion: packetVersion,
      };
      this.setMergeBase(cPath, entry, plaintext);
      this.putRecord(cPath, entry);
      this.markJournalDirty();
      await this.flushJournal(true);
      this.ctx.setStatus('synced', `restored ${cPath}`);
    } finally {
      this.running = false;
    }
  }
}
