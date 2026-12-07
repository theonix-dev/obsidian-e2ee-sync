/**
 * Engine-level integration specs against a fake server + fake vault.
 *
 * Unlike planSync/crypto specs these exercise the REAL SyncEngine executor —
 * journal updates, verifier seeding, keep-both conflicts, merge wiring —
 * with genuine packet-v3 crypto (the WebCrypto of the host Node) and two
 * "devices" sharing one in-memory server. The only substituted parts are the
 * network transport (FakeServer implements the SyncApi surface) and the
 * Obsidian vault (FakeVault, backed by the same TFile/TFolder stub the
 * engine bundle sees — the executor instanceof-checks both).
 */

import { finish, loadModule, ok, equal, deepEqual } from './harness.mjs';

const PASSWORD = 'engine-spec-password-0123456789';
const VAULT_ID = 'engine-spec-vault-id-0123456789abcdef';
const T0 = 1_700_000_000_000;

class FakeVault {
  constructor(configDir = '.obsidian') {
    this.configDir = configDir;
    this.now = T0;
    this.files = new Map(); // path -> TFile
    this.folders = new Set();
    this.binaries = new Map(); // path -> ArrayBuffer
  }

  tick() {
    this.now += 1000;
    return this.now;
  }

  getAbstractFileByPath(p) {
    if (this.files.has(p)) return this.files.get(p);
    if (this.folders.has(p)) return new TFolder(p);
    return null;
  }

  getFiles() {
    return [...this.files.values()];
  }

  async readBinary(file) {
    const data = this.binaries.get(file.path);
    if (data === undefined) throw new Error(`FakeVault: missing binary ${file.path}`);
    return data.slice(0);
  }

  async createBinary(path, data) {
    const file = new TFile(path, this.tick());
    file.stat.size = data.byteLength;
    this.files.set(path, file);
    this.binaries.set(path, data);
    return file;
  }

  async modifyBinary(file, data) {
    this.binaries.set(file.path, data);
    file.stat.mtime = this.tick();
    file.stat.size = data.byteLength;
    return file;
  }

  async rename(file, newPath) {
    this.files.delete(file.path);
    this.binaries.set(newPath, this.binaries.get(file.path));
    this.binaries.delete(file.path);
    const copy = new TFile(newPath, file.stat.mtime);
    copy.stat.size = file.stat.size;
    this.files.set(newPath, copy);
    return copy;
  }

  async trash(file) {
    this.files.delete(file.path);
    this.binaries.delete(file.path);
  }

  async createFolder(p) {
    this.folders.add(p);
  }
}

/** In-memory SyncApi stand-in shared by all devices (one server state). */
class FakeServer {
  constructor(cryptoMod) {
    this.crypto = cryptoMod; // for hashing only
    this.vaultId = VAULT_ID;
    this.files = new Map(); // path -> { entry, bytes }
    this.staging = new Map(); // uploadId -> { path, parts: Map, manifest, chunkCount }
    this.uploadSeq = 0;
    this.cursor = 0;
    this.getIndexCalls = 0;
    this.getChangesCalls = 0;
  }

  async sha256Hex(bytes) {
    return this.crypto.sha256Hex(bytes);
  }

  async getMeta() {
    return { vaultId: this.vaultId };
  }

  async getIndex() {
    this.getIndexCalls++;
    const files = {};
    for (const [p, f] of this.files) files[p] = { ...f.entry };
    return { index: { files, cursor: this.cursor }, etag: `etag-${this.files.size}-${this.cursor}`, notModified: false };
  }

  async getChanges(since) {
    this.getChangesCalls++;
    const changes = {};
    for (const [p, f] of this.files) {
      if ((f.entry.seq ?? 0) > since) changes[p] = { ...f.entry };
    }
    return { cursor: this.cursor, reset: false, changes };
  }

  async upload(path, ciphertext, clientMtime, cipherHash, meta = {}) {
    const bytes = new Uint8Array(ciphertext);
    const hash = await this.sha256Hex(bytes);
    if (cipherHash && cipherHash !== hash) throw new engine.ApiError('FakeServer: hash mismatch.', 400);
    this.cursor += 1;
    const entry = {
      mtime: clientMtime,
      size: bytes.length,
      hash,
      seq: this.cursor,
      deleted: false,
      keyId: meta.keyId ?? '',
      ver: meta.fileVersion ?? 0,
      manifest: '',
    };
    this.files.set(path, { entry, bytes: bytes.slice() });
    return { path, ...entry };
  }

  async download(path) {
    const f = this.files.get(path);
    if (!f || f.entry.deleted) throw new engine.ApiError('File not found.', 404);
    return f.bytes.slice().buffer;
  }

  async deleteFile(path) {
    const f = this.files.get(path);
    if (!f) throw new engine.ApiError('Unknown path.', 404);
    if (f.entry.deleted) return { path, ...f.entry };
    this.cursor += 1;
    const tombstone = {
      mtime: Date.now(), size: 0, hash: '', deleted: true, keyId: '', ver: 0, manifest: '', seq: this.cursor,
    };
    this.files.set(path, { entry: tombstone, bytes: null });
    return { path, ...tombstone };
  }

  async beginUpload(request) {
    const uploadId = `upload-${String(++this.uploadSeq).padStart(6, '0')}`;
    const parts = new Map();
    const reused = [];
    if (request.reuse && this.chunkMaps?.has(request.path)) {
      const live = this.files.get(request.path)?.bytes;
      const map = this.chunkMaps.get(request.path);
      if (live && map) {
        for (const [idxStr, expectedHash] of Object.entries(request.reuse)) {
          const idx = Number(idxStr);
          const loc = map.get(expectedHash);
          if (loc) {
            const slice = live.slice(loc.offset, loc.offset + loc.length);
            parts.set(idx, slice);
            reused.push(idx);
          }
        }
      }
    }
    this.staging.set(uploadId, {
      path: request.path,
      chunkCount: request.chunkCount,
      manifest: request.fileManifest,
      parts,
    });
    return { uploadId, reused };
  }

  async uploadChunk(uploadId, n, chunk, chunkHash) {
    this.uploadChunkCalls = (this.uploadChunkCalls ?? 0) + 1;
    const st = this.staging.get(uploadId);
    if (!st) throw new engine.ApiError('Unknown uploadId.', 404);
    const bytes = new Uint8Array(chunk);
    if ((await this.sha256Hex(bytes)) !== chunkHash) throw new engine.ApiError('Chunk hash mismatch.', 400);
    st.parts.set(n, bytes.slice());
    return { accepted: [...st.parts.keys()].sort((a, b) => a - b) };
  }

  async uploadStatus(uploadId) {
    const st = this.staging.get(uploadId);
    if (!st) throw new engine.ApiError('Unknown uploadId.', 404);
    return { accepted: [...st.parts.keys()].sort((a, b) => a - b), chunkCount: st.chunkCount };
  }

  async commitUpload(uploadId, meta) {
    const st = this.staging.get(uploadId);
    if (!st) throw new engine.ApiError('Unknown uploadId.', 404);
    if (st.parts.size !== st.chunkCount) throw new engine.ApiError('Upload incomplete.', 400);
    const ordered = [...st.parts.keys()].sort((a, b) => a - b);
    const total = ordered.reduce((n2, k) => n2 + st.parts.get(k).length, 0);
    const blob = new Uint8Array(total);
    const chunkMap = new Map();
    const orderedParts = [];
    let o = 0;
    for (const k of ordered) {
      const partBytes = st.parts.get(k);
      const h = await this.sha256Hex(partBytes);
      blob.set(partBytes, o);
      chunkMap.set(h, { offset: o, length: partBytes.length });
      orderedParts.push({ offset: o, length: partBytes.length, hash: h });
      o += partBytes.length;
    }
    if (!this.chunkMaps) this.chunkMaps = new Map();
    this.chunkMaps.set(st.path, chunkMap);
    if (!this.orderedChunkMaps) this.orderedChunkMaps = new Map();
    this.orderedChunkMaps.set(st.path, orderedParts);
    this.staging.delete(uploadId);
    this.cursor += 1;
    const entry = {
      mtime: meta.clientMtime,
      size: total,
      hash: await this.sha256Hex(blob),
      deleted: false,
      keyId: meta.keyId,
      ver: meta.fileVersion,
      manifest: st.manifest,
      seq: this.cursor,
    };
    this.files.set(st.path, { entry, bytes: blob });
    return { path: st.path, ...entry };
  }

  async getChunkMap(path) {
    return this.orderedChunkMaps?.get(path) ?? null;
  }

  async downloadRange(path, start, end) {
    this.downloadRangeCalls = (this.downloadRangeCalls ?? 0) + 1;
    const f = this.files.get(path);
    if (!f || !f.bytes) throw new engine.ApiError('Not found.', 404);
    return f.bytes.slice(start, end + 1).buffer;
  }
}

async function run() {
  // Two module instances: the engine bundle (its own crypto/api inside) and a
  // standalone crypto bundle for the spec's own hashing/sealing.
  const engineMod = await loadModule('src/syncEngine.ts');
  const cryptoMod = await loadModule('src/crypto.ts');
  // The obsidian stub is (re)written by loadModule — import the SAME classes
  // the engine bundle uses, so instanceof checks inside the executor hold.
  ({ TFile, TFolder } = await import('./.build/obsidian-stub.mjs'));
  // engineMod.ApiError is the SAME class the engine throws — required for the
  // FakeServer's 404s to be recognized by the executor's instanceof checks.
  engine = engineMod;
  const { SyncEngine } = engineMod;
  const { sha256Hex, CryptoManager, saltFromVaultId } = cryptoMod;

  const makeDevice = (name, vault, server, opts = {}) => {
    const journal = opts.journal ?? {};
    const configJournal = opts.configJournal ?? {};
    const cursorState = opts.cursorState ?? { cursor: null, files: null };
    const notices = [];
    const statuses = [];
    let persisted = 0;
    const settings = {
      serverUrl: 'https://sync.test',
      apiToken: 'token-token-token',
      encryptionPassword: PASSWORD,
      autoSyncMinutes: 0,
      rememberEncryptionPassword: true,
      enableMarkdownAutoMerge: opts.autoMerge === true,
      ignorePatterns: '',
      configSync: {
        enabled: opts.configSync === true,
        appearance: true, app: true, hotkeys: true, snippets: true,
        themes: true, pluginCode: true, pluginData: false, workspace: false,
        ...(opts.configOverrides ?? {}),
      },
    };
    const eng = new SyncEngine({
      app: { vault, fileManager: { trashFile: (f) => vault.trash(f, true) } },
      getSettings: () => ({ ...settings, configSync: { ...settings.configSync } }),
      getJournal: () => journal,
      setJournalEntry: (path, record) => {
        if (record) journal[path] = record;
        else delete journal[path];
      },
      getConfigJournal: () => configJournal,
      setConfigJournalEntry: (path, record) => {
        if (record) configJournal[path] = record;
        else delete configJournal[path];
      },
      getSyncCursor: () => cursorState,
      setSyncCursor: (cursor, files) => {
        cursorState.cursor = cursor;
        cursorState.files = files;
      },
      persist: async () => {
        persisted++;
      },
      setStatus: (status, message) => statuses.push({ status, message }),
      notify: (message) => notices.push(message),
      confirmMassDeletion: opts.confirmMassDeletion ?? (async () => true),
      createApi: () => server, // shared fake server = the network
      resolveConflict: opts.resolveConflict,
      setProgress: opts.setProgress,
    });
    return {
      name, engine: eng, vault, journal, configJournal, notices, statuses, settings,
      getPersisted: () => persisted,
    };
  };

  /** runFullSync + loud diagnostics when it returns null. */
  const sync = async (device, label) => {
    const summary = await device.engine.runFullSync();
    if (summary === null) {
      console.error(`  !! ${device.name} sync returned null (${label})`);
      for (const n of device.notices.slice(-4)) console.error(`     notice: ${n}`);
      for (const s of device.statuses.slice(-4)) console.error(`     status: ${s.status} ${s.message ?? ''}`);
    }
    return summary;
  };

  const utf8 = (s) => new TextEncoder().encode(s).buffer;
  const text = async (device, path) =>
    new TextDecoder().decode(await device.vault.readBinary(device.vault.getAbstractFileByPath(path)));
  /** Server-side stored bytes are ciphertext — decrypt before asserting. */
  const text0 = async (stored, path) => {
    const cm = new CryptoManager(PASSWORD, await saltFromVaultId(VAULT_ID));
    const { plaintext } = await cm.decrypt(stored.bytes.slice().buffer, path);
    return new TextDecoder().decode(plaintext);
  };

  console.log('[1] two-device push/pull round trip (real v3 crypto, verifier seeding)');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const b = makeDevice('B', new FakeVault(), server);

    await a.vault.createBinary('notes/hello.md', utf8('# Hello\n\nfrom device A\n'));
    const s1 = await sync(a, 'initial push');
    equal(s1?.pushed, 1, 'A pushes the new note');
    equal(s1?.failures.length, 0, 'A has no failures');
    equal(a.journal['notes/hello.md']?.remoteVersion, 1, 'A journals version 1');
    ok(
      [...server.files.keys()].some((p) => p.startsWith('.e2ee-verifier.')),
      'A seeded its per-key verifier on the server',
    );

    const s2 = await sync(b, 'first pull');
    equal(s2?.pulled, 1, 'B pulls the note');
    equal(await text(b, 'notes/hello.md'), '# Hello\n\nfrom device A\n', 'B sees the exact plaintext');
    equal(b.journal['notes/hello.md']?.remoteVersion, 1, 'B journals version 1');

    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('notes/hello.md'), utf8('# Hello\n\nedited on A\n'));
    await sync(a, 'A edit push');
    const s3 = await sync(b, 'B pull edit');
    equal(s3?.pulled, 1, 'B pulls the edit');
    equal(await text(b, 'notes/hello.md'), '# Hello\n\nedited on A\n', 'B sees the edit');

    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('notes/hello.md'), utf8('# Hello\n\nedited on B\n'));
    await sync(b, 'B edit push');
    const s4 = await sync(a, 'A pull edit');
    equal(s4?.pulled, 1, 'A pulls B\u2019s edit');
    equal(await text(a, 'notes/hello.md'), '# Hello\n\nedited on B\n', 'A sees B\u2019s edit');
  }

  console.log('[2] keep-both conflict when auto-merge is off (default)');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const b = makeDevice('B', new FakeVault(), server);

    await a.vault.createBinary('note.md', utf8('line1\nline2\nline3\n'));
    await sync(a, 'A initial');
    await sync(b, 'B initial pull');

    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('note.md'), utf8('line1\nA-edits line2\nline3\n'));
    await sync(a, 'A push v2');
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('note.md'), utf8('line1\nB-edits line2\nline3\n'));
    const summary = await sync(b, 'B conflict cycle');

    equal(summary?.conflicts, 1, 'plans exactly one conflict');
    equal(await text(b, 'note.md'), 'line1\nA-edits line2\nline3\n', 'remote wins the original path');
    const copies = b.vault.getFiles().map((f) => f.path).filter((p) => p.includes('_conflict_'));
    equal(copies.length, 1, 'local copy preserved as _conflict_ file');
    equal(await text(b, copies[0]), 'line1\nB-edits line2\nline3\n', 'the conflict copy holds B\u2019s edits');
    equal(server.files.get('note.md')?.entry.ver, 2, 'remote stays at v2');
  }

  console.log('[3] IMP-1: clean Markdown auto-merge resolves the conflict');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server, { autoMerge: true });
    const b = makeDevice('B', new FakeVault(), server, { autoMerge: true });

    const note = 'intro line\n\npara-A\n\npara-B\n\noutro\n';
    await a.vault.createBinary('note.md', utf8(note));
    await sync(a, 'A initial');
    await sync(b, 'B initial pull (stores merge base)');

    ok(
      typeof b.journal['note.md']?.basePlain === 'string' && b.journal['note.md'].basePlain === note,
      'toggle on: journal stores the pulled plaintext as merge base',
    );

    // A edits the intro; B edits para-B — different regions.
    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('note.md'), utf8(note.replace('intro line', 'intro line (A)')));
    await sync(a, 'A push');
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('note.md'), utf8(note.replace('para-B', 'para-B (B)')));
    const summary = await sync(b, 'B conflict cycle with merge');

    equal(summary?.merged, 1, 'conflict resolved by auto-merge');
    equal(summary?.conflicts, 0, 'no keep-both duplication');
    equal(await text(b, 'note.md'), 'intro line (A)\n\npara-A\n\npara-B (B)\n\noutro\n',
      'local file holds the merged note');
    equal(b.vault.getFiles().filter((f) => f.path.includes('_conflict_')).length, 0,
      'no conflict copy was created');
    equal(server.files.get('note.md')?.entry.ver, 3, 'merged content pushed as v3');

    // Device A converges to the merged version on its next cycle.
    await sync(a, 'A pull merged');
    equal(await text(a, 'note.md'), 'intro line (A)\n\npara-A\n\npara-B (B)\n\noutro\n',
      'A receives the merged note');
  }

  console.log('[4] IMP-1: overlapping edits fall back to keep-both even with the toggle on');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server, { autoMerge: true });
    const b = makeDevice('B', new FakeVault(), server, { autoMerge: true });

    await a.vault.createBinary('note.md', utf8('line1\nline2\nline3\n'));
    await sync(a, 'A initial');
    await sync(b, 'B initial pull');

    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('note.md'), utf8('line1\nA-edits line2\nline3\n'));
    await sync(a, 'A push');
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('note.md'), utf8('line1\nB-edits line2\nline3\n'));
    const summary = await sync(b, 'B conflict cycle');

    equal(summary?.merged, 0, 'no auto-merge for overlapping edits');
    equal(summary?.conflicts, 1, 'keep-both applied');
    equal(b.vault.getFiles().filter((f) => f.path.includes('_conflict_')).length, 1,
      'conflict copy exists');
  }

  console.log('[5] IMP-1: base hygiene — only eligible .md notes, purged when off');
  {
    const server = new FakeServer(cryptoMod);
    const on = makeDevice('A', new FakeVault(), server, { autoMerge: true });
    const off = makeDevice('B', new FakeVault(), server, { autoMerge: false });

    await on.vault.createBinary('note.md', utf8('md content\n'));
    await on.vault.createBinary('data.txt', utf8('txt content\n'));
    await sync(on, 'A push both');
    ok(typeof on.journal['note.md']?.basePlain === 'string', 'toggle on: .md gets a base');
    ok(on.journal['data.txt']?.basePlain === undefined, 'non-.md never gets a base');

    await sync(off, 'B pull');
    ok(off.journal['note.md']?.basePlain === undefined, 'toggle off: no base stored');

    // Turning the toggle off purges stored bases on the next cycle.
    on.settings.enableMarkdownAutoMerge = false;
    await sync(on, 'A idle cycle with toggle off');
    ok(on.journal['note.md']?.basePlain === undefined, 'bases purged after the toggle goes off');
  }

  console.log('[6] IMP-2: interactive resolution — keep mine');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const asked = [];
    const b = makeDevice('B', new FakeVault(), server, {
      resolveConflict: async (path) => {
        asked.push(path);
        return 'mine';
      },
    });

    await a.vault.createBinary('note.md', utf8('v1\n'));
    await sync(a, 'A initial');
    await sync(b, 'B initial pull');
    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('note.md'), utf8('server edit\n'));
    await sync(a, 'A push v2');
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('note.md'), utf8('my edit\n'));

    const summary = await sync(b, 'B keep-mine cycle');
    deepEqual(asked, ['note.md'], 'the modal was asked once for the conflicted path');
    equal(summary?.pushed, 1, 'local version pushed');
    equal(summary?.conflicts, 0, 'no keep-both duplication');
    equal(await text(b, 'note.md'), 'my edit\n', 'local file untouched');
    equal(await text0(server.files.get('note.md'), 'note.md'), 'my edit\n', 'remote now holds the local version');
    equal(server.files.get('note.md')?.entry.ver, 3, 'version advanced to 3');

    // A converges: pulls B's winning version.
    await sync(a, 'A pull');
    equal(await text(a, 'note.md'), 'my edit\n', 'A receives the kept version');
  }

  console.log('[7] IMP-2: interactive resolution — keep remote (local edits discarded)');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const b = makeDevice('B', new FakeVault(), server, { resolveConflict: async () => 'remote' });

    await a.vault.createBinary('note.md', utf8('v1\n'));
    await sync(a, 'A initial');
    await sync(b, 'B initial pull');
    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('note.md'), utf8('server edit\n'));
    await sync(a, 'A push v2');
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('note.md'), utf8('my doomed edit\n'));

    const summary = await sync(b, 'B keep-remote cycle');
    equal(summary?.pulled, 1, 'remote version pulled');
    equal(await text(b, 'note.md'), 'server edit\n', 'local file replaced by the server version');
    equal(b.vault.getFiles().filter((f) => f.path.includes('_conflict_')).length, 0, 'no copies kept');
  }

  console.log('[8] IMP-2: skip leaves everything for the next cycle');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const b = makeDevice('B', new FakeVault(), server, { resolveConflict: async () => 'skip' });

    await a.vault.createBinary('note.md', utf8('v1\n'));
    await sync(a, 'A initial');
    await sync(b, 'B initial pull');
    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('note.md'), utf8('server edit\n'));
    await sync(a, 'A push v2');
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('note.md'), utf8('my edit\n'));

    const summary = await sync(b, 'B skip cycle');
    equal(summary?.skipped, 1, 'skip counted');
    equal(await text(b, 'note.md'), 'my edit\n', 'local file untouched');
    equal(await text0(server.files.get('note.md'), 'note.md'), 'server edit\n', 'remote untouched');
    // The conflict re-plans on the next cycle (still both sides changed).
    const again = makeDevice('B2', b.vault, server, { resolveConflict: async () => 'both' });
    // Reuse B's journal so the planner sees the same stale record.
    for (const [k, v] of Object.entries(b.journal)) again.journal[k] = v;
    const summary2 = await sync(again, 'next cycle re-plans the conflict');
    equal(summary2?.conflicts, 1, 'conflict offered again and resolved as keep-both');
  }

  console.log('[9] IMP-2: auto-run batches keep-both after 5 prompts');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    let asked = 0;
    const b = makeDevice('B', new FakeVault(), server, {
      resolveConflict: async () => {
        asked++;
        return 'both';
      },
    });

    const N = 8;
    for (let i = 0; i < N; i++) {
      await a.vault.createBinary(`c${i}.md`, utf8(`v1-${i}\n`));
    }
    await sync(a, 'A initial 8 files');
    await sync(b, 'B initial pull');

    for (let i = 0; i < N; i++) {
      await a.vault.modifyBinary(a.vault.getAbstractFileByPath(`c${i}.md`), utf8(`server-${i}\n`));
      await b.vault.modifyBinary(b.vault.getAbstractFileByPath(`c${i}.md`), utf8(`local-${i}\n`));
    }
    await sync(a, 'A push all');
    const summary = await sync(b, 'B auto-run with 8 conflicts');

    equal(asked, 5, 'only the first 5 conflicts prompted (CONFLICT_PROMPT_LIMIT)');
    equal(summary?.conflicts, 8, 'all 8 resolved as keep-both');
    const copies = b.vault.getFiles().filter((f) => f.path.includes('_conflict_')).length;
    equal(copies, 8, '8 conflict copies created');
  }

  console.log('[10] IMP-2: interactive run prompts for every conflict');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    let asked = 0;
    const b = makeDevice('B', new FakeVault(), server, {
      resolveConflict: async () => {
        asked++;
        return 'skip';
      },
    });

    for (let i = 0; i < 7; i++) {
      await a.vault.createBinary(`d${i}.md`, utf8(`v1-${i}\n`));
    }
    await sync(a, 'A initial');
    await sync(b, 'B initial pull');
    for (let i = 0; i < 7; i++) {
      await a.vault.modifyBinary(a.vault.getAbstractFileByPath(`d${i}.md`), utf8(`server-${i}\n`));
      await b.vault.modifyBinary(b.vault.getAbstractFileByPath(`d${i}.md`), utf8(`local-${i}\n`));
    }
    await sync(a, 'A push all');
    const summary = await b.engine.runFullSync(true); // interactive run
    equal(asked, 7, 'interactive run prompts for every conflict');
    equal(summary?.skipped, 7, 'all skipped by the user');
  }

  console.log('[11] IMP-3: progress events per op and per chunk');
  {
    const server = new FakeServer(cryptoMod);
    const events = [];
    const a = makeDevice('A', new FakeVault(), server, {
      setProgress: (p) => events.push(p),
    });

    await a.vault.createBinary('notes/big.bin', utf8('# small start\n'));
    await sync(a, 'small push');
    equal(events.filter((e) => e.total === 1 && e.phase === 'push').length, 2,
      'small file: start + completion events for one push');
    equal(events[0].currentPath, 'notes/big.bin', 'progress carries the current path');
    equal(events[events.length - 1].done, 1, 'completion event counts the op as done');

    // Chunked upload: 17.5 MiB -> content-defined chunks -> per-chunk events.
    events.length = 0;
    const big = new Uint8Array(17.5 * 1024 * 1024);
    let x = 123456789 | 0;
    for (let i = 0; i < big.length; i++) {
      x ^= x << 13; x |= 0;
      x ^= x >>> 17;
      x ^= x << 5; x |= 0;
      big[i] = x & 0xff;
    }
    await a.vault.createBinary('media/huge.bin', big.buffer);
    await sync(a, 'chunked push');
    const chunkEvents = events.filter((e) => e.chunk);
    const n = chunkEvents[0]?.chunk.count ?? 0;
    ok(n >= 3, `large file cut into ${n} content-defined chunks`);
    deepEqual(chunkEvents.map((e) => e.chunk.index), Array.from({ length: n }, (_, i) => i + 1),
      'chunk events 1..N in order');
    ok(chunkEvents.every((e) => e.chunk.count === n && e.phase === 'push' && e.currentPath === 'media/huge.bin'),
      'chunk events carry consistent count, phase and path');
  }

  console.log('[12] IMP-4: restore from server (fresh clone, never deletes)');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    for (const p of ['a.md', 'b.md', 'dir/c.md']) {
      await a.vault.createBinary(p, utf8(`content of ${p}\n`));
    }
    await sync(a, 'A pushes 3 files');

    // Fresh device: restore pulls everything onto an empty vault.
    const fresh = makeDevice('F', new FakeVault(), server);
    const freshJournalBefore = Object.keys(fresh.journal).length;
    const r1 = await fresh.engine.restoreFromServer(async (count) => {
      equal(count, 3, 'dry-run count reports 3 live files');
      return true;
    });
    equal(r1?.pulled, 3, 'restore pulled every live file');
    equal(r1?.failures, 0, 'restore had no failures');
    equal(freshJournalBefore, 0, 'journal started empty');
    equal(await text(fresh, 'dir/c.md'), 'content of dir/c.md\n', 'restored content matches (nested path)');

    // Device with stale state: journal wiped, files overwritten, local-only
    // files and the tombstoned remote file are never deleted.
    await a.vault.createBinary('a.md', utf8('stale local a\n'));
    await a.vault.createBinary('local-only.md', utf8('keep me\n'));
    a.journal['a.md'] = { localMtime: 1, remoteHash: 'deadbeef', remoteMtime: 1, remoteVersion: 99 };
    const r2 = await a.engine.restoreFromServer();
    equal(r2?.pulled, 3, 'stale device re-downloaded all 3 files');
    equal(await text(a, 'a.md'), 'content of a.md\n', 'stale local file overwritten from the server');
    equal(await text(a, 'local-only.md'), 'keep me\n', 'local-only file never deleted');
    equal(a.journal['a.md']?.remoteVersion, 1, 'journal re-baselined on the server state');

    // Declined confirmation: nothing is wiped, nothing is pulled.
    const declined = makeDevice('D', new FakeVault(), server);
    const r3 = await declined.engine.restoreFromServer(async () => false);
    equal(r3, null, 'declined restore returns null');
    equal(Object.keys(declined.journal).length, 0, 'declined restore leaves the journal untouched');
    equal(declined.vault.getFiles().length, 0, 'declined restore pulls nothing');
  }

  console.log('[13] IMP-5: .syncignore — no ops, server untouched, journal flagged');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const b = makeDevice('B', new FakeVault(), server);

    await a.vault.createBinary('private/x.md', utf8('secret\n'));
    await a.vault.createBinary('open.md', utf8('open\n'));
    await sync(a, 'A pushes both');
    await sync(b, 'B pulls both');
    equal(await text(b, 'private/x.md'), 'secret\n', 'B has the file before ignoring it');

    // B adds a .syncignore (device-local) and syncs.
    await b.vault.createBinary('.syncignore', utf8('private/\n'));
    const summary = await sync(b, 'B cycle with .syncignore');
    equal(summary?.pushed, 0, 'nothing pushed');
    equal(summary?.pulled, 0, 'nothing pulled');
    equal([...server.files.keys()].includes('.syncignore'), false,
      'the .syncignore file itself never syncs');
    ok(server.files.get('private/x.md') && !server.files.get('private/x.md').entry.deleted,
      'the server entry for the newly-ignored path is left untouched (never delete)');
    equal(b.journal['private/x.md']?.ignored, true, 'the journal flags the ignored record');
    equal(b.journal['open.md']?.ignored, undefined, 'non-ignored records are not flagged');

    // Removing the policy re-enables the path; the flag clears.
    await b.vault.trash(b.vault.getAbstractFileByPath('.syncignore'));
    await sync(b, 'B cycle without .syncignore');
    equal(b.journal['private/x.md']?.ignored, undefined, 'the flag clears when the path syncs again');
  }

  console.log('[14] IMP-6: config namespace round trip with default allowlist');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server, { configSync: true });
    const b = makeDevice('B', new FakeVault(), server, { configSync: true });

    await a.vault.createBinary('.obsidian/appearance.json', utf8('{"theme":"obsidian"}\n'));
    await a.vault.createBinary('.obsidian/app.json', utf8('{"promptDelete":false}\n'));
    await a.vault.createBinary('.obsidian/plugins/foo/main.js', utf8('// plugin code\n'));
    await a.vault.createBinary('.obsidian/plugins/foo/data.json', utf8('{"token":"secret"}\n'));
    await a.vault.createBinary('.obsidian/workspace.json', utf8('{"tabs":[]}\n'));
    await a.vault.createBinary('.obsidian/plugins/foo/README.md', utf8('never\n'));

    const s1 = await sync(a, 'A config push');
    equal(s1?.pushed, 3, 'exactly the allowlisted config files push');
    ok([...server.files.keys()].includes('config/appearance.json'), 'appearance.json under config/');
    ok([...server.files.keys()].includes('config/plugins/foo/main.js'), 'plugin code under config/');
    ok(![...server.files.keys()].includes('config/plugins/foo/data.json'),
      'plugin data.json stays device-local by default');
    ok(![...server.files.keys()].includes('config/workspace.json'),
      'workspace.json stays device-local by default');
    ok(![...server.files.keys()].includes('config/plugins/foo/README.md'),
      'unknown plugin files never sync');
    ok(a.configJournal['config/appearance.json'] !== undefined,
      'config records live in the separate journal section');
    ok(a.journal['config/appearance.json'] === undefined,
      'the vault journal stays clean of config paths');

    const s2 = await sync(b, 'B config pull');
    equal(s2?.pulled, 3, 'B pulls the allowlisted config files');
    equal(await text(b, '.obsidian/appearance.json'), '{"theme":"obsidian"}\n',
      'config lands under B\u2019s .obsidian folder');
    ok(b.vault.getAbstractFileByPath('.obsidian/plugins/foo/data.json') === null,
      'excluded files are never created on the other device');

    // A config edit propagates both ways.
    await b.vault.modifyBinary(b.vault.getAbstractFileByPath('.obsidian/app.json'), utf8('{"promptDelete":true}\n'));
    await sync(b, 'B config push');
    await sync(a, 'A config pull');
    equal(await text(a, '.obsidian/app.json'), '{"promptDelete":true}\n', 'config edit propagated back to A');
  }

  console.log('[15] IMP-6: opt-in plugin data + real config-folder collision');
  {
    const server = new FakeServer(cryptoMod);
    const optIn = makeDevice('A', new FakeVault(), server, {
      configSync: true,
      configOverrides: { pluginData: true, workspace: true },
    });
    await optIn.vault.createBinary('.obsidian/plugins/foo/data.json', utf8('{"k":"v"}\n'));
    await optIn.vault.createBinary('.obsidian/workspace.json', utf8('{"tabs":[]}\n'));
    await sync(optIn, 'opt-in push');
    ok([...server.files.keys()].includes('config/plugins/foo/data.json'), 'plugin data.json syncs when opted in');
    ok([...server.files.keys()].includes('config/workspace.json'), 'workspace.json syncs when opted in');

    // A real vault folder named 'config' blocks the namespace.
    const collide = makeDevice('B', new FakeVault(), server, { configSync: true });
    await collide.vault.createFolder('config');
    await collide.vault.createBinary('.obsidian/app.json', utf8('{}\n'));
    const s3 = await sync(collide, 'collision cycle');
    ok(
      collide.notices.some((n) => n.includes('config" folder')),
      'collision is reported to the user',
    );
    equal(s3?.pushed, 0, 'config sync skipped on collision');
  }

  console.log('[16] IMP-6: config deletions propagate; restore re-baselines config');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server, { configSync: true });
    const b = makeDevice('B', new FakeVault(), server, { configSync: true });

    await a.vault.createBinary('.obsidian/appearance.json', utf8('{}\n'));
    await a.vault.createBinary('.obsidian/hotkeys.json', utf8('{}\n'));
    await sync(a, 'A push config');
    await sync(b, 'B pull config');

    // A deletes one config file locally (tracked) -> tombstone on the server.
    await a.vault.trash(a.vault.getAbstractFileByPath('.obsidian/hotkeys.json'));
    await sync(a, 'A delete config');
    equal(server.files.get('config/hotkeys.json')?.entry.deleted, true, 'config deletion tombstoned');

    const s1 = await sync(b, 'B learns the config deletion');
    equal(s1?.deletedLocal, 1, 'B deletes its local config copy');
    ok(b.vault.getAbstractFileByPath('.obsidian/hotkeys.json') === null, 'config file removed on B');

    // Restore re-baselines the config namespace as well.
    await b.vault.trash(b.vault.getAbstractFileByPath('.obsidian/appearance.json'));
    const r = await b.engine.restoreFromServer();
    equal(r?.pulled, 1, 'restore pulls the surviving config file back');
    equal(await text(b, '.obsidian/appearance.json'), '{}\n', 'config content restored');
  }

  console.log('[17] IMP-7: baseChunkHashes journal + delta readiness');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);

    const big = new Uint8Array(17.5 * 1024 * 1024);
    let x = 123456789 | 0;
    for (let i = 0; i < big.length; i++) {
      x ^= x << 13; x |= 0;
      x ^= x >>> 17;
      x ^= x << 5; x |= 0;
      big[i] = x & 0xff;
    }
    await a.vault.createBinary('media/huge.bin', big.buffer);
    await sync(a, 'initial chunked push');

    // Second device B pulls the initial v4 file BEFORE A edits 1 byte.
    const b = makeDevice('B', new FakeVault(), server);
    await sync(b, 'B pulls initial huge.bin');

    const base = a.journal['media/huge.bin']?.baseChunkHashes;
    ok(Array.isArray(base) && base.length >= 3 && base.every((h) => /^[0-9a-f]{64}$/.test(h)),
      `journal stores the plaintext chunk hashes (${base?.length ?? 0} chunks)`);
    const manifest = server.files.get('media/huge.bin')?.entry.manifest;
    ok(manifest && manifest.length === 64, 'server entry still carries the file manifest');
    ok(base.length <= 2048, 'chunk hashes respect the journal cap');

    // Small edit -> re-push: most chunk hashes must survive (delta readiness).
    server.uploadChunkCalls = 0;
    const modifiedBig = (() => {
      const copy = big.slice();
      copy[Math.floor(copy.length / 2)] ^= 0xff;
      return copy;
    })();
    await a.vault.modifyBinary(a.vault.getAbstractFileByPath('media/huge.bin'), modifiedBig.buffer);
    await sync(a, 're-push after a 1-byte edit');
    const next = a.journal['media/huge.bin']?.baseChunkHashes;
    ok(Array.isArray(next) && next.length > 0, 're-push refreshes the baseline');
    const oldSet = new Set(base);
    const kept = next.filter((h) => oldSet.has(h)).length;
    ok(kept >= next.length * 0.9,
      `>=90% of chunks unchanged after a 1-byte edit (${kept}/${next.length})`);
    ok(kept < next.length, 'at least one chunk actually changed');
    ok(server.uploadChunkCalls > 0 && server.uploadChunkCalls <= 5,
      `BK-6 true delta upload sent only ${server.uploadChunkCalls} parts (manifest + changed chunk) instead of ${next.length + 1}`);

    // Second device B delta-pulls only the manifest + changed chunk via Range.
    server.downloadRangeCalls = 0;
    await sync(b, 'B delta-pulls updated huge.bin');
    const bBytes = new Uint8Array(await b.vault.readBinary(b.vault.getAbstractFileByPath('media/huge.bin')));
    ok(bBytes.length === modifiedBig.length && bBytes[Math.floor(bBytes.length / 2)] === modifiedBig[Math.floor(modifiedBig.length / 2)],
      'B decrypts the server-reassembled v4 delta blob identically');
    ok(server.downloadRangeCalls > 0 && server.downloadRangeCalls <= 5,
      `delta download fetched only ${server.downloadRangeCalls} Range parts (manifest + changed chunk) instead of ${next.length + 1}`);

    // Single-shot uploads carry no baseline.
    await a.vault.createBinary('small.md', utf8('# small\n'));
    await sync(a, 'small push');
    ok(a.journal['small.md']?.baseChunkHashes === undefined, 'single-shot files have no baseline');
  }

  console.log('[18] persistent syncCursor across restarts');
  {
    const server = new FakeServer(cryptoMod);
    const sharedJournal = {};
    const sharedCursor = { cursor: null, files: null };
    const vaultA = new FakeVault();
    await vaultA.createBinary('hello.md', utf8('# hello\n'));
    const a1 = makeDevice('A1', vaultA, server, { journal: sharedJournal, cursorState: sharedCursor });
    await sync(a1, 'cold start push');
    equal(server.getIndexCalls, 1, 'initial cold start fetches /api/index once');
    ok(typeof sharedCursor.cursor === 'number' && sharedCursor.files !== null, 'cursor state persisted');

    // Simulate Obsidian restart: fresh SyncEngine instance with persisted journal + cursorState.
    server.getIndexCalls = 0;
    server.getChangesCalls = 0;
    const a2 = makeDevice('A2', vaultA, server, { journal: sharedJournal, cursorState: sharedCursor });
    await sync(a2, 'warm restart sync');
    equal(server.getIndexCalls, 0, 'warm restart skips full /api/index');
    equal(server.getChangesCalls, 1, 'warm restart uses /api/changes(savedCursor)');
  }

  console.log('[19] move/rename safety, order, atomicity, case-only rename, and mass-move context');
  {
    const server = new FakeServer(cryptoMod);
    const a = makeDevice('A', new FakeVault(), server);
    const b = makeDevice('B', new FakeVault(), server);

    await a.vault.createBinary('inbox/note.md', utf8('# Move me\n'));
    await sync(a, 'initial push');
    await sync(b, 'B initial pull');

    // (a) Verify upload runs BEFORE delete-remote, and summary reports moved: 1.
    const opsLog = [];
    const origUpload = server.upload.bind(server);
    const origDelete = server.deleteFile.bind(server);
    server.upload = async (p, ...rest) => {
      opsLog.push(`upload:${p}`);
      return origUpload(p, ...rest);
    };
    server.deleteFile = async (p) => {
      opsLog.push(`delete:${p}`);
      return origDelete(p);
    };

    const f1 = a.vault.getAbstractFileByPath('inbox/note.md');
    await a.vault.rename(f1, 'archive/note.md');
    a.engine.onLocalRenamed('inbox/note.md', 'archive/note.md');
    const moveSummary = await sync(a, 'A moves note');
    deepEqual(opsLog, ['upload:archive/note.md', 'delete:inbox/note.md'],
      'upload of destination happens before delete-remote of source');
    equal(moveSummary.moved, 1, 'paired rename counts as moved: 1');
    equal(moveSummary.pushed, 0, 'paired rename does not inflate pushed');
    equal(moveSummary.deletedRemote, 0, 'paired rename does not count as deletion');

    await sync(b, 'B syncs move');
    equal(b.vault.getAbstractFileByPath('inbox/note.md'), null, 'B trashed old path');
    equal(new TextDecoder().decode(await b.vault.readBinary(b.vault.getAbstractFileByPath('archive/note.md'))),
      '# Move me\n', 'B pulled moved note');

    // (b) Atomicity guard: if destination upload fails, old path MUST stay live on server.
    const f2 = a.vault.getAbstractFileByPath('archive/note.md');
    await a.vault.rename(f2, 'done/note.md');
    a.engine.onLocalRenamed('archive/note.md', 'done/note.md');
    let failNextUpload = true;
    server.upload = async (p, ...rest) => {
      if (failNextUpload && p === 'done/note.md') {
        failNextUpload = false;
        throw new engine.ApiError('Simulated network drop', 503, true);
      }
      return origUpload(p, ...rest);
    };
    const failedMove = await sync(a, 'A move with failed upload');
    equal(failedMove.failures.length, 1, 'failed upload is recorded');
    equal(server.files.get('archive/note.md')?.entry.deleted, false,
      'old path remains live on server when new path upload fails');
    ok(!server.files.has('done/note.md'), 'new path not yet on server');

    // Retry succeeds and completes the move.
    const retriedMove = await sync(a, 'A retries move');
    equal(retriedMove.failures.length, 0, 'retry succeeds');
    equal(retriedMove.moved, 1, 'retry completes paired move');
    equal(server.files.get('archive/note.md')?.entry.deleted, true, 'old path tombstoned after retry');
    equal(server.files.get('done/note.md')?.entry.deleted, false, 'new path live after retry');

    // (c) Chained renames (A -> B -> C) and round-trip (C -> D -> C).
    const f3 = a.vault.getAbstractFileByPath('done/note.md');
    await a.vault.rename(f3, 'temp/note.md');
    a.engine.onLocalRenamed('done/note.md', 'temp/note.md');
    const f4 = a.vault.getAbstractFileByPath('temp/note.md');
    await a.vault.rename(f4, 'final/note.md');
    a.engine.onLocalRenamed('temp/note.md', 'final/note.md');
    const chained = await sync(a, 'A chained rename');
    equal(chained.moved, 1, 'chained rename A->B->C counts as 1 move');
    equal(server.files.get('done/note.md')?.entry.deleted, true, 'original path tombstoned');
    equal(server.files.get('final/note.md')?.entry.deleted, false, 'final path live');

    // Round-trip C -> D -> C cancels out.
    const f5 = a.vault.getAbstractFileByPath('final/note.md');
    await a.vault.rename(f5, 'bounce/note.md');
    a.engine.onLocalRenamed('final/note.md', 'bounce/note.md');
    const f6 = a.vault.getAbstractFileByPath('bounce/note.md');
    await a.vault.rename(f6, 'final/note.md');
    a.engine.onLocalRenamed('bounce/note.md', 'final/note.md');
    const roundTrip = await sync(a, 'A round-trip rename');
    equal(roundTrip.moved, 0, 'round-trip rename cancels out');
    equal(roundTrip.deletedRemote, 0, 'round-trip rename does not delete');

    // (d) Case-only rename across devices: Note.md -> note.md without false case collision.
    await a.vault.createBinary('CaseTest.md', utf8('# Case\n'));
    await sync(a, 'push CaseTest.md');
    await sync(b, 'B pulls CaseTest.md');
    const fc = a.vault.getAbstractFileByPath('CaseTest.md');
    await a.vault.rename(fc, 'casetest.md');
    a.engine.onLocalRenamed('CaseTest.md', 'casetest.md');
    await sync(a, 'A case-renames CaseTest.md -> casetest.md');
    const bCaseSync = await sync(b, 'B syncs case-only rename');
    equal(bCaseSync.conflicts, 0, 'case-only rename does not trigger false _remote-case_ collision');
    equal(b.vault.getAbstractFileByPath('CaseTest.md'), null, 'old casing trashed on B');
    equal(new TextDecoder().decode(await b.vault.readBinary(b.vault.getAbstractFileByPath('casetest.md'))),
      '# Case\n', 'new casing pulled on B');

    // (e) Mass move passes pullCount to confirmMassDeletion on B.
    for (let i = 0; i < 6; i++) {
      await a.vault.createBinary(`bulk/f${i}.md`, utf8(`# ${i}\n`));
    }
    await sync(a, 'A pushes bulk');
    await sync(b, 'B pulls bulk');
    for (let i = 0; i < 6; i++) {
      const bf = a.vault.getAbstractFileByPath(`bulk/f${i}.md`);
      await a.vault.rename(bf, `moved-bulk/f${i}.md`);
      a.engine.onLocalRenamed(`bulk/f${i}.md`, `moved-bulk/f${i}.md`);
    }
    const bulkMove = await sync(a, 'A bulk moves');
    equal(bulkMove.moved, 6, 'bulk move reports 6 moved');

    let observedDeleted = 0;
    let observedPulls = 0;
    const bConfirmVault = b.vault;
    const bConfirm = makeDevice('B-confirm', bConfirmVault, server, {
      journal: b.journal,
      confirmMassDeletion: async (deletedCount, _localCount, pullCount) => {
        observedDeleted = deletedCount;
        observedPulls = pullCount ?? 0;
        return true;
      },
    });
    await sync(bConfirm, 'B confirms mass move');
    equal(observedDeleted, 6, 'confirmMassDeletion sees 6 deletions');
    equal(observedPulls, 6, 'confirmMassDeletion sees 6 matching pulls');
  }

  finish('engine.spec');
}

let engine = null;
let TFile = null;
let TFolder = null;

run().catch((err) => {
  console.error('spec crashed:', err);
  process.exit(1);
});
