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

  finish('ux.spec');
}

run().catch((err) => {
  console.error('spec crashed:', err);
  process.exit(1);
});
