/**
 * UX & error-handling spec:
 *  - SyncApi.formatHttpError produces actionable human-readable messages
 *  - SyncEngine.isBusy & concurrency guards on verifyIntegrity/repairPaths
 *  - SyncEngine emits 'syncing' before getIndex() resolves
 */

import { finish, loadModule, equal, ok } from './harness.mjs';

async function run() {
  const apiMod = await loadModule('src/api.ts');
  const engineMod = await loadModule('src/syncEngine.ts');

  const api = new apiMod.SyncApi('https://sync.example.com', 'tok');
  const format = api.formatHttpError.bind(api);

  ok(format(401, 'GET', '').includes('verify your API token'), '401 suggests verifying API token');
  ok(format(403, 'POST', '').includes('verify your API token'), '403 suggests verifying API token');
  ok(format(404, 'GET', '').includes('check your server URL'), '404 suggests checking server URL');
  ok(format(413, 'POST', '').includes('too large'), '413 explains payload too large');
  ok(format(429, 'GET', '').includes('wait a moment'), '429 suggests waiting');
  ok(format(502, 'GET', '').includes('Sync server error (502)'), '502 reports server error');

  const statuses = [];
  const notices = [];
  const eng = new engineMod.SyncEngine({
    app: {
      vault: {
        configDir: '.obsidian',
        getFiles: () => [],
        getAbstractFileByPath: () => null,
        adapter: { exists: async () => false, list: async () => ({ files: [], folders: [] }) },
      },
    },
    getSettings: () => ({
      serverUrl: 'https://sync.example.com',
      apiToken: 'tok',
      encryptionPassword: 'pw',
      autoSyncMinutes: 5,
      rememberEncryptionPassword: true,
      enableMarkdownAutoMerge: false,
      ignorePatterns: '',
      configSync: {
        enabled: false, appearance: true, app: true, hotkeys: true,
        snippets: true, themes: true, pluginCode: true, pluginData: false, workspace: false,
      },
      wifiOnly: false,
    }),
    getJournal: () => ({}),
    setJournalEntry: () => {},
    persist: async () => {},
    setStatus: (status, message) => statuses.push({ status, message }),
    notify: (msg) => notices.push(msg),
  });

  equal(eng.isBusy, false, 'engine starts idle');

  let releaseGetIndex;
  const fakeApi = {
    getIndex: () => new Promise((resolve) => { releaseGetIndex = resolve; }),
    getMeta: async () => ({ vaultId: 'v1' }),
  };
  eng.ensureApi = () => fakeApi;

  const syncPromise = eng.runFullSync(true);
  equal(eng.isBusy, true, 'isBusy is true immediately while runFullSync is in flight');
  equal(statuses[0]?.status, 'syncing', 'syncing status emitted before getIndex resolves');

  const concurrentIntegrity = await eng.verifyIntegrity();
  equal(concurrentIntegrity, null, 'verifyIntegrity refuses concurrent run');
  ok(notices.some((n) => n.includes('already running')), 'concurrent verifyIntegrity notifies user');

  let repairRejected = false;
  try {
    await eng.repairPaths(['a.md']);
  } catch (err) {
    repairRejected = err.message.includes('already in progress');
  }
  ok(repairRejected, 'repairPaths refuses concurrent run');

  releaseGetIndex({ index: { files: {} }, etag: 'e1', notModified: true });
  await syncPromise;
  equal(eng.isBusy, false, 'isBusy returns to false after sync finishes');
  equal(statuses[statuses.length - 1]?.status, 'synced', 'final status is synced');

  // Deleted verifier tombstones must not block setup when vault has no live foreign verifiers.
  const cryptoMod = await loadModule('src/crypto.ts');
  const salt = await cryptoMod.saltFromVaultId('v1');
  const mgr = new cryptoMod.CryptoManager('right-pw', salt);
  const km = await mgr.keyMaterial(salt);
  const rightKeyHex = cryptoMod.toHex(km.keyId);
  const ourVerifierPath = `.e2ee-verifier.${rightKeyHex}`;
  const ourVerifierPacket = await mgr.encrypt(
    new TextEncoder().encode('e2ee-verifier-v1\u0000').buffer,
    salt,
    ourVerifierPath,
    1,
  );

  let recoveredPw = null;
  let uploadedVerifier = false;
  const eng2 = new engineMod.SyncEngine({
    app: {
      vault: {
        configDir: '.obsidian',
        getFiles: () => [],
        getAbstractFileByPath: () => null,
        adapter: { exists: async () => false, list: async () => ({ files: [], folders: [] }) },
      },
    },
    getSettings: () => ({
      serverUrl: 'https://sync.example.com',
      apiToken: 'tok',
      encryptionPassword: 'wrong-initial-pw',
      autoSyncMinutes: 5,
      rememberEncryptionPassword: true,
      enableMarkdownAutoMerge: false,
      ignorePatterns: '',
      configSync: {
        enabled: false, appearance: true, app: true, hotkeys: true,
        snippets: true, themes: true, pluginCode: true, pluginData: false, workspace: false,
      },
      wifiOnly: false,
    }),
    getJournal: () => ({}),
    setJournalEntry: () => {},
    persist: async () => {},
    setStatus: () => {},
    notify: () => {},
    promptPassword: async () => 'right-pw',
    onPasswordRecovered: (pw) => { recoveredPw = pw; },
  });

  eng2.ensureApi = () => ({
    getMeta: async () => ({ vaultId: 'v1' }),
    getIndex: async () => ({
      index: {
        files: {
          '.e2ee-verifier-0000000000000000': { mtime: 1, size: 10, hash: 'h0', deleted: true, keyId: '0000000000000000' },
          [ourVerifierPath]: { mtime: 2, size: ourVerifierPacket.byteLength, hash: 'h1', deleted: false, keyId: rightKeyHex },
        },
      },
      etag: 'e2',
      notModified: false,
    }),
    download: async (p) => {
      if (p === ourVerifierPath) return ourVerifierPacket;
      throw new engineMod.ApiError('Not found', 404);
    },
    upload: async () => {
      uploadedVerifier = true;
      return { mtime: 3, size: 1, hash: 'h2', deleted: false };
    },
  });

  const s2 = await eng2.runFullSync(true);
  ok(s2 !== null, 'recovered password completes sync');
  equal(recoveredPw, 'right-pw', 'onPasswordRecovered receives the verified password');
  equal(uploadedVerifier, false, 'existing per-key verifier used without re-seeding');

  const utilMod = await loadModule('src/util.ts');
  const code = utilMod.encodeConnectionProfile({
    serverUrl: ' https://sync.example.com ',
    apiToken: ' tok-1234567890abcdef ',
  });
  ok(code.startsWith('e2ee-sync-v1:'), 'setup code carries version prefix');
  const decoded = utilMod.decodeConnectionProfile(code);
  equal(decoded.serverUrl, 'https://sync.example.com', 'decoded serverUrl is trimmed');
  equal(decoded.apiToken, 'tok-1234567890abcdef', 'decoded apiToken is trimmed');

  let invalidThrew = false;
  try {
    utilMod.decodeConnectionProfile('bad-prefix:abc');
  } catch {
    invalidThrew = true;
  }
  ok(invalidThrew, 'invalid setup code throws');

  const diff = utilMod.computeLineDiff('line1\nold\nline3', 'line1\nnew\nline3');
  ok(diff.some((d) => d.kind === 'del' && d.text === 'old'), 'diff marks removed remote line');
  ok(diff.some((d) => d.kind === 'add' && d.text === 'new'), 'diff marks added local line');

  const pendingCount = engineMod.countPendingRemoteChanges(
    {
      '.e2ee-verifier.abcd1234abcd1234': { mtime: 1, size: 10, hash: 'h0', deleted: false },
      'notes/a.md': { mtime: 2, size: 20, hash: 'same', deleted: false },
      'notes/b.md': { mtime: 3, size: 30, hash: 'changed', deleted: false },
      'notes/c.md': { mtime: 4, size: 0, hash: '', deleted: true },
      'notes/ignored.md': { mtime: 5, size: 10, hash: 'new', deleted: false },
    },
    {
      'notes/a.md': { localMtime: 2, remoteHash: 'same', remoteMtime: 2, remoteVersion: 1 },
      'notes/b.md': { localMtime: 2, remoteHash: 'old', remoteMtime: 2, remoteVersion: 1 },
      'notes/c.md': { localMtime: 2, remoteHash: 'oldc', remoteMtime: 2, remoteVersion: 1 },
      'notes/ignored.md': { localMtime: 2, remoteHash: 'oldi', remoteMtime: 2, remoteVersion: 1, ignored: true },
    },
  );
  equal(pendingCount, 2, 'countPendingRemoteChanges counts changed + deleted non-ignored files only');

  const ign1 = utilMod.appendIgnorePattern('*.tmp', 'private/sub', true);
  equal(ign1.added, true, 'appendIgnorePattern adds new folder pattern');
  equal(ign1.next, '*.tmp\nprivate/sub/', 'appendIgnorePattern appends trailing slash for folders');
  const ign2 = utilMod.appendIgnorePattern(ign1.next, 'private/sub', true);
  equal(ign2.added, false, 'appendIgnorePattern deduplicates existing pattern');

  const copies = utilMod.findConflictCopies([
    { path: 'notes/a.md' },
    { path: 'notes/a_conflict_2026-12-05_00-15-00.md' },
    { path: 'img_conflict_2026-12-05_00-15-00_2.png' },
  ]);
  equal(copies.length, 2, 'findConflictCopies finds timestamped conflict copies');
  equal(copies[0].originalPath, 'notes/a.md', 'restores original path for nested md copy');
  equal(copies[1].originalPath, 'img.png', 'restores original path for numbered png copy');

  const onboardingMod = await loadModule('src/onboarding.ts');
  equal(
    onboardingMod.shouldShowFirstRunWizard({ onboardingCompleted: false, serverUrl: '', apiToken: '' }),
    true,
    'shouldShowFirstRunWizard true on fresh install',
  );
  equal(
    onboardingMod.shouldShowFirstRunWizard({ onboardingCompleted: true, serverUrl: '', apiToken: '' }),
    false,
    'shouldShowFirstRunWizard false once dismissed',
  );
  equal(
    onboardingMod.shouldShowFirstRunWizard({ onboardingCompleted: false, serverUrl: 'https://x.com', apiToken: 'tok' }),
    false,
    'shouldShowFirstRunWizard false when already configured',
  );
  ok(onboardingMod.validateWizardStep1('', 'tok') !== null, 'step1 rejects empty URL');
  ok(onboardingMod.validateWizardStep1('ftp://bad', 'tok') !== null, 'step1 rejects non-http URL');
  ok(onboardingMod.validateWizardStep1('https://sync.example.com', '') !== null, 'step1 rejects empty token');
  equal(onboardingMod.validateWizardStep1('https://sync.example.com', 'tok'), null, 'step1 accepts valid inputs');
  ok(onboardingMod.validateWizardStep2('', '') !== null, 'step2 rejects empty password');
  ok(onboardingMod.validateWizardStep2('secret1', 'secret2') !== null, 'step2 rejects mismatched passwords');
  equal(onboardingMod.validateWizardStep2('secret1', 'secret1'), null, 'step2 accepts matching passwords');

  finish('ux.spec');
}

run().catch((err) => {
  console.error('spec crashed:', err);
  process.exit(1);
});
