#!/usr/bin/env node
/**
 * Obsidian E2EE Sync — storage server.
 *
 * Zero npm dependencies: Node.js built-ins only (Node >= 18).
 *
 * The server operates as an untrusted ciphertext store: it persists opaque
 * encrypted blobs and maintains a per-path index, and receives neither
 * encryption keys nor plaintext. It exposes:
 *
 *   GET    /api/meta                  -> { vaultId }            (stable KDF salt source)
 *   GET    /api/index                 -> full index incl. tombstones (ETag / 304)
 *   POST   /api/upload                -> binary body + X-File-Path / X-Client-Mtime /
 *                                        X-Cipher-Hash [/ X-Key-Id / X-File-Version]
 *                                        headers; atomic tmp+rename write
 *   POST   /api/upload/begin          -> JSON {path,totalBytes,chunkCount,fileManifest}
 *                                        opens a resumable staging upload
 *   PUT    /api/upload/chunk?uploadId=&n= -> one ciphertext chunk (X-Chunk-Hash
 *                                        verified), stored as a staging part
 *   GET    /api/upload/status?uploadId=   -> accepted chunk numbers (resume)
 *   POST   /api/upload/commit?uploadId=   -> assemble parts under the path lock,
 *                                        hash the blob, index it, drop staging
 *   GET    /api/download?path=<enc>   -> streams the encrypted blob
 *   DELETE /api/delete?path=<enc>     -> removes the blob, keeps a tombstone in the index
 *   GET    /api/health                -> unauthenticated liveness probe
 *
 * All /api/* routes except /health require `Authorization: Bearer <token>` and
 * are compared in constant time against every configured token. X-Key-Id /
 * X-File-Version are opaque client metadata echoed into the index (packet v3:
 * they let clients detect key rotations and rollbacks; the server cannot
 * forge them usefully because they are authenticated inside each packet's
 * AES-GCM AAD on the client). Path mutations (upload/delete) are serialized
 * per path so the on-disk blob and the index can never disagree, and every
 * stored path is canonicalized to Unicode NFC (clients on iOS/macOS produce
 * NFD filenames; without a single canonical form the same logical file would
 * fork into two independent entries).
 *
 * Configuration (environment variables):
 *   AUTH_TOKEN           required, >= 16 chars   bearer token clients must present
 *   AUTH_TOKENS          optional, comma-separated additional tokens (PROB-5:
 *                        issue one per device; drop a lost device's token
 *                        without re-provisioning the fleet)
 *   PORT                 default 8080
 *   HOST                 default 127.0.0.1 (put nginx/TLS in front for remote access)
 *   DATA_DIR             default ./data
 *   MAX_BODY_BYTES       default 256 MiB — per-request (per-chunk) cap
 *   MAX_FILE_BYTES       default 2 GiB — cap for assembled chunked uploads
 *   TOMBSTONE_TTL_DAYS   default 0 (keep tombstones forever; see README before enabling GC)
 *   STAGING_TTL_HOURS    default 24 — sweep abandoned staging uploads older than this
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

// ---------------------------------------------------------------- config ----

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 256 * 1024 * 1024);
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES || 2 * 1024 * 1024 * 1024);
const TOMBSTONE_TTL_DAYS = Number(process.env.TOMBSTONE_TTL_DAYS || 0);
const STAGING_TTL_HOURS = Number(process.env.STAGING_TTL_HOURS || 24);
const MAX_FILE_VERSIONS = Math.max(0, Math.floor(Number(process.env.MAX_FILE_VERSIONS ?? 5)));
/** Farthest future a client-supplied mtime may claim (guards the clients'
 * first-sync "newest mtime wins" heuristic against skewed device clocks). */
const MAX_MTIME_SKEW_MS = 24 * 3600 * 1000;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

const AUTH_TOKEN_LIST = [
  ...AUTH_TOKEN.split(',').map((t) => t.trim()).filter(Boolean),
  ...(process.env.AUTH_TOKENS || '').split(',').map((t) => t.trim()).filter(Boolean),
];

// Optional multi-vault token mapping: VAULT_TOKENS="work:tok1,personal:tok2"
const VAULT_TOKEN_ENTRIES = (process.env.VAULT_TOKENS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((pair) => {
    const colon = pair.indexOf(':');
    if (colon <= 0) return null;
    const vaultName = pair.slice(0, colon).trim();
    const token = pair.slice(colon + 1).trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(vaultName) || !token) return null;
    return { vaultName, token };
  })
  .filter(Boolean);

const ALL_TOKENS = [
  ...AUTH_TOKEN_LIST.map((token) => ({ vaultName: 'default', token })),
  ...VAULT_TOKEN_ENTRIES,
];

if (ALL_TOKENS.length === 0 || ALL_TOKENS.some((e) => e.token.length < 16)) {
  console.error(
    '[fatal] No AUTH_TOKEN/VAULT_TOKENS (or a token is shorter than 16 characters).\n' +
      '        Generate one with:  openssl rand -hex 32\n' +
      '        Then start with:    AUTH_TOKEN=<token> node server.js',
  );
  process.exit(1);
}

// ------------------------------------------------------------ vault stores ---

function createVaultStore(name, rootDir) {
  const store = {
    name,
    rootDir,
    filesDir: path.join(rootDir, 'files'),
    stagingDir: path.join(rootDir, 'staging'),
    versionsDir: path.join(rootDir, 'versions'),
    chunkMapsDir: path.join(rootDir, 'chunkmaps'),
    metaPath: path.join(rootDir, 'meta.json'),
    indexPath: path.join(rootDir, 'index.json'),
    meta: { vaultId: '', cursorFloor: 0 },
    index: new Map(),
    staging: new Map(),
    cursor: 0,
    cursorFloor: 0,
    persistIndex: null,
  };
  store.persistIndex = () => persistJson(store.indexPath, Object.fromEntries(store.index));
  return store;
}

const VAULTS = new Map();
if (AUTH_TOKEN_LIST.length > 0) {
  VAULTS.set('default', createVaultStore('default', DATA_DIR));
}
for (const { vaultName } of VAULT_TOKEN_ENTRIES) {
  if (!VAULTS.has(vaultName)) {
    VAULTS.set(vaultName, createVaultStore(vaultName, path.join(DATA_DIR, 'vaults', vaultName)));
  }
}

// ------------------------------------------------------------------ auth ----

const TOKEN_ROUTES = ALL_TOKENS.map(({ vaultName, token }) => ({
  vaultName,
  digest: crypto.createHash('sha256').update(token, 'utf8').digest(),
}));

function authorizeRequest(req) {
  const header = req.headers['authorization'] || '';
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return null;
  // Hash both sides first: timingSafeEqual requires equal lengths and hashing
  // avoids leaking the token length.
  const digest = crypto.createHash('sha256').update(match[1], 'utf8').digest();
  let matchedVault = null;
  for (const { vaultName, digest: known } of TOKEN_ROUTES) {
    if (digest.length === known.length && crypto.timingSafeEqual(digest, known)) {
      matchedVault = VAULTS.get(vaultName) || null;
    }
  }
  return matchedVault;
}

/** Throttle repeated auth failures per source address (memory-bounded). */
const authFailures = new Map(); // ip -> { count, resetAt }
function isAuthThrottled(ip) {
  const now = Date.now();
  let entry = authFailures.get(ip);
  if (!entry || now > entry.resetAt) {
    if (authFailures.size > 10_000) authFailures.clear();
    entry = { count: 0, resetAt: now + 60_000 };
    authFailures.set(ip, entry);
  }
  return ++entry.count > 20;
}

// ---------------------------------------------------------------- helpers ---

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Normalize a client-supplied vault path to a safe, canonical relative path.
 * Returns null for anything suspicious (absolute paths, traversal, control
 * characters, Windows-reserved characters, over-long segments). The result is
 * Unicode-NFC normalized so that NFD (iOS/macOS) and NFC (Windows/Linux)
 * spellings of the same filename share one storage entry.
 */
function sanitizePath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
  if (raw.startsWith('/')) return null; // absolute — reject, never re-anchor
  if (raw.includes('\\') || raw.includes('\0')) return null;
  const segments = raw.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return null;
    if (segment.length > 255) return null;
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) return null;
  }
  return segments.join('/').normalize('NFC');
}

/** Decode a URL-encoded path coming from a header or query parameter. */
function decodePathValue(value) {
  if (value === undefined || value === null) return undefined;
  try {
    return decodeURIComponent(String(value));
  } catch {
    throw new HttpError(400, 'Path header/query is not validly URL-encoded.');
  }
}

// ------------------------------------------------------------------ state ---

/** @type {{ vaultId: string } | null} */
let meta = null;
/**
 * @type {Map<string, {mtime:number,size:number,hash:string,deleted:boolean,
 *                     keyId:string,ver:number,manifest:string}>}
 */
const index = new Map();

function stagingDir(vault, uploadId) {
  // uploadId is always server-generated hex — reject anything else outright.
  if (!/^[0-9a-f]{32}$/.test(uploadId)) throw new HttpError(400, 'Malformed uploadId.');
  return path.join(vault.stagingDir, uploadId);
}

async function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await fsp.rename(tmp, filePath); // atomic on POSIX
}

// Serialized persistence so concurrent requests cannot interleave partial files.
let persistChain = Promise.resolve();
function persistJson(filePath, data) {
  persistChain = persistChain
    .then(() => writeJsonAtomic(filePath, data))
    .catch((err) => console.error(`[warn] failed to persist ${path.basename(filePath)}: ${err.message}`));
  return persistChain;
}

function versionDirForPath(vault, clientPath) {
  const pathHash = crypto.createHash('sha256').update(clientPath, 'utf8').digest('hex');
  return path.join(vault.versionsDir, pathHash);
}

async function archiveCurrentVersion(vault, clientPath, targetFile) {
  if (!(MAX_FILE_VERSIONS > 0)) return;
  const prev = vault.index.get(clientPath);
  if (!prev || prev.deleted) return;
  try {
    const stat = await fsp.lstat(targetFile);
    if (!stat.isFile()) return;
  } catch {
    return;
  }
  const vDir = versionDirForPath(vault, clientPath);
  await fsp.mkdir(vDir, { recursive: true, mode: 0o700 });
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const blobDest = path.join(vDir, `${id}.blob`);
  const metaDest = path.join(vDir, `${id}.json`);
  await fsp.copyFile(targetFile, blobDest);
  await writeJsonAtomic(metaDest, {
    id,
    path: clientPath,
    mtime: prev.mtime,
    size: prev.size,
    hash: prev.hash,
    keyId: prev.keyId || '',
    ver: prev.ver || 0,
    manifest: prev.manifest || '',
    archivedAt: Date.now(),
  });
  // Prune oldest snapshots beyond MAX_FILE_VERSIONS.
  const all = await listFileVersions(vault, clientPath);
  for (const old of all.slice(MAX_FILE_VERSIONS)) {
    await fsp.unlink(path.join(vDir, `${old.id}.blob`)).catch(() => {});
    await fsp.unlink(path.join(vDir, `${old.id}.json`)).catch(() => {});
  }
}

async function listFileVersions(vault, clientPath) {
  const vDir = versionDirForPath(vault, clientPath);
  let names;
  try {
    names = await fsp.readdir(vDir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const m = JSON.parse(await fsp.readFile(path.join(vDir, name), 'utf8'));
      if (m && typeof m.id === 'string') items.push(m);
    } catch {
      /* skip corrupt snapshot metadata */
    }
  }
  items.sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
  return items;
}

/**
 * Per-path mutation lock: the sequence [rename/unlink on disk] + [index.set]
 * must be atomic with respect to other requests for the same path, otherwise
 * two racing uploads can leave the disk holding one client's bytes while the
 * index describes the other's hash.
 */
const pathLocks = new Map();
function withPathLock(key, fn) {
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  const guarded = next.catch(() => {});
  pathLocks.set(key, guarded);
  guarded.then(() => {
    if (pathLocks.get(key) === guarded) pathLocks.delete(key);
  });
  return next;
}

/** Remove upload/persist temp files left behind by crashed requests, and
 *  staging uploads abandoned for longer than STAGING_TTL_HOURS. */
async function cleanupTmpFiles(vault) {
  let names;
  try {
    names = await fsp.readdir(vault.rootDir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((n) => n.endsWith('.tmp'))
      .map((n) => fsp.unlink(path.join(vault.rootDir, n)).catch(() => {})),
  );

  // Staging sweep (PROB-3): abandoned chunked uploads must not squat on disk.
  let stagingIds;
  try {
    stagingIds = await fsp.readdir(vault.stagingDir);
  } catch {
    stagingIds = [];
  }
  const cutoff = Date.now() - STAGING_TTL_HOURS * 3600_000;
  for (const id of stagingIds) {
    const dir = path.join(vault.stagingDir, id);
    try {
      const metaPath = path.join(dir, 'meta.json');
      const stat = await fsp.stat(metaPath).catch(() => null);
      const stale = stat ? stat.mtimeMs < cutoff : true;
      if (stale) {
        await fsp.rm(dir, { recursive: true, force: true });
        vault.staging.delete(id);
      }
    } catch {
      /* best effort */
    }
  }
}

async function loadState(vault) {
  await fsp.mkdir(vault.filesDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(vault.stagingDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(vault.chunkMapsDir, { recursive: true, mode: 0o700 });

  try {
    vault.meta = JSON.parse(await fsp.readFile(vault.metaPath, 'utf8'));
  } catch {
    vault.meta = { vaultId: crypto.randomBytes(16).toString('hex') };
    await writeJsonAtomic(vault.metaPath, vault.meta);
  }
  if (!vault.meta || typeof vault.meta.vaultId !== 'string' || vault.meta.vaultId.length < 8) {
    throw new Error(`${vault.metaPath} exists but has no valid vaultId — refusing to overwrite it.`);
  }
  vault.cursorFloor = Number.isInteger(vault.meta.cursorFloor) && vault.meta.cursorFloor >= 0 ? vault.meta.cursorFloor : 0;
  vault.cursor = vault.cursorFloor;

  try {
    const raw = JSON.parse(await fsp.readFile(vault.indexPath, 'utf8'));
    for (const [filePath, entry] of Object.entries(raw || {})) {
      if (typeof filePath === 'string' && entry && typeof entry === 'object') {
        const seq = Number.isInteger(entry.seq) && entry.seq >= 0 ? entry.seq : 0;
        if (seq > vault.cursor) vault.cursor = seq;
        vault.index.set(filePath.normalize('NFC'), {
          mtime: Number(entry.mtime) || 0,
          size: Number(entry.size) || 0,
          hash: String(entry.hash || ''),
          deleted: Boolean(entry.deleted),
          keyId: typeof entry.keyId === 'string' && /^[0-9a-f]{16}$/.test(entry.keyId) ? entry.keyId : '',
          ver:
            Number.isFinite(Number(entry.ver)) && Number(entry.ver) >= 0 && Number(entry.ver) <= MAX_SAFE_INTEGER
              ? Math.floor(Number(entry.ver))
              : 0,
          manifest: typeof entry.manifest === 'string' && /^[0-9a-f]{64}$/.test(entry.manifest) ? entry.manifest : '',
          seq,
        });
      }
    }
  } catch {
    // No index yet — start empty. Existing files on disk are not resurrected;
    // clients will re-upload whatever they still have.
  }

  // Re-attach staging uploads that survived a restart.
  try {
    for (const id of await fsp.readdir(vault.stagingDir)) {
      try {
        const m = JSON.parse(await fsp.readFile(path.join(vault.stagingDir, id, 'meta.json'), 'utf8'));
        if (m && typeof m.path === 'string') {
          vault.staging.set(id, {
            path: m.path,
            totalBytes: Number(m.totalBytes) || 0,
            chunkCount: Number(m.chunkCount) || 0,
            fileManifest: String(m.fileManifest || ''),
            createdAt: Number(m.createdAt) || Date.now(),
          });
        }
      } catch {
        await fsp.rm(path.join(vault.stagingDir, id), { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    /* no staging dir */
  }
}

// ------------------------------------------------------------ body stream ---

/**
 * Stream the request body into a temp file while hashing it. Enforces the size
 * cap so a rogue client cannot fill the disk with a single request.
 */
function streamBodyToFile(req, tmpPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(tmpPath, { mode: 0o600 });
    const hasher = crypto.createHash('sha256');
    let size = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.destroy();
      ws.destroy();
      fsp.unlink(tmpPath).catch(() => {});
      reject(err);
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(new HttpError(413, `Body exceeds the ${maxBytes}-byte limit.`));
        return;
      }
      hasher.update(chunk);
      if (!ws.write(chunk)) req.pause();
    });
    ws.on('drain', () => req.resume());
    req.on('end', () => {
      ws.end(() => {
        if (settled) return;
        settled = true;
        resolve({ size, hash: hasher.digest('hex') });
      });
    });
    req.on('error', fail);
    ws.on('error', fail);
  });
}

// ---------------------------------------------------------------- routes ----

/** Parse the optional packet-v3 echo headers: X-Key-Id (16 hex) and
 *  X-File-Version (non-negative integer). Both default to ''/0. */
function parseKeyHeaders(req) {
  const keyId = String(req.headers['x-key-id'] ?? '').toLowerCase();
  if (keyId !== '' && !/^[0-9a-f]{16}$/.test(keyId)) {
    throw new HttpError(400, 'X-Key-Id must be 16 lowercase hex characters.');
  }
  const rawVer = req.headers['x-file-version'];
  let ver = 0;
  if (rawVer !== undefined && rawVer !== '') {
    const n = Number(rawVer);
    if (!/^\d+$/.test(String(rawVer)) || !Number.isFinite(n) || n < 0 || n > MAX_SAFE_INTEGER) {
      throw new HttpError(400, 'X-File-Version must be a non-negative integer.');
    }
    ver = Math.floor(n);
  }
  return { keyId, ver };
}

function clampClientMtime(raw) {
  const clientMtime = Math.floor(Number(raw));
  return Number.isFinite(clientMtime) && clientMtime > 0
    ? Math.min(clientMtime, Date.now() + MAX_MTIME_SKEW_MS)
    : Date.now();
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'JSON body too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Malformed JSON body.');
  }
}

async function handleUpload(req, res, url, vault) {
  const rawPath =
    req.headers['x-file-path'] !== undefined
      ? decodePathValue(req.headers['x-file-path'])
      : url.searchParams.get('path');

  if (rawPath === undefined) throw new HttpError(400, 'Missing path (X-File-Path header or ?path=).');
  const clientPath = sanitizePath(rawPath);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');

  const rawMtime = req.headers['x-client-mtime'] ?? url.searchParams.get('mtime') ?? Date.now();
  const expectedHash = String(req.headers['x-cipher-hash'] ?? url.searchParams.get('hash') ?? '').toLowerCase();
  const { keyId, ver } = parseKeyHeaders(req);

  const target = path.join(vault.filesDir, ...clientPath.split('/'));
  const tmp = path.join(vault.rootDir, `upload-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);

  const { size, hash } = await streamBodyToFile(req, tmp, MAX_BODY_BYTES);
  if (expectedHash && expectedHash !== hash) {
    await fsp.unlink(tmp).catch(() => {});
    throw new HttpError(400, 'Cipher hash mismatch — upload corrupted in transit?');
  }

  const entry = {
    mtime: clampClientMtime(rawMtime),
    size,
    hash,
    deleted: false, // uploading clears any tombstone
    keyId,
    ver,
    manifest: '',
  };
  await withPathLock(`${vault.name}:${clientPath}`, async () => {
    await archiveCurrentVersion(vault, clientPath, target);
    await deleteChunkMap(vault, clientPath);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.rename(tmp, target); // atomic publish
    vault.cursor += 1;
    entry.seq = vault.cursor;
    vault.index.set(clientPath, entry);
    vault.persistIndex();
  });
  sendJson(res, 200, { path: clientPath, ...entry });
}

// ------------------------------------------------- chunked transport (v3/v4) --

function chunkMapPath(vault, clientPath) {
  const key = crypto.createHash('sha256').update(clientPath, 'utf8').digest('hex');
  return path.join(vault.chunkMapsDir, `${key}.json`);
}

async function readChunkMap(vault, clientPath) {
  try {
    const data = JSON.parse(await fsp.readFile(chunkMapPath(vault, clientPath), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function writeChunkMap(vault, clientPath, parts) {
  await writeJsonAtomic(chunkMapPath(vault, clientPath), parts);
}

async function deleteChunkMap(vault, clientPath) {
  await fsp.unlink(chunkMapPath(vault, clientPath)).catch(() => {});
}

async function handleUploadBegin(req, res, vault) {
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Body must be a JSON object.');
  const clientPath = sanitizePath(body.path);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');
  const totalBytes = Number(body.totalBytes);
  const chunkCount = Number(body.chunkCount);
  const fileManifest = String(body.fileManifest ?? '');
  if (!Number.isFinite(totalBytes) || totalBytes < 1 || totalBytes > MAX_FILE_BYTES) {
    throw new HttpError(400, `totalBytes must be 1..${MAX_FILE_BYTES}.`);
  }
  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 100_000) {
    throw new HttpError(400, 'chunkCount must be an integer in 1..100000.');
  }
  if (!/^[0-9a-f]{64}$/.test(fileManifest)) {
    throw new HttpError(400, 'fileManifest must be 64 hex characters.');
  }

  const uploadId = crypto.randomBytes(16).toString('hex');
  const dir = stagingDir(vault, uploadId);
  await fsp.mkdir(dir, { mode: 0o700, recursive: true });
  const record = {
    path: clientPath,
    totalBytes: Math.floor(totalBytes),
    chunkCount,
    fileManifest,
    createdAt: Date.now(),
  };
  await writeJsonAtomic(path.join(dir, 'meta.json'), record);
  vault.staging.set(uploadId, record);

  // BK-6: server-side chunk reuse from the current live blob when requested.
  const reused = [];
  const reuseReq = body.reuse && typeof body.reuse === 'object' && !Array.isArray(body.reuse) ? body.reuse : null;
  if (reuseReq && Object.keys(reuseReq).length > 0) {
    await withPathLock(`${vault.name}:${clientPath}`, async () => {
      const map = await readChunkMap(vault, clientPath);
      if (map.length === 0) return;
      const byHash = new Map();
      for (const item of map) {
        if (item && typeof item.hash === 'string' && Number.isFinite(item.offset) && Number.isFinite(item.length)) {
          byHash.set(item.hash, item);
        }
      }
      const liveTarget = path.join(vault.filesDir, ...clientPath.split('/'));
      let fh;
      try {
        fh = await fsp.open(liveTarget, 'r');
      } catch {
        return;
      }
      try {
        for (const [idxStr, expectedHash] of Object.entries(reuseReq)) {
          const idx = Number(idxStr);
          if (!Number.isInteger(idx) || idx < 0 || idx >= chunkCount) continue;
          if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash)) continue;
          const loc = byHash.get(expectedHash);
          if (!loc || loc.length <= 0 || loc.length > MAX_BODY_BYTES) continue;
          const buf = Buffer.allocUnsafe(loc.length);
          const { bytesRead } = await fh.read(buf, 0, loc.length, loc.offset);
          if (bytesRead !== loc.length) continue;
          const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
          if (actualHash !== expectedHash) continue;
          const tmpPart = path.join(dir, `${idx}.${crypto.randomBytes(4).toString('hex')}.tmp`);
          await fsp.writeFile(tmpPart, buf, { mode: 0o600 });
          await fsp.rename(tmpPart, path.join(dir, `${idx}.part`));
          reused.push(idx);
        }
      } finally {
        await fh.close();
      }
    });
    reused.sort((a, b) => a - b);
  }

  sendJson(res, 200, { uploadId, reused });
}

async function handleUploadChunk(req, res, url, vault) {
  const uploadId = url.searchParams.get('uploadId') ?? '';
  const dir = stagingDir(vault, uploadId);
  const record = vault.staging.get(uploadId);
  if (!record) throw new HttpError(404, 'Unknown or expired uploadId.');
  const n = Number(url.searchParams.get('n'));
  if (!Number.isInteger(n) || n < 0 || n >= record.chunkCount) {
    throw new HttpError(400, `n must be an integer in 0..${record.chunkCount - 1}.`);
  }
  const expectedHash = String(req.headers['x-chunk-hash'] ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new HttpError(400, 'X-Chunk-Hash must be 64 hex characters.');
  }

  const tmp = path.join(dir, `${n}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const { hash } = await streamBodyToFile(req, tmp, MAX_BODY_BYTES);
  if (hash !== expectedHash) {
    await fsp.unlink(tmp).catch(() => {});
    throw new HttpError(400, 'Chunk hash mismatch — upload corrupted in transit?');
  }
  await fsp.rename(tmp, path.join(dir, `${n}.part`)); // idempotent re-PUT

  sendJson(res, 200, { accepted: acceptedChunksSync(dir, record.chunkCount) });
}

/** Synchronous listing of part files present on disk (source of truth). */
function acceptedChunksSync(dir, chunkCount) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const accepted = [];
  for (const name of names) {
    const m = /^(\d+)\.part$/.exec(name);
    if (m) {
      const n = Number(m[1]);
      if (n >= 0 && n < chunkCount) accepted.push(n);
    }
  }
  return accepted.sort((a, b) => a - b);
}

async function handleUploadStatus(req, res, url, vault) {
  const uploadId = url.searchParams.get('uploadId') ?? '';
  const dir = stagingDir(vault, uploadId);
  const record = vault.staging.get(uploadId);
  if (!record) throw new HttpError(404, 'Unknown or expired uploadId.');
  sendJson(res, 200, { accepted: acceptedChunksSync(dir, record.chunkCount), chunkCount: record.chunkCount });
}

async function handleUploadCommit(req, res, url, vault) {
  const uploadId = url.searchParams.get('uploadId') ?? '';
  const dir = stagingDir(vault, uploadId);
  const record = vault.staging.get(uploadId);
  if (!record) throw new HttpError(404, 'Unknown or expired uploadId.');

  const accepted = acceptedChunksSync(dir, record.chunkCount);
  if (accepted.length !== record.chunkCount) {
    const missing = [];
    for (let i = 0; i < record.chunkCount; i++) {
      if (!accepted.includes(i)) missing.push(i);
    }
    throw new HttpError(400, `Upload incomplete — missing chunk(s): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}.`);
  }

  const rawMtime = req.headers['x-client-mtime'] ?? Date.now();
  const { keyId, ver } = parseKeyHeaders(req);
  const target = path.join(vault.filesDir, ...record.path.split('/'));
  const tmp = path.join(vault.rootDir, `commit-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);

  let totalSize = 0;
  let blobHash = '';
  const partMap = [];
  await withPathLock(`${vault.name}:${record.path}`, async () => {
    // Concatenate parts into one blob under the path lock, hashing on the way.
    const hasher = crypto.createHash('sha256');
    const out = fs.createWriteStream(tmp, { mode: 0o600 });
    let offset = 0;
    try {
      for (let i = 0; i < record.chunkCount; i++) {
        const partHasher = crypto.createHash('sha256');
        let partLen = 0;
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(path.join(dir, `${i}.part`));
          rs.on('data', (c) => {
            hasher.update(c);
            partHasher.update(c);
            partLen += c.length;
          });
          rs.on('error', reject);
          rs.on('end', resolve);
          rs.pipe(out, { end: false });
        });
        partMap.push({ offset, length: partLen, hash: partHasher.digest('hex') });
        offset += partLen;
      }
      await new Promise((resolve, reject) => {
        out.on('error', reject);
        out.end(resolve);
      });
    } catch (err) {
      out.destroy();
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
    totalSize = (await fsp.stat(tmp)).size;
    blobHash = hasher.digest('hex');
    if (totalSize > record.totalBytes || totalSize > MAX_FILE_BYTES) {
      await fsp.unlink(tmp).catch(() => {});
      throw new HttpError(400, 'Assembled blob exceeds the declared or configured size cap.');
    }
    await archiveCurrentVersion(vault, record.path, target);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.rename(tmp, target); // atomic publish
    await writeChunkMap(vault, record.path, partMap);
    vault.cursor += 1;
    vault.index.set(record.path, {
      mtime: clampClientMtime(rawMtime),
      size: totalSize,
      hash: blobHash,
      deleted: false,
      keyId,
      ver,
      manifest: record.fileManifest,
      seq: vault.cursor,
    });
    vault.persistIndex();
  });

  await fsp.rm(dir, { recursive: true, force: true });
  vault.staging.delete(uploadId);
  const entry = vault.index.get(record.path);
  sendJson(res, 200, { path: record.path, ...entry });
}

async function handleDownload(req, res, url, vault) {
  const rawPath = url.searchParams.get('path');
  if (rawPath === null) throw new HttpError(400, 'Missing ?path= parameter.');
  const clientPath = sanitizePath(rawPath);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');

  const entry = vault.index.get(clientPath);
  if (!entry || entry.deleted) throw new HttpError(404, 'File not found.');

  const target = path.join(vault.filesDir, ...clientPath.split('/'));
  let stat;
  try {
    // lstat, not stat: a symlink planted inside the files dir must never be
    // followed out of the storage jail.
    stat = await fsp.lstat(target);
  } catch {
    throw new HttpError(404, 'File not found.');
  }
  if (!stat.isFile()) throw new HttpError(404, 'File not found.');

  const rangeHeader = String(req.headers.range ?? '').trim();
  if (rangeHeader) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    const start = Number(m[1]);
    const end = m[2] === '' ? stat.size - 1 : Number(m[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || end >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'X-File-Mtime': String(entry.mtime),
      'Cache-Control': 'no-store',
    });
    const stream = fs.createReadStream(target, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'X-File-Mtime': String(entry.mtime),
    'Cache-Control': 'no-store',
  });
  const stream = fs.createReadStream(target);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

/**
 * Return the chunk offset/length/hash map for a chunk-assembled live file
 * so clients can download only changed chunks via Range requests.
 */
async function handleChunkMap(req, res, url, vault) {
  const rawPath = url.searchParams.get('path');
  if (rawPath === null) throw new HttpError(400, 'Missing ?path= parameter.');
  const clientPath = sanitizePath(rawPath);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');

  const entry = vault.index.get(clientPath);
  if (!entry || entry.deleted) throw new HttpError(404, 'File not found.');

  const parts = await readChunkMap(vault, clientPath);
  if (parts.length === 0) throw new HttpError(404, 'No chunk map available for this path.');
  sendJson(res, 200, { path: clientPath, parts });
}

async function handleDelete(req, res, url, vault) {
  const rawPath = url.searchParams.get('path');
  if (rawPath === null) throw new HttpError(400, 'Missing ?path= parameter.');
  const clientPath = sanitizePath(rawPath);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');

  const entry = vault.index.get(clientPath);
  if (!entry) throw new HttpError(404, 'Unknown path.');

  if (!entry.deleted) {
    const target = path.join(vault.filesDir, ...clientPath.split('/'));
    // Tombstone: keep the path in the index so every other device learns about
    // the deletion; mtime becomes the deletion time. Version counters and key
    // ids reset — a re-upload after a deletion starts a fresh history.
    const tombstone = { mtime: Date.now(), size: 0, hash: '', deleted: true, keyId: '', ver: 0, manifest: '' };
    await withPathLock(`${vault.name}:${clientPath}`, async () => {
      await archiveCurrentVersion(vault, clientPath, target);
      await deleteChunkMap(vault, clientPath);
      try {
        await fsp.unlink(target);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      vault.cursor += 1;
      tombstone.seq = vault.cursor;
      vault.index.set(clientPath, tombstone);
      vault.persistIndex();
    });
    sendJson(res, 200, { path: clientPath, ...tombstone });
    return;
  }

  // Already tombstoned — idempotent.
  sendJson(res, 200, { path: clientPath, ...entry });
}

async function handleVersions(req, res, url, vault) {
  const rawPath = url.searchParams.get('path');
  if (rawPath === null) throw new HttpError(400, 'Missing ?path= parameter.');
  const clientPath = sanitizePath(rawPath);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');
  const versions = await listFileVersions(vault, clientPath);
  sendJson(res, 200, { path: clientPath, versions });
}

async function handleRestoreVersion(req, res, url, vault) {
  const rawPath = url.searchParams.get('path');
  const id = url.searchParams.get('id') ?? '';
  if (rawPath === null) throw new HttpError(400, 'Missing ?path= parameter.');
  const clientPath = sanitizePath(rawPath);
  if (!clientPath) throw new HttpError(400, 'Invalid file path.');
  if (!/^\d+-[0-9a-f]{8}$/.test(id)) throw new HttpError(400, 'Malformed version id.');

  const vDir = versionDirForPath(vault, clientPath);
  const blobSrc = path.join(vDir, `${id}.blob`);
  const metaSrc = path.join(vDir, `${id}.json`);
  let snap;
  try {
    snap = JSON.parse(await fsp.readFile(metaSrc, 'utf8'));
    await fsp.lstat(blobSrc);
  } catch {
    throw new HttpError(404, 'Version snapshot not found.');
  }

  const target = path.join(vault.filesDir, ...clientPath.split('/'));
  const tmp = path.join(vault.rootDir, `restore-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let restoredEntry;
  await withPathLock(`${vault.name}:${clientPath}`, async () => {
    await archiveCurrentVersion(vault, clientPath, target);
    await deleteChunkMap(vault, clientPath);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.copyFile(blobSrc, tmp);
    await fsp.rename(tmp, target);
    vault.cursor += 1;
    restoredEntry = {
      mtime: Date.now(),
      size: Number(snap.size) || 0,
      hash: String(snap.hash || ''),
      deleted: false,
      keyId: String(snap.keyId || ''),
      ver: Number(snap.ver) || 0,
      manifest: String(snap.manifest || ''),
      seq: vault.cursor,
    };
    vault.index.set(clientPath, restoredEntry);
    vault.persistIndex();
  });
  sendJson(res, 200, { path: clientPath, ...restoredEntry });
}

/**
 * GET /api/index with entity-tag conditioning (PROB-6): the ETag is the
 * SHA-256 of the response body, so an unchanged index costs the client one
 * 304 instead of a full re-download and replan on every idle cycle.
 */
function handleIndex(req, res, vault) {
  const body = JSON.stringify({ files: Object.fromEntries(vault.index), cursor: vault.cursor });
  const etag = `"${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}"`;
  const inm = String(req.headers['if-none-match'] ?? '');
  if (inm === etag || inm === '*' || inm.replace(/^W\//, '') === etag) {
    res.writeHead(304, { ETag: etag, 'X-Sync-Cursor': String(vault.cursor), 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ETag: etag,
    'X-Sync-Cursor': String(vault.cursor),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * BK-2: GET /api/changes?since=<cursor> — cursor-based incremental sync.
 * Returns only entries mutated after `since` (including tombstones). If `since`
 * predates `cursorFloor` (e.g. tombstones were GC'd) or exceeds `cursor`,
 * responds with `reset: true` and the full `files` map.
 */
function handleChanges(req, res, url, vault) {
  const rawSince = url.searchParams.get('since');
  if (rawSince === null || rawSince === '') {
    throw new HttpError(400, 'Missing since query parameter.');
  }
  const since = Number(rawSince);
  if (!Number.isInteger(since) || since < 0 || since > MAX_SAFE_INTEGER) {
    throw new HttpError(400, 'Invalid since cursor.');
  }
  if (since < vault.cursorFloor || since > vault.cursor) {
    return sendJson(res, 200, {
      cursor: vault.cursor,
      reset: true,
      files: Object.fromEntries(vault.index),
    });
  }
  const changes = {};
  for (const [filePath, entry] of vault.index) {
    if ((entry.seq || 0) > since) {
      changes[filePath] = entry;
    }
  }
  return sendJson(res, 200, {
    cursor: vault.cursor,
    reset: false,
    changes,
  });
}

function gcTombstones(vault) {
  if (!(TOMBSTONE_TTL_DAYS > 0)) return;
  const cutoff = Date.now() - TOMBSTONE_TTL_DAYS * 86400_000;
  let removed = 0;
  let maxPrunedSeq = vault.cursorFloor;
  for (const [filePath, entry] of vault.index) {
    if (entry.deleted && entry.mtime < cutoff) {
      if ((entry.seq || 0) > maxPrunedSeq) maxPrunedSeq = entry.seq || 0;
      vault.index.delete(filePath);
      removed++;
    }
  }
  if (removed > 0) {
    if (maxPrunedSeq > vault.cursorFloor) {
      vault.cursorFloor = maxPrunedSeq;
      vault.meta.cursorFloor = maxPrunedSeq;
      writeJsonAtomic(vault.metaPath, vault.meta).catch(() => {});
    }
    vault.persistIndex();
    console.log(`[gc:${vault.name}] removed ${removed} expired tombstone(s)`);
  }
}

// ------------------------------------------------------------------ server --

const server = http.createServer((req, res) => {
  (async () => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const route = `${req.method} ${url.pathname}`;

    // Liveness probe (no auth) — useful for load balancers and monitoring.
    if (route === 'GET /api/health') {
      return sendJson(res, 200, { ok: true });
    }

    const vault = authorizeRequest(req);
    if (!vault) {
      if (isAuthThrottled(req.socket.remoteAddress || 'unknown')) {
        return sendJson(res, 429, { error: 'Too many failed attempts — slow down.' });
      }
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    switch (route) {
      case 'GET /api/meta':
        return sendJson(res, 200, { vaultId: vault.meta.vaultId });
      case 'GET /api/index':
        return handleIndex(req, res, vault);
      case 'GET /api/changes':
        return handleChanges(req, res, url, vault);
      case 'POST /api/upload':
        return await handleUpload(req, res, url, vault);
      case 'POST /api/upload/begin':
        return await handleUploadBegin(req, res, vault);
      case 'PUT /api/upload/chunk':
        return await handleUploadChunk(req, res, url, vault);
      case 'GET /api/upload/status':
        return await handleUploadStatus(req, res, url, vault);
      case 'POST /api/upload/commit':
        return await handleUploadCommit(req, res, url, vault);
      case 'GET /api/download':
        return await handleDownload(req, res, url, vault);
      case 'GET /api/chunk-map':
        return await handleChunkMap(req, res, url, vault);
      case 'DELETE /api/delete':
        return await handleDelete(req, res, url, vault);
      case 'GET /api/versions':
        return await handleVersions(req, res, url, vault);
      case 'POST /api/restore-version':
        return await handleRestoreVersion(req, res, url, vault);
      default:
        return sendJson(res, 404, { error: 'Not found' });
    }
  })().catch((err) => {
    const status = err instanceof HttpError ? err.statusCode : 500;
    if (status >= 500) console.error(`[error] ${req.method} ${req.url}:`, err.stack || err.message);
    if (!res.headersSent) sendJson(res, status, { error: err.message || 'Internal error' });
    else res.destroy();
  });
});

server.headersTimeout = 70_000;
server.keepAliveTimeout = 65_000;
// Bound the total lifetime of a request: 30 min is ample for a 256 MiB body on
// a slow uplink (~150 KB/s) while preventing indefinite socket squatting.
server.requestTimeout = 30 * 60_000;

// ------------------------------------------------------------------ main ----

async function main() {
  for (const vault of VAULTS.values()) {
    await cleanupTmpFiles(vault);
    await loadState(vault);
  }
  if (TOMBSTONE_TTL_DAYS > 0) {
    const runGc = () => {
      for (const vault of VAULTS.values()) gcTombstones(vault);
    };
    runGc();
    setInterval(runGc, 24 * 3600 * 1000).unref();
  }
  server.listen(PORT, HOST, () => {
    console.log(`[obsidian-e2ee-sync] listening on http://${HOST}:${PORT}`);
    for (const vault of VAULTS.values()) {
      console.log(`[obsidian-e2ee-sync] vault "${vault.name}": ${vault.rootDir} (${vault.index.size} entries, vaultId ${vault.meta.vaultId.slice(0, 8)}…)`);
    }
    console.log('[obsidian-e2ee-sync] terminate TLS with nginx + HTTPS before exposing this to the internet');
  });
}

main().catch((err) => {
  console.error('[fatal] failed to start:', err);
  process.exit(1);
});
