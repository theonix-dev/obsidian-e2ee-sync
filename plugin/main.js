/*
 * Obsidian E2EE Sync — bundled by esbuild. DO NOT EDIT MANUALLY.
 * Source lives in src/. Rebuild with: npm run build
 */
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => E2eeSyncPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian6 = require("obsidian");

// src/api.ts
var import_obsidian = require("obsidian");
var DEFAULT_TIMEOUT_MS = 3e4;
var MAX_ERROR_BODY_CHARS = 200;
var ApiError = class extends Error {
  constructor(message, status, isNetworkError = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.isNetworkError = isNetworkError;
  }
};
var SyncApi = class {
  constructor(baseUrl, token, options = {}) {
    var _a2;
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.token = token.trim();
    this.timeoutMs = (_a2 = options.timeoutMs) != null ? _a2 : DEFAULT_TIMEOUT_MS;
    this.assertTransportSecurity(this.baseUrl);
  }
  /**
   * Transport-layer HTTPS guard (defense in depth behind the settings-tab
   * validation): the bearer token must never travel over cleartext HTTP to a
   * remote host. Loopback/LAN hosts are exempted for local testing. TLS
   * certificate problems surface as network errors from requestUrl itself.
   */
  assertTransportSecurity(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      throw new ApiError(`"${url}" is not a valid URL (include https://).`, 0);
    }
    const host = parsed.hostname;
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    if (parsed.protocol !== "https:" && !isLocal) {
      throw new ApiError(
        "HTTPS is required for remote sync servers \u2014 refusing to send the API token over cleartext.",
        0
      );
    }
  }
  // ------------------------------------------------------------- internals
  buildUrl(endpoint, query) {
    const qs = query ? "?" + Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&") : "";
    return `${this.baseUrl}${endpoint}${qs}`;
  }
  async request(method, url, init = {}) {
    var _a2, _b;
    const headers = {
      Authorization: `Bearer ${this.token}`,
      ...(_a2 = init.headers) != null ? _a2 : {}
    };
    const params = { url, method, headers, throw: false };
    if (init.body !== void 0) {
      params.body = init.body;
      headers["Content-Type"] = "application/octet-stream";
    }
    let response;
    try {
      response = await Promise.race([
        (0, import_obsidian.requestUrl)(params),
        new Promise(
          (_, reject) => window.setTimeout(
            () => {
              const seconds = Math.max(1, Math.round(this.timeoutMs / 1e3));
              reject(
                new ApiError(
                  `Request timed out after ${seconds}s \u2014 check your server URL and internet connection.`,
                  0,
                  true
                )
              );
            },
            this.timeoutMs
          )
        )
      ]);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const cause = error instanceof Error ? error.message : String(error);
      throw new ApiError(
        `Cannot reach sync server (${cause}) \u2014 check your internet connection and server URL.`,
        -1,
        true
      );
    }
    if ((response.status < 200 || response.status >= 300) && response.status !== 304) {
      let detail = "";
      try {
        detail = ((_b = response.text) != null ? _b : "").slice(0, MAX_ERROR_BODY_CHARS).trim();
      } catch (e) {
        detail = "";
      }
      throw new ApiError(this.formatHttpError(response.status, method, detail), response.status);
    }
    return response;
  }
  /** Map HTTP status codes to human-readable causes with actionable next steps. */
  formatHttpError(status, method, detail) {
    const suffix = detail ? ` (${detail})` : "";
    if (status === 401 || status === 403) {
      return `Authentication rejected (${status}) \u2014 verify your API token in settings.${suffix}`;
    }
    if (status === 404) {
      return `Server endpoint not found (404) \u2014 check your server URL in settings.${suffix}`;
    }
    if (status === 413) {
      return `Upload rejected as too large (413) \u2014 file exceeds server limit.${suffix}`;
    }
    if (status === 429) {
      return `Too many requests (429) \u2014 wait a moment and try again.${suffix}`;
    }
    if (status >= 500) {
      return `Sync server error (${status}) \u2014 check the server status or logs.${suffix}`;
    }
    return `Unexpected server response (${status} on ${method})${suffix}.`;
  }
  parseJson(response) {
    try {
      return JSON.parse(response.text);
    } catch (e) {
      throw new ApiError("Server returned a malformed JSON response.", 0);
    }
  }
  // ------------------------------------------------------------- endpoints
  /** Server metadata (stable vaultId used for the deterministic KDF salt). */
  async getMeta() {
    return this.parseJson(await this.request("GET", this.buildUrl("/api/meta")));
  }
  /**
   * Full server state, including tombstones. When `etag` from a previous
   * response is supplied and the index is unchanged, the server answers 304
   * and `notModified` is true (one cheap request ends an idle sync cycle).
   */
  async getIndex(etag) {
    var _a2;
    const headers = {};
    if (etag) headers["If-None-Match"] = etag;
    const response = await this.request("GET", this.buildUrl("/api/index"), { headers });
    if (response.status === 304) {
      return { index: { files: {} }, etag: etag != null ? etag : "", notModified: true };
    }
    const index = this.parseJson(response);
    if (!index || typeof index !== "object" || !index.files) {
      throw new ApiError('Server index response is missing the "files" map.', 0);
    }
    const newEtag = (_a2 = this.responseHeader(response, "etag")) != null ? _a2 : "";
    return { index, etag: newEtag, notModified: false };
  }
  /**
   * BK-2: incremental index delta since `since`. Returns only entries mutated
   * after `since` (including tombstones), or `reset: true` with the full
   * `files` map when the cursor predates pruned tombstones.
   */
  async getChanges(since) {
    const response = await this.request(
      "GET",
      this.buildUrl("/api/changes", { since: String(since) })
    );
    const data = this.parseJson(response);
    if (!data || typeof data !== "object" || typeof data.cursor !== "number") {
      throw new ApiError('Server changes response is missing "cursor".', 0);
    }
    return data;
  }
  /** Case-insensitive header lookup on a requestUrl response. */
  responseHeader(response, name) {
    const headers = response.headers;
    if (!headers) return null;
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v;
    }
    return null;
  }
  /**
   * Upload an encrypted packet. Metadata travels in headers (URL-encoded path)
   * so the body stays pure binary — no multipart overhead. `keyId` and
   * `fileVersion` are echoed by the server into its index (packet v3).
   */
  async upload(path, ciphertext, clientMtime, cipherHash, meta) {
    const headers = {
      "X-File-Path": encodeURIComponent(path),
      "X-Client-Mtime": String(Math.floor(clientMtime)),
      "X-Cipher-Hash": cipherHash
    };
    if (meta == null ? void 0 : meta.keyId) headers["X-Key-Id"] = meta.keyId;
    if ((meta == null ? void 0 : meta.fileVersion) !== void 0) headers["X-File-Version"] = String(meta.fileVersion);
    const response = await this.request("POST", this.buildUrl("/api/upload"), {
      body: ciphertext,
      headers
    });
    return this.parseJson(response);
  }
  // ------------------------------------------------ chunked transport (v3)
  /** Begin a resumable chunked upload; returns the staging upload id (and any server-reused chunk indices). */
  async beginUpload(request) {
    const response = await this.request("POST", this.buildUrl("/api/upload/begin"), {
      body: new TextEncoder().encode(JSON.stringify(request)).buffer,
      headers: { "Content-Type": "application/json" }
    });
    return this.parseJson(response);
  }
  /**
   * Upload one encrypted chunk. The server verifies the body against
   * `chunkHash` (SHA-256 of the ciphertext chunk) and stores it as part `n`.
   */
  async uploadChunk(uploadId, n, chunk, chunkHash) {
    const response = await this.request(
      "PUT",
      this.buildUrl("/api/upload/chunk", { uploadId, n: String(n) }),
      { body: chunk, headers: { "X-Chunk-Hash": chunkHash } }
    );
    return this.parseJson(response);
  }
  /** Which chunk numbers the server already holds — the resume primitive. */
  async uploadStatus(uploadId) {
    const response = await this.request(
      "GET",
      this.buildUrl("/api/upload/status", { uploadId })
    );
    return this.parseJson(response);
  }
  /** Assemble the staged chunks into the final file and index it. */
  async commitUpload(uploadId, meta) {
    const response = await this.request(
      "POST",
      this.buildUrl("/api/upload/commit", { uploadId }),
      {
        headers: {
          "X-Client-Mtime": String(Math.floor(meta.clientMtime)),
          "X-Key-Id": meta.keyId,
          "X-File-Version": String(meta.fileVersion)
        }
      }
    );
    return this.parseJson(response);
  }
  /** Download the encrypted packet for a path. */
  async download(path) {
    const response = await this.request("GET", this.buildUrl("/api/download", { path }));
    if (!response.arrayBuffer) {
      throw new ApiError(`Empty body received for ${path}.`, 0);
    }
    return response.arrayBuffer;
  }
  /** Fetch the server-side chunk map for delta downloads; returns null on 404. */
  async getChunkMap(path) {
    try {
      const response = await this.request("GET", this.buildUrl("/api/chunk-map", { path }));
      const data = this.parseJson(response);
      return Array.isArray(data.parts) && data.parts.length > 0 ? data.parts : null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }
  /** Download an inclusive byte range `[start, end]` of an encrypted blob. */
  async downloadRange(path, start, end) {
    const response = await this.request("GET", this.buildUrl("/api/download", { path }), {
      headers: { Range: `bytes=${start}-${end}` }
    });
    if (!response.arrayBuffer) {
      throw new ApiError(`Empty range body received for ${path}.`, 0);
    }
    return response.arrayBuffer;
  }
  /** Delete a path server-side; the server keeps a tombstone in its index. */
  async deleteFile(path) {
    const response = await this.request("DELETE", this.buildUrl("/api/delete", { path }));
    return this.parseJson(response);
  }
  /** List archived server-side ciphertext snapshots for a path. */
  async listVersions(path) {
    const response = await this.request("GET", this.buildUrl("/api/versions", { path }));
    const data = this.parseJson(response);
    return Array.isArray(data.versions) ? data.versions : [];
  }
  /** Restore a specific archived server-side snapshot as the live file. */
  async restoreVersion(path, id) {
    const response = await this.request(
      "POST",
      this.buildUrl("/api/restore-version", { path, id })
    );
    return this.parseJson(response);
  }
  /** Settings-tab helper: verifies auth + reachability, returns live file count and server key IDs. */
  async testConnection() {
    const [meta, indexResult] = await Promise.all([this.getMeta(), this.getIndex()]);
    let live = 0;
    const keyIds = /* @__PURE__ */ new Set();
    for (const [p, f] of Object.entries(indexResult.index.files)) {
      if (!f || f.deleted) continue;
      if (f.keyId) keyIds.add(f.keyId);
      if (!p.startsWith(".e2ee-")) live++;
    }
    return { fileCount: live, vaultId: meta.vaultId, serverKeyIds: [...keyIds] };
  }
};

// src/syncEngine.ts
var import_obsidian3 = require("obsidian");

// src/planner.ts
var import_obsidian2 = require("obsidian");
var VERIFIER_PREFIX = ".e2ee-verifier.";
var VERIFIER_LEGACY_PATH = ".e2ee-sync-verifier.v1";
function verifierPathFor(keyIdHex) {
  return VERIFIER_PREFIX + keyIdHex;
}
function isVerifierPath(p) {
  return p === VERIFIER_LEGACY_PATH || p.startsWith(VERIFIER_PREFIX);
}
var EXCLUDED_PREFIXES = [".trash/"];
var IGNORE_FILE = ".syncignore";
var EXCLUDED_NAMES = /* @__PURE__ */ new Set([".DS_Store", "Thumbs.db", "desktop.ini", IGNORE_FILE]);
function canonicalPath(p) {
  return (0, import_obsidian2.normalizePath)(p).normalize("NFC");
}
function isSyncablePath(p, configDir, ignores) {
  if (isVerifierPath(p)) return false;
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (EXCLUDED_NAMES.has(name)) return false;
  const prefixes = [`${configDir.replace(/\/+$/, "")}/`, ...EXCLUDED_PREFIXES];
  for (const prefix of prefixes) {
    if (p === prefix.slice(0, -1) || p.startsWith(prefix)) return false;
  }
  if (ignores == null ? void 0 : ignores.isIgnored(p)) return false;
  return true;
}
function isConfigSyncablePath(rest, allow) {
  if (!allow.enabled) return false;
  const segs = rest.split("/").filter((s) => s !== "");
  if (segs.length === 0) return false;
  const top = segs[0];
  if (segs.length === 1) {
    if (top === "workspace.json") return allow.workspace;
    if (top === "appearance.json") return allow.appearance;
    if (top === "app.json") return allow.app;
    if (top === "hotkeys.json") return allow.hotkeys;
    return false;
  }
  if (top === "snippets") return allow.snippets;
  if (top === "themes") return allow.themes;
  if (top === "plugins") {
    if (segs.length !== 3) return false;
    const file = segs[2];
    if (file === "data.json") return allow.pluginData;
    if (file === "main.js" || file === "manifest.json" || file === "styles.css") {
      return allow.pluginCode;
    }
    return false;
  }
  return false;
}
function planSync(locals, remote, journal, configDir, ignores) {
  var _a2;
  const ops = [];
  const byLower = /* @__PURE__ */ new Map();
  for (const p of locals.keys()) {
    const lower = p.toLowerCase();
    const group = (_a2 = byLower.get(lower)) != null ? _a2 : [];
    group.push(p);
    byLower.set(lower, group);
  }
  const caseRenamed = /* @__PURE__ */ new Set();
  for (const [, group] of byLower) {
    if (group.length < 2) continue;
    group.sort();
    for (const p of group.slice(1)) {
      caseRenamed.add(p);
      ops.push({ action: "case-rename", path: p, local: locals.get(p) });
    }
  }
  const paths = /* @__PURE__ */ new Set([
    ...locals.keys(),
    ...Object.keys(journal),
    ...remote.keys()
  ]);
  for (const path of paths) {
    if (!isSyncablePath(path, configDir, ignores)) continue;
    if (caseRenamed.has(path)) continue;
    const local = locals.get(path);
    const record = journal[path];
    const entry = remote.get(path);
    const rem = entry == null ? void 0 : entry.info;
    const remoteKey = entry == null ? void 0 : entry.key;
    if (rem && !rem.deleted) {
      const remoteChanged = !record || rem.hash !== record.remoteHash;
      if (local) {
        const localChanged = !record || local.stat.mtime > record.localMtime;
        if (localChanged && remoteChanged) {
          if (record) {
            ops.push({ action: "conflict", path, local, remote: rem, remoteKey });
          } else if (rem.mtime >= local.stat.mtime) {
            ops.push({ action: "pull", path, local, remote: rem, remoteKey });
          } else {
            ops.push({ action: "push", path, local });
          }
        } else if (localChanged) {
          ops.push({ action: "push", path, local });
        } else if (remoteChanged) {
          ops.push({ action: "pull", path, local, remote: rem, remoteKey });
        }
      } else if (record && !remoteChanged) {
        ops.push({ action: "delete-remote", path, remote: rem, remoteKey });
      } else {
        ops.push({ action: "pull", path, remote: rem, remoteKey });
      }
    } else {
      if (!local) {
        if (record) ops.push({ action: "forget", path });
        continue;
      }
      const localChanged = !record || local.stat.mtime > record.localMtime;
      if (localChanged) {
        ops.push({ action: "push", path, local });
      } else {
        ops.push({ action: "delete-local", path, local });
      }
    }
  }
  return ops;
}
function findCaseVariant(path, localPaths) {
  const lower = path.toLowerCase();
  for (const p of localPaths) {
    if (p !== path && p.toLowerCase() === lower) return p;
  }
  return null;
}
function rollbackReason(recordVersion, packetVersion) {
  if (recordVersion === void 0 || recordVersion <= 0) return null;
  if (packetVersion === 0) {
    return `Rollback detected: the file arrived as a pre-v3 packet after version ${recordVersion} was already synced \u2014 refusing to overwrite local state.`;
  }
  if (packetVersion < recordVersion) {
    return `Rollback detected: the file arrived as version ${packetVersion}, but this device already synced version ${recordVersion} \u2014 refusing to overwrite local state.`;
  }
  return null;
}
function countPendingRemoteChanges(remoteFiles, journal, configJournal) {
  let count = 0;
  for (const [rawPath, info] of Object.entries(remoteFiles)) {
    if (!info) continue;
    const path = canonicalPath(rawPath);
    if (isVerifierPath(path)) continue;
    const rec = path.startsWith("config/") ? configJournal == null ? void 0 : configJournal[path] : journal[path];
    if (rec == null ? void 0 : rec.ignored) continue;
    if (info.deleted) {
      if (rec) count++;
    } else if (!rec || rec.remoteHash !== info.hash) {
      count++;
    }
  }
  return count;
}

// src/crypto.ts
var PBKDF2_ITERATIONS = 21e4;
var SALT_BYTES = 16;
var IV_BYTES = 12;
var KEY_ID_BYTES = 8;
var VERSION_BYTES = 8;
var CT_LEN_BYTES = 4;
var CHUNK_INDEX_BYTES = 4;
var MANIFEST_BYTES = 32;
var PACKET_V1_BYTES = SALT_BYTES + IV_BYTES + 16;
var PACKET_V2 = 2;
var PACKET_V2_BYTES = 1 + SALT_BYTES + IV_BYTES + 16;
var PACKET_V3 = 3;
var PACKET_V4 = 4;
var V3_HEADER_BYTES = 1 + KEY_ID_BYTES + SALT_BYTES + IV_BYTES + VERSION_BYTES + CT_LEN_BYTES + CHUNK_INDEX_BYTES;
var MIN_V3_BYTES = V3_HEADER_BYTES + 16;
var CHUNK_INDEX_SINGLE = 4294967295;
var CHUNK_INDEX_MANIFEST = 4294967294;
var MAX_VERSION = Number.MAX_SAFE_INTEGER;
var CryptoError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "CryptoError";
  }
};
function subtle() {
  const c = window.crypto;
  if (!c || !c.subtle) {
    throw new CryptoError("The Web Crypto API is unavailable on this device.");
  }
  return c.subtle;
}
function copyBuffer(view) {
  return view.slice().buffer;
}
var encoder = new TextEncoder();
function aadV2(path) {
  const p = encoder.encode(path.normalize("NFC"));
  const aad = new Uint8Array(1 + p.length);
  aad[0] = PACKET_V2;
  aad.set(p, 1);
  return aad.buffer;
}
function aadV3(path, keyId, version, ctLen, chunkIndex, fileManifest) {
  const p = encoder.encode(path.normalize("NFC"));
  const manifestLen = fileManifest ? MANIFEST_BYTES : 0;
  const aad = new Uint8Array(
    1 + KEY_ID_BYTES + p.length + VERSION_BYTES + CT_LEN_BYTES + CHUNK_INDEX_BYTES + manifestLen
  );
  let o = 0;
  aad[o++] = PACKET_V3;
  aad.set(keyId, o);
  o += KEY_ID_BYTES;
  aad.set(p, o);
  o += p.length;
  const dv = new DataView(aad.buffer);
  writeU64BE(dv, o, version);
  o += VERSION_BYTES;
  dv.setUint32(o, ctLen, false);
  o += CT_LEN_BYTES;
  dv.setUint32(o, chunkIndex >>> 0, false);
  o += CHUNK_INDEX_BYTES;
  if (fileManifest) aad.set(fileManifest, o);
  return aad.buffer;
}
function aadV4Chunk(path, keyId, ctLen, plainHash) {
  const p = encoder.encode(path.normalize("NFC"));
  const aad = new Uint8Array(1 + KEY_ID_BYTES + p.length + CT_LEN_BYTES + MANIFEST_BYTES);
  let o = 0;
  aad[o++] = PACKET_V4;
  aad.set(keyId, o);
  o += KEY_ID_BYTES;
  aad.set(p, o);
  o += p.length;
  const dv = new DataView(aad.buffer);
  dv.setUint32(o, ctLen, false);
  o += CT_LEN_BYTES;
  aad.set(plainHash, o);
  return aad.buffer;
}
function aadV4Manifest(path, keyId, version, ctLen, fileManifest) {
  const p = encoder.encode(path.normalize("NFC"));
  const aad = new Uint8Array(
    1 + KEY_ID_BYTES + p.length + VERSION_BYTES + CT_LEN_BYTES + CHUNK_INDEX_BYTES + MANIFEST_BYTES
  );
  let o = 0;
  aad[o++] = PACKET_V4;
  aad.set(keyId, o);
  o += KEY_ID_BYTES;
  aad.set(p, o);
  o += p.length;
  const dv = new DataView(aad.buffer);
  writeU64BE(dv, o, version);
  o += VERSION_BYTES;
  dv.setUint32(o, ctLen, false);
  o += CT_LEN_BYTES;
  dv.setUint32(o, CHUNK_INDEX_MANIFEST, false);
  o += CHUNK_INDEX_BYTES;
  aad.set(fileManifest, o);
  return aad.buffer;
}
function writeU64BE(dv, offset, value) {
  const v = Math.floor(value);
  dv.setUint32(offset, Math.floor(v / 4294967296), false);
  dv.setUint32(offset + 4, v >>> 0, false);
}
function readU64BE(dv, offset) {
  const hi = dv.getUint32(offset, false);
  const lo = dv.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function toHex(bytes) {
  const digits = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += digits[bytes[i] >> 4] + digits[bytes[i] & 15];
  }
  return out;
}
async function sha256Hex(data) {
  const input = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await subtle().digest("SHA-256", input);
  return toHex(new Uint8Array(digest));
}
async function sha256Bytes(data) {
  const input = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await subtle().digest("SHA-256", input);
  return new Uint8Array(digest);
}
async function deriveKeyMaterial(password, salt, iterations = PBKDF2_ITERATIONS) {
  if (salt.length !== SALT_BYTES) {
    throw new CryptoError(`Salt must be exactly ${SALT_BYTES} bytes.`);
  }
  const s = subtle();
  const material = await s.importKey(
    "raw",
    copyBuffer(new TextEncoder().encode(password)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = new Uint8Array(
    await s.deriveBits(
      { name: "PBKDF2", salt: copyBuffer(salt), iterations, hash: "SHA-256" },
      material,
      256
    )
  );
  const keyId = (await sha256Bytes(bits)).slice(0, KEY_ID_BYTES);
  const key = await s.importKey(
    "raw",
    copyBuffer(bits),
    { name: "AES-GCM", length: 256 },
    false,
    // non-extractable: the raw key bytes can never leave Web Crypto again
    ["encrypt", "decrypt"]
  );
  bits.fill(0);
  return { key, keyId };
}
async function deriveKey(password, salt, iterations = PBKDF2_ITERATIONS) {
  return (await deriveKeyMaterial(password, salt, iterations)).key;
}
async function saltFromVaultId(vaultId) {
  const digest = await subtle().digest(
    "SHA-256",
    copyBuffer(new TextEncoder().encode(vaultId))
  );
  return new Uint8Array(digest).slice(0, SALT_BYTES);
}
function peekV3(packet) {
  const bytes = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
  if (bytes.length < MIN_V3_BYTES || bytes[0] !== PACKET_V3 && bytes[0] !== PACKET_V4) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const keyId = toHex(bytes.subarray(1, 1 + KEY_ID_BYTES));
  const version = readU64BE(dv, 1 + KEY_ID_BYTES + SALT_BYTES + IV_BYTES);
  const ctLen = dv.getUint32(V3_HEADER_BYTES - CT_LEN_BYTES - CHUNK_INDEX_BYTES, false);
  const chunkIndex = dv.getUint32(V3_HEADER_BYTES - CHUNK_INDEX_BYTES, false);
  if (!Number.isFinite(version) || version > MAX_VERSION) return null;
  return { keyId, version, chunkIndex, ctLenHint: ctLen };
}
function assertVersionRange(version) {
  const v = Math.floor(version);
  if (!Number.isFinite(v) || v < 1 || v > MAX_VERSION) {
    throw new CryptoError(`Invalid packet version counter: ${version}`);
  }
  return v;
}
async function sealV3(plaintext, key, keyId, salt, path, version, chunkIndex, fileManifest) {
  const ver = assertVersionRange(version);
  const pt = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
  const iv = window.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ctLen = pt.length;
  const ciphertext = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv, additionalData: aadV3(path, keyId, ver, ctLen, chunkIndex, fileManifest) },
      key,
      pt
    )
  );
  const packet = new Uint8Array(V3_HEADER_BYTES + ciphertext.length);
  const dv = new DataView(packet.buffer);
  packet[0] = PACKET_V3;
  packet.set(keyId, 1);
  packet.set(salt, 1 + KEY_ID_BYTES);
  packet.set(iv, 1 + KEY_ID_BYTES + SALT_BYTES);
  const verOff = 1 + KEY_ID_BYTES + SALT_BYTES + IV_BYTES;
  writeU64BE(dv, verOff, ver);
  dv.setUint32(verOff + VERSION_BYTES, ctLen, false);
  dv.setUint32(verOff + VERSION_BYTES + CT_LEN_BYTES, chunkIndex >>> 0, false);
  packet.set(ciphertext, V3_HEADER_BYTES);
  return packet.buffer;
}
async function encryptBuffer(plaintext, key, keyId, salt, path, version) {
  if (salt.length !== SALT_BYTES) {
    throw new CryptoError(`Salt must be exactly ${SALT_BYTES} bytes.`);
  }
  return sealV3(plaintext, key, keyId, salt, path, version, CHUNK_INDEX_SINGLE, null);
}
async function encryptChunk(plaintextChunk, key, keyId, salt, path, version, chunkIndex, fileManifest) {
  if (salt.length !== SALT_BYTES) {
    throw new CryptoError(`Salt must be exactly ${SALT_BYTES} bytes.`);
  }
  if (fileManifest.length !== MANIFEST_BYTES) {
    throw new CryptoError("fileManifest must be exactly 32 bytes.");
  }
  return sealV3(plaintextChunk, key, keyId, salt, path, version, chunkIndex, fileManifest);
}
async function sealV4(pt, key, keyId, salt, version, chunkIndex, aad) {
  const iv = window.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ctLen = pt.length;
  const ciphertext = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      pt
    )
  );
  const packet = new Uint8Array(V3_HEADER_BYTES + ciphertext.length);
  const dv = new DataView(packet.buffer);
  packet[0] = PACKET_V4;
  packet.set(keyId, 1);
  packet.set(salt, 1 + KEY_ID_BYTES);
  packet.set(iv, 1 + KEY_ID_BYTES + SALT_BYTES);
  const verOff = 1 + KEY_ID_BYTES + SALT_BYTES + IV_BYTES;
  writeU64BE(dv, verOff, version);
  dv.setUint32(verOff + VERSION_BYTES, ctLen, false);
  dv.setUint32(verOff + VERSION_BYTES + CT_LEN_BYTES, chunkIndex >>> 0, false);
  packet.set(ciphertext, V3_HEADER_BYTES);
  return packet.buffer;
}
async function encryptChunkV4(plaintextChunk, key, keyId, salt, path, plainHash) {
  if (salt.length !== SALT_BYTES) throw new CryptoError(`Salt must be exactly ${SALT_BYTES} bytes.`);
  if (plainHash.length !== MANIFEST_BYTES) throw new CryptoError("plainHash must be exactly 32 bytes.");
  const pt = new Uint8Array(plaintextChunk);
  return sealV4(pt, key, keyId, salt, 0, 0, aadV4Chunk(path, keyId, pt.length, plainHash));
}
async function encryptManifestV4(chunkPlainHashes, key, keyId, salt, path, version, fileManifest) {
  if (salt.length !== SALT_BYTES) throw new CryptoError(`Salt must be exactly ${SALT_BYTES} bytes.`);
  if (fileManifest.length !== MANIFEST_BYTES) throw new CryptoError("fileManifest must be exactly 32 bytes.");
  const ver = assertVersionRange(version);
  const payload = new Uint8Array(VERSION_BYTES + 4 + MANIFEST_BYTES + chunkPlainHashes.length * MANIFEST_BYTES);
  const dv = new DataView(payload.buffer);
  writeU64BE(dv, 0, ver);
  dv.setUint32(VERSION_BYTES, chunkPlainHashes.length, false);
  payload.set(fileManifest, VERSION_BYTES + 4);
  let off = VERSION_BYTES + 4 + MANIFEST_BYTES;
  for (const h of chunkPlainHashes) {
    if (h.length !== MANIFEST_BYTES) throw new CryptoError("Chunk hash must be 32 bytes.");
    payload.set(h, off);
    off += MANIFEST_BYTES;
  }
  return sealV4(
    payload,
    key,
    keyId,
    salt,
    ver,
    CHUNK_INDEX_MANIFEST,
    aadV4Manifest(path, keyId, ver, payload.length, fileManifest)
  );
}
async function decryptAttempt(bytes, offset, keyForSalt, aad) {
  const salt = bytes.slice(offset, offset + SALT_BYTES);
  const iv = copyBuffer(bytes.slice(offset + SALT_BYTES, offset + SALT_BYTES + IV_BYTES));
  const ciphertext = copyBuffer(bytes.slice(offset + SALT_BYTES + IV_BYTES));
  const key = await keyForSalt(salt);
  const algorithm = aad ? { name: "AES-GCM", iv, additionalData: aad } : { name: "AES-GCM", iv };
  return subtle().decrypt(algorithm, key, ciphertext);
}
function foreignOrCorrupt(path) {
  return new CryptoError(
    `Decryption failed for ${path} \u2014 wrong E2EE password, corrupted file, or ciphertext not created for this path.`
  );
}
async function decryptV3At(bytes, offset, keyForSalt, path) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const keyId = bytes.slice(offset + 1, offset + 1 + KEY_ID_BYTES);
  const verOff = offset + 1 + KEY_ID_BYTES + SALT_BYTES + IV_BYTES;
  const version = readU64BE(dv, verOff);
  const ctLen = dv.getUint32(verOff + VERSION_BYTES, false);
  const chunkIndex = dv.getUint32(verOff + VERSION_BYTES + CT_LEN_BYTES, false);
  const salt = bytes.slice(offset + 1 + KEY_ID_BYTES, offset + 1 + KEY_ID_BYTES + SALT_BYTES);
  const ivOff = offset + 1 + KEY_ID_BYTES + SALT_BYTES;
  const iv = copyBuffer(bytes.slice(ivOff, ivOff + IV_BYTES));
  const ctStart = offset + V3_HEADER_BYTES;
  const ctEnd = ctStart + ctLen + 16;
  if (ctEnd > bytes.length || version > MAX_VERSION) throw foreignOrCorrupt(path);
  if (chunkIndex !== CHUNK_INDEX_SINGLE) throw foreignOrCorrupt(path);
  const key = await keyForSalt(salt);
  let plaintext;
  try {
    plaintext = await subtle().decrypt(
      { name: "AES-GCM", iv, additionalData: aadV3(path, keyId, version, ctLen, chunkIndex, null) },
      key,
      copyBuffer(bytes.subarray(ctStart, ctEnd))
    );
  } catch (e) {
    throw foreignOrCorrupt(path);
  }
  return {
    plaintext,
    keyId: toHex(keyId),
    version,
    chunkIndex,
    length: V3_HEADER_BYTES + ctLen + 16
  };
}
async function decryptBuffer(packet, keyForSalt, path) {
  const bytes = new Uint8Array(packet);
  if (bytes.length < PACKET_V1_BYTES) {
    throw new CryptoError("Encrypted packet is truncated or corrupt.");
  }
  if (bytes[0] === PACKET_V3 && bytes.length >= MIN_V3_BYTES) {
    try {
      const res = await decryptV3At(bytes, 0, keyForSalt, path);
      if (res.length === bytes.length) {
        return { plaintext: res.plaintext, keyId: res.keyId, version: res.version, chunkIndex: res.chunkIndex };
      }
    } catch (err) {
      if (!(err instanceof CryptoError)) throw err;
      if (/does not belong to this vault/.test(err.message)) throw err;
    }
  }
  if (bytes[0] === PACKET_V2 && bytes.length >= PACKET_V2_BYTES) {
    try {
      return {
        plaintext: await decryptAttempt(bytes, 1, keyForSalt, aadV2(path)),
        keyId: null,
        version: null,
        chunkIndex: null
      };
    } catch (err) {
      if (!(err instanceof CryptoError) && !(err instanceof Error)) throw err;
    }
  }
  try {
    return {
      plaintext: await decryptAttempt(bytes, 0, keyForSalt, null),
      keyId: null,
      version: null,
      chunkIndex: null
    };
  } catch (e) {
    throw foreignOrCorrupt(path);
  }
}
async function decryptChunked(blob, keyForSalt, path, fileManifest) {
  if (fileManifest.length !== MANIFEST_BYTES) {
    throw new CryptoError("fileManifest must be exactly 32 bytes.");
  }
  const bytes = new Uint8Array(blob);
  if (bytes.length === 0) throw foreignOrCorrupt(path);
  if (bytes[0] === PACKET_V4) {
    return decryptChunkedV4(bytes, keyForSalt, path, fileManifest);
  }
  if (bytes[0] !== PACKET_V3) {
    throw foreignOrCorrupt(path);
  }
  const chunks = [];
  let keyId = null;
  let version = null;
  let offset = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset < MIN_V3_BYTES || bytes[offset] !== PACKET_V3) {
      throw foreignOrCorrupt(path);
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const hdrKeyId = bytes.slice(offset + 1, offset + 1 + KEY_ID_BYTES);
    const verOff = offset + 1 + KEY_ID_BYTES + SALT_BYTES + IV_BYTES;
    const v = readU64BE(dv, verOff);
    const ctLen = dv.getUint32(verOff + VERSION_BYTES, false);
    const chunkIndex = dv.getUint32(verOff + VERSION_BYTES + CT_LEN_BYTES, false);
    const salt = bytes.slice(offset + 1 + KEY_ID_BYTES, offset + 1 + KEY_ID_BYTES + SALT_BYTES);
    const ivOff = offset + 1 + KEY_ID_BYTES + SALT_BYTES;
    const iv = copyBuffer(bytes.slice(ivOff, ivOff + IV_BYTES));
    const ctStart = offset + V3_HEADER_BYTES;
    const ctEnd = ctStart + ctLen + 16;
    if (ctEnd > bytes.length || v > MAX_VERSION) throw foreignOrCorrupt(path);
    if (chunkIndex !== chunks.length) throw foreignOrCorrupt(path);
    const hexKeyId = toHex(hdrKeyId);
    if (keyId === null) keyId = hexKeyId;
    else if (keyId !== hexKeyId) throw foreignOrCorrupt(path);
    if (version === null) version = v;
    else if (version !== v) throw foreignOrCorrupt(path);
    const key = await keyForSalt(salt);
    let plaintext;
    try {
      plaintext = await subtle().decrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: aadV3(path, hdrKeyId, v, ctLen, chunkIndex, fileManifest)
        },
        key,
        copyBuffer(bytes.subarray(ctStart, ctEnd))
      );
    } catch (e) {
      throw foreignOrCorrupt(path);
    }
    chunks.push(plaintext);
    offset = ctEnd;
  }
  if (keyId === null || version === null || chunks.length === 0) {
    throw foreignOrCorrupt(path);
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(new Uint8Array(c), o);
    o += c.byteLength;
  }
  return { plaintext: out.buffer, keyId, version, chunkCount: chunks.length };
}
async function decryptManifestV4At(bytes, offset, keyForSalt, path, fileManifest) {
  if (bytes.length - offset < MIN_V3_BYTES || bytes[offset] !== PACKET_V4) {
    throw foreignOrCorrupt(path);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrKeyId = bytes.slice(offset + 1, offset + 1 + KEY_ID_BYTES);
  const salt = bytes.slice(offset + 1 + KEY_ID_BYTES, offset + 1 + KEY_ID_BYTES + SALT_BYTES);
  const ivOff = offset + 1 + KEY_ID_BYTES + SALT_BYTES;
  const iv = copyBuffer(bytes.slice(ivOff, ivOff + IV_BYTES));
  const verOff = ivOff + IV_BYTES;
  const version = readU64BE(dv, verOff);
  const ctLen = dv.getUint32(verOff + VERSION_BYTES, false);
  const chunkIndex = dv.getUint32(verOff + VERSION_BYTES + CT_LEN_BYTES, false);
  const ctStart = offset + V3_HEADER_BYTES;
  const ctEnd = ctStart + ctLen + 16;
  if (chunkIndex !== CHUNK_INDEX_MANIFEST || ctEnd > bytes.length || !Number.isFinite(version) || version < 1 || version > MAX_VERSION) {
    throw foreignOrCorrupt(path);
  }
  const key = await keyForSalt(salt);
  let manifestPlain;
  try {
    manifestPlain = await subtle().decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: aadV4Manifest(path, hdrKeyId, version, ctLen, fileManifest)
      },
      key,
      copyBuffer(bytes.subarray(ctStart, ctEnd))
    );
  } catch (e) {
    throw foreignOrCorrupt(path);
  }
  const mp = new Uint8Array(manifestPlain);
  if (mp.length < VERSION_BYTES + 4 + MANIFEST_BYTES) throw foreignOrCorrupt(path);
  const mdv = new DataView(mp.buffer, mp.byteOffset, mp.byteLength);
  const mVer = readU64BE(mdv, 0);
  const chunkCount = mdv.getUint32(VERSION_BYTES, false);
  const mManifest = mp.subarray(VERSION_BYTES + 4, VERSION_BYTES + 4 + MANIFEST_BYTES);
  if (mVer !== version || chunkCount < 1 || !bytesEqual(mManifest, fileManifest) || mp.length !== VERSION_BYTES + 4 + MANIFEST_BYTES + chunkCount * MANIFEST_BYTES) {
    throw foreignOrCorrupt(path);
  }
  const hashConcat = mp.subarray(VERSION_BYTES + 4 + MANIFEST_BYTES);
  const computedManifest = new Uint8Array(await subtle().digest("SHA-256", copyBuffer(hashConcat)));
  if (!bytesEqual(computedManifest, fileManifest)) {
    throw foreignOrCorrupt(path);
  }
  const plainHashes = [];
  for (let i = 0; i < chunkCount; i++) {
    plainHashes.push(hashConcat.slice(i * MANIFEST_BYTES, (i + 1) * MANIFEST_BYTES));
  }
  return {
    keyId: toHex(hdrKeyId),
    version,
    chunkCount,
    plainHashes,
    bytesConsumed: ctEnd - offset
  };
}
async function decryptChunkV4At(bytes, offset, keyForSalt, path, expectedPlainHash, expectedKeyId) {
  if (bytes.length - offset < MIN_V3_BYTES || bytes[offset] !== PACKET_V4) {
    throw foreignOrCorrupt(path);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cKeyId = bytes.slice(offset + 1, offset + 1 + KEY_ID_BYTES);
  if (expectedKeyId && toHex(cKeyId) !== expectedKeyId) throw foreignOrCorrupt(path);
  const cSalt = bytes.slice(offset + 1 + KEY_ID_BYTES, offset + 1 + KEY_ID_BYTES + SALT_BYTES);
  const cIvOff = offset + 1 + KEY_ID_BYTES + SALT_BYTES;
  const cIv = copyBuffer(bytes.slice(cIvOff, cIvOff + IV_BYTES));
  const cVerOff = cIvOff + IV_BYTES;
  const cCtLen = dv.getUint32(cVerOff + VERSION_BYTES, false);
  const cIdx = dv.getUint32(cVerOff + VERSION_BYTES + CT_LEN_BYTES, false);
  const cStart = offset + V3_HEADER_BYTES;
  const cEnd = cStart + cCtLen + 16;
  if (cIdx === CHUNK_INDEX_MANIFEST || cEnd > bytes.length) throw foreignOrCorrupt(path);
  const cKey = await keyForSalt(cSalt);
  let pt;
  try {
    pt = await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: cIv,
        additionalData: aadV4Chunk(path, cKeyId, cCtLen, expectedPlainHash)
      },
      cKey,
      copyBuffer(bytes.subarray(cStart, cEnd))
    );
  } catch (e) {
    throw foreignOrCorrupt(path);
  }
  const actualPlainHash = new Uint8Array(await subtle().digest("SHA-256", pt));
  if (!bytesEqual(actualPlainHash, expectedPlainHash)) {
    throw foreignOrCorrupt(path);
  }
  return { plaintext: pt, bytesConsumed: cEnd - offset };
}
async function decryptChunkedV4(bytes, keyForSalt, path, fileManifest) {
  const mf = await decryptManifestV4At(bytes, 0, keyForSalt, path, fileManifest);
  const chunks = [];
  let offset = mf.bytesConsumed;
  for (let i = 0; i < mf.chunkCount; i++) {
    const res = await decryptChunkV4At(bytes, offset, keyForSalt, path, mf.plainHashes[i], mf.keyId);
    chunks.push(res.plaintext);
    offset += res.bytesConsumed;
  }
  if (offset !== bytes.length) throw foreignOrCorrupt(path);
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(new Uint8Array(c), o);
    o += c.byteLength;
  }
  return { plaintext: out.buffer, keyId: mf.keyId, version: mf.version, chunkCount: mf.chunkCount };
}
var CryptoManager = class {
  constructor(password, expectedSalt = null) {
    this.password = password;
    this.expectedSalt = expectedSalt;
    this.cache = /* @__PURE__ */ new Map();
  }
  async keyMaterial(salt) {
    if (this.expectedSalt && !bytesEqual(salt, this.expectedSalt)) {
      throw new CryptoError("Packet salt does not belong to this vault.");
    }
    const id = toHex(salt);
    let km = this.cache.get(id);
    if (!km) {
      km = await deriveKeyMaterial(this.password, salt);
      this.cache.set(id, km);
    }
    return km;
  }
  async keyForSalt(salt) {
    return (await this.keyMaterial(salt)).key;
  }
  async encrypt(plaintext, salt, path, version) {
    const km = await this.keyMaterial(salt);
    return encryptBuffer(plaintext, km.key, km.keyId, salt, path, version);
  }
  async encryptChunk(plaintextChunk, salt, path, version, chunkIndex, fileManifest) {
    const km = await this.keyMaterial(salt);
    return encryptChunk(plaintextChunk, km.key, km.keyId, salt, path, version, chunkIndex, fileManifest);
  }
  async encryptChunkV4(plaintextChunk, salt, path, plainHash) {
    const km = await this.keyMaterial(salt);
    return encryptChunkV4(plaintextChunk, km.key, km.keyId, salt, path, plainHash);
  }
  async encryptManifestV4(chunkPlainHashes, salt, path, version, fileManifest) {
    const km = await this.keyMaterial(salt);
    return encryptManifestV4(chunkPlainHashes, km.key, km.keyId, salt, path, version, fileManifest);
  }
  async decrypt(packet, path) {
    return decryptBuffer(packet, (salt) => this.keyForSalt(salt), path);
  }
  async decryptChunked(blob, path, fileManifest) {
    return decryptChunked(blob, (salt) => this.keyForSalt(salt), path, fileManifest);
  }
  async decryptManifestV4(packet, path, fileManifest) {
    const bytes = new Uint8Array(packet);
    const res = await decryptManifestV4At(bytes, 0, (salt) => this.keyForSalt(salt), path, fileManifest);
    if (res.bytesConsumed !== bytes.length) throw foreignOrCorrupt(path);
    return res;
  }
  async decryptChunkV4(packet, path, expectedPlainHash, expectedKeyId) {
    const bytes = new Uint8Array(packet);
    const res = await decryptChunkV4At(bytes, 0, (salt) => this.keyForSalt(salt), path, expectedPlainHash, expectedKeyId);
    if (res.bytesConsumed !== bytes.length) throw foreignOrCorrupt(path);
    return res.plaintext;
  }
};

// src/cdc.ts
var CDC_MIN_BYTES = 16 * 1024;
var CDC_AVG_BYTES = 64 * 1024;
var CDC_MAX_BYTES = 1024 * 1024;
var GEAR = new Int32Array(256);
(function initGear() {
  let x = 2654435769 | 0;
  for (let i = 0; i < 256; i++) {
    x = Math.imul(x, 1664525) + 1013904223 | 0;
    GEAR[i] = x;
  }
})();
function cdcChunkSlices(bytes, opts = {}) {
  var _a2, _b, _c;
  const min = Math.max(1, (_a2 = opts.min) != null ? _a2 : CDC_MIN_BYTES);
  const average = (_b = opts.average) != null ? _b : CDC_AVG_BYTES;
  const max = Math.max(min, (_c = opts.max) != null ? _c : CDC_MAX_BYTES);
  let mask = 0;
  for (let v = average; v > 1; v >>= 1) mask = mask << 1 | 1;
  const slices = [];
  const n = bytes.length;
  let start = 0;
  while (start < n) {
    let end = Math.min(start + max, n);
    if (end - start > min) {
      let h = 0;
      for (let i = start + min; i < end; i++) {
        h = Math.imul(h, 2) + GEAR[bytes[i]] | 0;
        if ((h & mask) === 0) {
          end = i + 1;
          break;
        }
      }
    }
    slices.push([start, end]);
    start = end;
  }
  return slices;
}

// src/ignore.ts
function escapeRegex(ch) {
  return /[a-zA-Z0-9_-]/.test(ch) ? ch : `\\${ch}`;
}
function globToRegexSource(glob) {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (glob.startsWith("/**/", i)) {
      out += "(?:/.*)?/";
      i += 4;
      continue;
    }
    if (glob[i] === "*" && glob[i + 1] === "*") {
      out += ".*";
      i += 2;
      continue;
    }
    const ch = glob[i];
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += escapeRegex(ch);
    i++;
  }
  return out;
}
function compileLine(raw) {
  let pattern = raw.trim();
  if (pattern === "" || pattern.startsWith("#")) return null;
  const dirOnly = pattern.endsWith("/");
  if (dirOnly) pattern = pattern.slice(0, -1);
  if (pattern === "") return null;
  const anchored = pattern.includes("/");
  pattern = pattern.replace(/^\/+/, "");
  if (pattern === "") return null;
  const source = globToRegexSource(pattern);
  const flags = "";
  if (anchored) {
    return {
      source: pattern,
      regex: new RegExp(`^${source}$`, flags),
      segmentMatch: false,
      dirOnly
    };
  }
  return {
    source: pattern,
    regex: new RegExp(`^${source}$`, flags),
    segmentMatch: true,
    dirOnly
  };
}
function compileIgnorePatterns(text) {
  const lines = (text != null ? text : "").split(/\r?\n/);
  const compiled = [];
  const accepted = [];
  for (const line of lines) {
    const c = compileLine(line);
    if (c) {
      compiled.push(c);
      accepted.push(c.source + (c.dirOnly ? "/" : ""));
    }
  }
  const segmentsOf = (path) => path.split("/").filter((s) => s !== "");
  const ancestorsOf = (path) => {
    const segs = segmentsOf(path);
    const out = [];
    for (let i = 1; i < segs.length; i++) out.push(segs.slice(0, i).join("/"));
    return out;
  };
  return {
    patterns: accepted,
    isIgnored(path) {
      if (compiled.length === 0) return false;
      const clean = path.replace(/^\/+/, "");
      if (clean === "") return false;
      const segs = segmentsOf(clean);
      const ancestors = ancestorsOf(clean);
      for (const c of compiled) {
        if (c.segmentMatch) {
          const segCount = c.dirOnly ? segs.length - 1 : segs.length;
          for (let i = 0; i < segCount; i++) {
            if (c.regex.test(segs[i])) return true;
          }
          continue;
        }
        if (!c.dirOnly && c.regex.test(clean)) return true;
        for (const dir of ancestors) {
          if (c.regex.test(dir)) return true;
        }
      }
      return false;
    }
  };
}
function ignoreMatcherFromSources(...sources) {
  return compileIgnorePatterns(sources.filter((s) => s && s.trim() !== "").join("\n"));
}

// src/merge.ts
var MERGE_MAX_BYTES = 512 * 1024;
var MAX_DIFF_D = 2048;
function splitLines(text) {
  const lines = [];
  const parts = text.split("\n");
  let trailingNewline = false;
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    trailingNewline = true;
    parts.pop();
  }
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const hadEol = i < parts.length - 1 || trailingNewline;
    if (part.endsWith("\r")) {
      if (hadEol) crlf++;
      lines.push(part.slice(0, -1));
    } else {
      if (hadEol) lf++;
      lines.push(part);
    }
  }
  const eol = crlf + lf === 0 ? null : crlf > lf ? "\r\n" : "\n";
  return { lines, trailingNewline, eol };
}
function matchMap(a, b, maxD) {
  const n = a.length;
  const m = b.length;
  const out = new Int32Array(n).fill(-1);
  if (n === 0 && m === 0) return out;
  if (n === 0 || m === 0) return out;
  const dCap = Math.min(maxD, n + m);
  const offset = dCap;
  const v = new Int32Array(2 * dCap + 1);
  const trace = [];
  let foundD = -1;
  for (let d = 0; d <= dCap; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x2;
      if (k === -d || k !== d && v[offset + k - 1] < v[offset + k + 1]) {
        x2 = v[offset + k + 1];
      } else {
        x2 = v[offset + k - 1] + 1;
      }
      let y2 = x2 - k;
      while (x2 < n && y2 < m && a[x2] === b[y2]) {
        x2++;
        y2++;
      }
      v[offset + k] = x2;
      if (x2 >= n && y2 >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }
  if (foundD < 0) return null;
  const pairs = [];
  let x = n;
  let y = m;
  for (let d = foundD; d >= 0; d--) {
    if (d === 0) {
      while (x > 0 && y > 0) {
        pairs.push(x - 1, y - 1);
        x--;
        y--;
      }
      break;
    }
    const vt = trace[d];
    const k = x - y;
    const goDown = k === -d || k !== d && vt[k - 1 + d] < vt[k + 1 + d];
    const prevK = goDown ? k + 1 : k - 1;
    const prevX = vt[prevK + d];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      pairs.push(x - 1, y - 1);
      x--;
      y--;
    }
    x = prevX;
    y = prevY;
  }
  for (let i = 0; i < pairs.length; i += 2) {
    out[pairs[i]] = pairs[i + 1];
  }
  return out;
}
function listEquals(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
function sideHunks(matches, side) {
  const hunks = [];
  const n = matches.length;
  if (n === 0) {
    if (side.length > 0) {
      hunks.push({ baseStart: 0, baseEnd: 0, sideStart: 0, sideEnd: side.length });
    }
    return hunks;
  }
  let prevMatch = -1;
  let lastMatchedBase = -1;
  for (let i2 = 0; i2 < n; i2++) {
    const m = matches[i2];
    if (m === -1) continue;
    if (i2 === 0) {
      if (m > 0) {
        hunks.push({ baseStart: 0, baseEnd: 0, sideStart: 0, sideEnd: m });
      }
    } else if (i2 - lastMatchedBase === 1 && prevMatch >= 0 && m - prevMatch > 1) {
      hunks.push({ baseStart: i2, baseEnd: i2, sideStart: prevMatch + 1, sideEnd: m });
    }
    prevMatch = m;
    lastMatchedBase = i2;
  }
  if (matches[n - 1] !== -1 && prevMatch < side.length - 1) {
    hunks.push({ baseStart: n, baseEnd: n, sideStart: prevMatch + 1, sideEnd: side.length });
  }
  let i = 0;
  while (i < n) {
    if (matches[i] !== -1) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && matches[j] === -1) j++;
    hunks.push({
      baseStart: i,
      baseEnd: j,
      sideStart: i === 0 ? 0 : matches[i - 1] + 1,
      sideEnd: j === n ? side.length : matches[j]
    });
    i = j;
  }
  return hunks.sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);
}
function hunksInteract(a, b) {
  const aEmpty = a.baseStart === a.baseEnd;
  const bEmpty = b.baseStart === b.baseEnd;
  if (aEmpty && bEmpty) return a.baseStart === b.baseStart;
  if (aEmpty) return b.baseStart <= a.baseStart && a.baseStart <= b.baseEnd;
  if (bEmpty) return a.baseStart <= b.baseStart && b.baseStart <= a.baseEnd;
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}
function sideContent(base, side, hunks, lo, hi) {
  const out = [];
  let cursor = lo;
  for (const h of hunks) {
    if (h.baseStart > cursor) for (let k = cursor; k < h.baseStart; k++) out.push(base[k]);
    for (let k = h.sideStart; k < h.sideEnd; k++) out.push(side[k]);
    if (h.baseEnd > cursor) cursor = h.baseEnd;
  }
  for (let k = cursor; k < hi; k++) out.push(base[k]);
  return out;
}
function mergeLines(base, ours, theirs, mo, mt) {
  const out = [];
  let tailSource = "base";
  const emit = (lines, source) => {
    if (lines.length === 0) return;
    for (const l of lines) out.push(l);
    tailSource = source;
  };
  const oursHunks = sideHunks(mo, ours);
  const theirsHunks = sideHunks(mt, theirs);
  const all = [
    ...oursHunks.map((h) => ({ ...h, o: true })),
    ...theirsHunks.map((h) => ({ ...h, o: false }))
  ].sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);
  let prevHi = 0;
  let lo = 0;
  let hi = 0;
  let group = [];
  const flushRegion = () => {
    if (group.length === 0) return true;
    const oGroup = group.filter((h) => h.o);
    const tGroup = group.filter((h) => !h.o);
    const bChunk = base.slice(lo, hi);
    const oChunk = sideContent(base, ours, oGroup, lo, hi);
    const tChunk = sideContent(base, theirs, tGroup, lo, hi);
    const oChanged = !listEquals(oChunk, bChunk);
    const tChanged = !listEquals(tChunk, bChunk);
    group = [];
    if (!oChanged && !tChanged) emit(bChunk, "base");
    else if (!oChanged) emit(tChunk, "theirs");
    else if (!tChanged) emit(oChunk, "ours");
    else if (listEquals(oChunk, tChunk)) emit(oChunk, "ours");
    else return false;
    return true;
  };
  const advance = (next) => {
    if (group.length > 0) {
      if (!flushRegion()) return false;
      prevHi = hi;
    }
    if (next > prevHi) emit(base.slice(prevHi, next), "base");
    prevHi = next;
    return true;
  };
  for (const h of all) {
    let touch = false;
    if (group.length > 0) {
      for (const r of group) {
        if (hunksInteract(h, r)) {
          touch = true;
          break;
        }
      }
    }
    if (touch) {
      lo = Math.min(lo, h.baseStart);
      hi = Math.max(hi, h.baseEnd);
      group.push(h);
      continue;
    }
    if (!advance(h.baseStart)) return null;
    lo = h.baseStart;
    hi = h.baseEnd;
    group.push(h);
  }
  if (!advance(base.length)) return null;
  return { lines: out, tailSource };
}
function merge3(base, ours, theirs, opts = {}) {
  var _a2, _b, _c, _d;
  const maxBytes = (_a2 = opts.maxBytes) != null ? _a2 : MERGE_MAX_BYTES;
  if (base.length > maxBytes || ours.length > maxBytes || theirs.length > maxBytes) {
    return { kind: "conflict", reason: "note is too large for auto-merge" };
  }
  if (ours === theirs) return { kind: "merged", text: ours };
  if (base === ours) return { kind: "merged", text: theirs };
  if (base === theirs) return { kind: "merged", text: ours };
  const b = splitLines(base);
  const o = splitLines(ours);
  const t = splitLines(theirs);
  const mo = matchMap(b.lines, o.lines, MAX_DIFF_D);
  const mt = matchMap(b.lines, t.lines, MAX_DIFF_D);
  if (!mo || !mt) {
    return { kind: "conflict", reason: "versions are too divergent to auto-merge" };
  }
  const merged = mergeLines(b.lines, o.lines, t.lines, mo, mt);
  if (!merged) {
    return { kind: "conflict", reason: "both sides edited the same region" };
  }
  const dominant = (_d = (_c = (_b = o.eol) != null ? _b : t.eol) != null ? _c : b.eol) != null ? _d : "\n";
  const trailing = merged.tailSource === "ours" ? o.trailingNewline : merged.tailSource === "theirs" ? t.trailingNewline : b.trailingNewline;
  const text = merged.lines.length === 0 ? "" : merged.lines.join(dominant) + (trailing ? dominant : "");
  return { kind: "merged", text };
}

// src/util.ts
function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch (e) {
    return String(error);
  }
}
var PHASE_VERBS = {
  push: "uploading",
  pull: "downloading",
  conflict: "resolving",
  delete: "deleting",
  forget: "cleaning"
};
function formatProgress(p) {
  var _a2;
  const verb = (_a2 = PHASE_VERBS[p.phase]) != null ? _a2 : "syncing";
  const base = `${p.done}/${p.total} \u2014 ${verb} ${p.currentPath}`;
  if (p.chunk && p.chunk.count > 1) {
    const pct = Math.min(100, Math.max(0, Math.round(p.chunk.index / p.chunk.count * 100)));
    return `${base} (${pct}%)`;
  }
  return base;
}
function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}
function validateServerUrl(url) {
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (e) {
    return "This is not a valid URL (did you include https:// ?).";
  }
  if (parsed.protocol !== "https:" && !isLocalHost(parsed.hostname)) {
    return "The URL is not HTTPS \u2014 your API token would travel in cleartext. Use HTTPS except for local testing.";
  }
  if (parsed.username || parsed.password) {
    return "The URL must not contain credentials.";
  }
  return null;
}
var PROFILE_PREFIX = "e2ee-sync-v1:";
function encodeConnectionProfile(profile) {
  const payload = JSON.stringify({
    v: 1,
    serverUrl: profile.serverUrl.trim(),
    apiToken: profile.apiToken.trim()
  });
  const bytes = new TextEncoder().encode(payload);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return PROFILE_PREFIX + btoa(bin);
}
function decodeConnectionProfile(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PROFILE_PREFIX)) {
    throw new Error('Invalid setup code \u2014 expected an "e2ee-sync-v1:..." string.');
  }
  let parsed;
  try {
    const bin = atob(trimmed.slice(PROFILE_PREFIX.length));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    throw new Error("Could not decode setup code \u2014 check that the full string was pasted.");
  }
  const serverUrl = typeof parsed.serverUrl === "string" ? parsed.serverUrl.trim() : "";
  const apiToken = typeof parsed.apiToken === "string" ? parsed.apiToken.trim() : "";
  if (!serverUrl || !apiToken) {
    throw new Error("Setup code is missing Server URL or API token.");
  }
  const urlProblem = validateServerUrl(serverUrl);
  if (urlProblem) throw new Error(urlProblem);
  return { serverUrl, apiToken };
}
function computeLineDiff(remoteText, localText, maxLines = 60) {
  const a = remoteText.replace(/\r\n/g, "\n").split("\n");
  const b = localText.replace(/\r\n/g, "\n").split("\n");
  if (a.length * b.length > 2e5) {
    return [
      { kind: "del", text: `[remote: ${a.length} lines]` },
      { kind: "add", text: `[local: ${b.length} lines]` }
    ];
  }
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const w = m + 1;
  for (let i2 = n - 1; i2 >= 0; i2--) {
    for (let j2 = m - 1; j2 >= 0; j2--) {
      dp[i2 * w + j2] = a[i2] === b[j2] ? dp[(i2 + 1) * w + (j2 + 1)] + 1 : Math.max(dp[(i2 + 1) * w + j2], dp[i2 * w + (j2 + 1)]);
    }
  }
  const raw = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ kind: "ctx", text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
      raw.push({ kind: "del", text: a[i] });
      i++;
    } else {
      raw.push({ kind: "add", text: b[j] });
      j++;
    }
  }
  while (i < n) raw.push({ kind: "del", text: a[i++] });
  while (j < m) raw.push({ kind: "add", text: b[j++] });
  const keep = new Uint8Array(raw.length);
  for (let k = 0; k < raw.length; k++) {
    if (raw[k].kind !== "ctx") {
      if (k > 0) keep[k - 1] = 1;
      keep[k] = 1;
      if (k + 1 < raw.length) keep[k + 1] = 1;
    }
  }
  const compact = raw.filter((_, idx) => keep[idx] === 1);
  if (compact.length <= maxLines) return compact;
  return [...compact.slice(0, maxLines), { kind: "ctx", text: `\u2026 (${compact.length - maxLines} more diff lines)` }];
}
function appendIgnorePattern(existing, targetPath, isFolder) {
  const clean = targetPath.replace(/^\/+|\/+$/g, "");
  const pattern = isFolder ? `${clean}/` : clean;
  const lines = existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.includes(pattern)) {
    return { next: existing, added: false, pattern };
  }
  const base = existing.replace(/\s+$/, "");
  return {
    next: base ? `${base}
${pattern}` : pattern,
    added: true,
    pattern
  };
}
var CONFLICT_MARKER_RE = /^(.*)_conflict_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_\d+)?(\.[^./]+)?$/;
function findConflictCopies(files) {
  var _a2;
  const out = [];
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const dir = slash >= 0 ? file.path.slice(0, slash + 1) : "";
    const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
    const m = CONFLICT_MARKER_RE.exec(name);
    if (m) {
      out.push({ file, originalPath: `${dir}${m[1]}${(_a2 = m[2]) != null ? _a2 : ""}` });
    }
  }
  return out;
}

// src/syncEngine.ts
var DEBOUNCE_MS = 2500;
var IGNORE_WINDOW_MS = 500;
var JOURNAL_FLUSH_EVERY = 20;
var VERIFIER_PLAINTEXT = new TextEncoder().encode("e2ee-verifier-v1\0");
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return out;
}
var MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
var CHUNKED_ABOVE_BYTES = 16 * 1024 * 1024;
var CHUNK_PLAINTEXT_BYTES = 8 * 1024 * 1024;
var CHUNK_RETRIES = 2;
var CHUNK_UPLOAD_CONCURRENCY = 4;
var MAX_STAGING_CHUNKS = 1e5;
var MAX_BASE_CHUNK_HASHES = 2048;
var CONFLICT_PROMPT_LIMIT = 5;
var _SyncEngine = class _SyncEngine {
  constructor(ctx) {
    this.ctx = ctx;
    this.api = null;
    this.apiSignature = "";
    this.crypto = null;
    this.cryptoPassword = "";
    this.vaultId = "";
    this.salt = null;
    this.keyIdHex = "";
    /** Live password override set after a successful password-challenge prompt. */
    this.passwordOverride = null;
    /** ETag of the last fully processed index (PROB-6 idle-cycle shortcut). */
    this.lastIndexEtag = "";
    /** BK-2: last monotonic server cursor + cached remote index for delta polling. */
    this.lastSyncCursor = null;
    this.cachedRemoteFiles = null;
    this.changesSupported = true;
    /** True while a password rotation is streaming re-encryption (PROB-1). */
    this.rotating = false;
    /** True while the current run was started explicitly by the user (IMP-2). */
    this.runInteractive = false;
    /** Conflicts asked so far in the current run (IMP-2 batching rule). */
    this.conflictsAsked = 0;
    /** Serializes conflict prompts — one modal at a time despite the pool. */
    this.conflictPromptChain = Promise.resolve();
    /** Where the running cycle's progress counter stands (IMP-3). */
    this.progressState = null;
    /** IMP-5: compiled ignore matcher, cached by (settings + .syncignore) text. */
    this.ignoreCache = null;
    /**
     * Tracks in-session local moves/renames as canonical `newPath -> oldPath`
     * so executePlan uploads the destination before deleting the old server path
     * and reports paired renames as moves rather than deletions.
     */
    this.pendingRenames = /* @__PURE__ */ new Map();
    /** Canonical paths we are writing ourselves; vault events for them are ignored. */
    this.ignorePaths = /* @__PURE__ */ new Set();
    /** Per-path debounce timers, keyed by canonical path. */
    this.debounces = /* @__PURE__ */ new Map();
    /** All pending raw timer ids so dispose() can clear everything. */
    this.pendingTimers = /* @__PURE__ */ new Set();
    this.running = false;
    this.rerunRequested = false;
    this.journalOpsSinceFlush = 0;
    /** Local files snapshot of the running cycle (case-collision checks). */
    this.planLocals = null;
    this.configDir = ctx.app.vault.configDir;
  }
  /** Read the vault-root `.syncignore` (device-local policy; never synced). */
  async readSyncIgnoreFile() {
    const file = this.ctx.app.vault.getAbstractFileByPath(IGNORE_FILE);
    if (!(file instanceof import_obsidian3.TFile)) return "";
    try {
      return new TextDecoder().decode(await this.ctx.app.vault.readBinary(file));
    } catch (e) {
      return "";
    }
  }
  /** Fresh matcher from the settings textarea + `.syncignore`, cached by content. */
  async currentIgnoreMatcher() {
    var _a2;
    const fileText = await this.readSyncIgnoreFile();
    const signature = `${(_a2 = this.ctx.getSettings().ignorePatterns) != null ? _a2 : ""}\0${fileText}`;
    if (this.ignoreCache && this.ignoreCache.signature === signature) {
      return this.ignoreCache.matcher;
    }
    const matcher = ignoreMatcherFromSources(this.ctx.getSettings().ignorePatterns, fileText);
    this.ignoreCache = { signature, matcher };
    return matcher;
  }
  /** Synchronous matcher for event hot paths (uses the last cached compile). */
  ignoreMatcherSync() {
    var _a2, _b;
    return (_b = (_a2 = this.ignoreCache) == null ? void 0 : _a2.matcher) != null ? _b : ignoreMatcherFromSources(this.ctx.getSettings().ignorePatterns);
  }
  configEnabled() {
    var _a2;
    return ((_a2 = this.ctx.getSettings().configSync) == null ? void 0 : _a2.enabled) === true;
  }
  /**
   * A real vault folder named `config` at the root would collide with the
   * config/ server namespace — config sync refuses to run alongside it.
   */
  hasRealConfigFolder() {
    const existing = this.ctx.app.vault.getAbstractFileByPath("config");
    return existing !== null && !(existing instanceof import_obsidian3.TFile);
  }
  /** 'config/<rest>' -> '<configDir>/<rest>'; null for vault-namespace paths. */
  serverPathToLocal(serverPath) {
    if (!serverPath.startsWith(_SyncEngine.CONFIG_PREFIX)) return null;
    return `${this.configDir}/${serverPath.slice(_SyncEngine.CONFIG_PREFIX.length)}`;
  }
  /** '<configDir>/<rest>' -> 'config/<rest>'; null outside the config folder. */
  localPathToServer(localPath) {
    const prefix = `${this.configDir}/`;
    if (!localPath.startsWith(prefix)) return null;
    return `${_SyncEngine.CONFIG_PREFIX}${localPath.slice(prefix.length)}`;
  }
  /** Journal record for a server path, whichever namespace owns it. */
  recordFor(serverPath) {
    var _a2, _b;
    if (serverPath.startsWith(_SyncEngine.CONFIG_PREFIX)) {
      return (_b = (_a2 = this.ctx).getConfigJournal) == null ? void 0 : _b.call(_a2)[serverPath];
    }
    return this.ctx.getJournal()[serverPath];
  }
  /** Journal write for a server path, routed to the owning namespace. */
  putRecord(serverPath, record) {
    var _a2, _b;
    if (serverPath.startsWith(_SyncEngine.CONFIG_PREFIX)) {
      (_b = (_a2 = this.ctx).setConfigJournalEntry) == null ? void 0 : _b.call(_a2, serverPath, record);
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
  planConfigSync(remote, emptyLocals = false) {
    if (!this.configEnabled() || !this.ctx.getConfigJournal || !this.ctx.setConfigJournalEntry) {
      return [];
    }
    if (this.hasRealConfigFolder()) {
      this.ctx.notify(
        'E2EE Sync: hidden-configuration sync skipped \u2014 this vault has a real root-level "config" folder whose paths would collide with the config/ namespace.',
        12e3
      );
      return [];
    }
    const allow = this.ctx.getSettings().configSync;
    const locals = /* @__PURE__ */ new Map();
    if (!emptyLocals) {
      const prefix = `${this.configDir}/`;
      for (const file of this.ctx.app.vault.getFiles()) {
        if (!file.path.startsWith(prefix)) continue;
        const rest = file.path.slice(prefix.length);
        if (!isConfigSyncablePath(rest, allow)) continue;
        const serverPath = `${_SyncEngine.CONFIG_PREFIX}${rest}`;
        if (!locals.has(serverPath)) locals.set(serverPath, { path: file.path, stat: file.stat });
      }
    }
    const remoteConfig = /* @__PURE__ */ new Map();
    for (const [key, entry] of remote) {
      if (key.startsWith(_SyncEngine.CONFIG_PREFIX)) remoteConfig.set(key, entry);
    }
    const cfgJournal = this.ctx.getConfigJournal();
    const ops = planSync(locals, remoteConfig, cfgJournal, "", null);
    return ops.map((op) => {
      var _a2;
      return {
        ...op,
        config: true,
        localPath: op.local ? op.local.path : (_a2 = this.serverPathToLocal(op.path)) != null ? _a2 : op.path
      };
    });
  }
  /** True while any sync, restore, integrity check, repair, or key rotation is active. */
  get isBusy() {
    return this.running || this.rotating;
  }
  dispose() {
    for (const t of this.debounces.values()) window.clearTimeout(t);
    this.debounces.clear();
    for (const t of this.pendingTimers) window.clearTimeout(t);
    this.pendingTimers.clear();
    this.ignorePaths.clear();
  }
  /** Drop cached key material (password changed, or plugin unloading). */
  invalidateCrypto() {
    this.crypto = null;
    this.cryptoPassword = "";
    this.vaultId = "";
    this.salt = null;
    this.keyIdHex = "";
  }
  // ------------------------------------------------------------ event input
  onLocalCreated(path) {
    this.onLocalTouched(path);
  }
  onLocalModified(path) {
    this.onLocalTouched(path);
  }
  onLocalDeleted(path) {
    this.pendingRenames.delete(canonicalPath(path));
    this.onLocalTouched(path);
  }
  /**
   * A rename is equivalent to deleting oldPath and creating newPath on the
   * wire, but we record the pairing so executePlan uploads newPath before
   * deleting oldPath and skips the remote delete if the upload fails.
   */
  onLocalRenamed(rawOldPath, rawNewPath) {
    var _a2;
    const oldPath = canonicalPath(rawOldPath);
    const newPath = canonicalPath(rawNewPath);
    const ignores = this.ignoreMatcherSync();
    const oldSyncable = isSyncablePath(oldPath, this.configDir, ignores);
    const newSyncable = isSyncablePath(newPath, this.configDir, ignores);
    const rootOld = (_a2 = this.pendingRenames.get(oldPath)) != null ? _a2 : oldPath;
    this.pendingRenames.delete(oldPath);
    if (oldSyncable && newSyncable && rootOld !== newPath) {
      this.pendingRenames.set(newPath, rootOld);
    }
    if (oldSyncable) this.onLocalTouched(oldPath);
    if (newSyncable) this.onLocalTouched(newPath);
  }
  /** IMP-6: allowed files under the config folder also feed the sync cycle. */
  isConfigWatched(rawPath) {
    if (!this.configEnabled()) return false;
    const prefix = `${this.configDir}/`;
    if (!rawPath.startsWith(prefix)) return false;
    return isConfigSyncablePath(rawPath.slice(prefix.length), this.ctx.getSettings().configSync);
  }
  onLocalTouched(rawPath) {
    const path = canonicalPath(rawPath);
    if (!isSyncablePath(path, this.configDir, this.ignoreMatcherSync()) || this.ignorePaths.has(path)) {
      if (!this.isConfigWatched(path)) return;
    }
    const existing = this.debounces.get(path);
    if (existing !== void 0) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      this.debounces.delete(path);
      this.pendingTimers.delete(timer);
      this.requestSync();
    }, DEBOUNCE_MS);
    this.debounces.set(path, timer);
    this.pendingTimers.add(timer);
  }
  /** Fire-and-forget entry point (ribbon, debounced events, auto-sync). */
  requestSync() {
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    void this.runFullSync().catch(() => {
    });
  }
  // ------------------------------------------------------------ main cycle
  async runFullSync(interactive = false) {
    var _a2, _b, _c, _d, _e, _f, _g, _h, _i, _j;
    if (this.running) {
      this.rerunRequested = true;
      return null;
    }
    this.running = true;
    this.runInteractive = interactive;
    this.conflictsAsked = 0;
    try {
      const settings = this.ctx.getSettings();
      const password = (_a2 = this.passwordOverride) != null ? _a2 : settings.encryptionPassword;
      if (!settings.serverUrl || !settings.apiToken || !password) {
        this.ctx.setStatus("error", "not configured (see plugin settings)");
        this.ctx.notify("E2EE Sync: set server URL, API token and E2EE password in the plugin settings first.");
        return null;
      }
      this.ctx.setStatus("syncing");
      const api = this.ensureApi(settings);
      if (this.lastSyncCursor === null && this.ctx.getSyncCursor) {
        const persisted = this.ctx.getSyncCursor();
        if (persisted.cursor !== null && persisted.files !== null) {
          this.lastSyncCursor = persisted.cursor;
          this.cachedRemoteFiles = { ...persisted.files };
        }
      }
      let remoteIndex;
      let nextEtag = this.lastIndexEtag;
      if (this.changesSupported && this.lastSyncCursor !== null && this.cachedRemoteFiles !== null && typeof api.getChanges === "function") {
        try {
          const delta = await api.getChanges(this.lastSyncCursor);
          if (delta.reset) {
            this.cachedRemoteFiles = { ...(_b = delta.files) != null ? _b : {} };
          } else if (delta.changes) {
            Object.assign(this.cachedRemoteFiles, delta.changes);
          }
          this.lastSyncCursor = delta.cursor;
          (_d = (_c = this.ctx).setSyncCursor) == null ? void 0 : _d.call(_c, this.lastSyncCursor, this.cachedRemoteFiles);
          remoteIndex = { files: this.cachedRemoteFiles, cursor: delta.cursor };
          nextEtag = "";
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            this.changesSupported = false;
            this.lastSyncCursor = null;
            this.cachedRemoteFiles = null;
            (_f = (_e = this.ctx).setSyncCursor) == null ? void 0 : _f.call(_e, null, null);
            const indexResult = await api.getIndex(this.lastIndexEtag || void 0);
            if (indexResult.notModified) {
              this.ctx.setStatus("synced");
              return {
                pushed: 0,
                pulled: 0,
                moved: 0,
                conflicts: 0,
                merged: 0,
                skipped: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                failures: []
              };
            }
            remoteIndex = indexResult.index;
            nextEtag = indexResult.etag;
          } else {
            throw err;
          }
        }
      } else {
        const indexResult = await api.getIndex(this.lastIndexEtag || void 0);
        if (indexResult.notModified) {
          this.ctx.setStatus("synced");
          return {
            pushed: 0,
            pulled: 0,
            moved: 0,
            conflicts: 0,
            merged: 0,
            skipped: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            failures: []
          };
        }
        remoteIndex = indexResult.index;
        nextEtag = indexResult.etag;
        if (typeof remoteIndex.cursor === "number") {
          this.lastSyncCursor = remoteIndex.cursor;
          this.cachedRemoteFiles = { ...(_g = remoteIndex.files) != null ? _g : {} };
          (_i = (_h = this.ctx).setSyncCursor) == null ? void 0 : _i.call(_h, this.lastSyncCursor, this.cachedRemoteFiles);
        }
      }
      const setup = await this.ensureSetup(api, password, remoteIndex);
      this.lastIndexEtag = nextEtag;
      const remoteAll = this.canonicalizeRemote((_j = remoteIndex.files) != null ? _j : {});
      const remote = /* @__PURE__ */ new Map();
      for (const [key, entry] of remoteAll) {
        if (!key.startsWith(_SyncEngine.CONFIG_PREFIX)) remote.set(key, entry);
      }
      const ignores = await this.currentIgnoreMatcher();
      const locals = this.collectLocalFiles(ignores);
      const journal = this.ctx.getJournal();
      if (!settings.enableMarkdownAutoMerge) {
        for (const record of Object.values(journal)) {
          if ((record == null ? void 0 : record.basePlain) !== void 0) delete record.basePlain;
        }
      }
      const plan = planSync(locals, remote, journal, this.configDir, ignores);
      plan.push(...this.planConfigSync(remoteAll));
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
      const deletes = plan.filter((op) => op.action === "delete-local");
      const pullsCount = plan.filter((op) => op.action === "pull").length;
      if (deletes.length > 0 && deletes.length >= this.massDeleteThreshold(locals.size) && this.ctx.confirmMassDeletion && !await this.ctx.confirmMassDeletion(deletes.length, locals.size, pullsCount)) {
        for (const op of deletes) op.action = "forget";
        this.ctx.notify(
          `E2EE Sync: refused ${deletes.length} remote deletion(s) without confirmation \u2014 the local files were kept and will be re-uploaded. Verify the server before syncing again.`,
          15e3
        );
      }
      const summary = await this.executePlan(plan, setup);
      await this.flushJournal(true);
      this.ctx.setStatus(
        summary.failures.length === 0 ? "synced" : "error",
        summary.failures.length === 0 ? void 0 : `${summary.failures.length} file(s) failed`
      );
      if (!this.runInteractive && (summary.conflicts > 0 || summary.skipped > 0 || summary.failures.length > 0)) {
        const parts = [
          `${summary.pushed} pushed`,
          `${summary.pulled} pulled`,
          ...summary.moved > 0 ? [`${summary.moved} moved`] : [],
          `${summary.conflicts} conflicts`,
          ...summary.skipped > 0 ? [`${summary.skipped} skipped`] : [],
          `${summary.deletedLocal + summary.deletedRemote} deletions`
        ];
        this.ctx.notify(`E2EE Sync finished \u2014 ${parts.join(", ")}.`, 8e3);
      }
      return summary;
    } catch (error) {
      const offline = error instanceof ApiError && error.isNetworkError;
      this.ctx.setStatus(offline ? "offline" : "error", errorMessage(error));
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
  canonicalizeRemote(files) {
    const remote = /* @__PURE__ */ new Map();
    for (const [key, info] of Object.entries(files)) {
      if (!info) continue;
      const canon = canonicalPath(key);
      const prev = remote.get(canon);
      if (!prev || prev.info.deleted && !info.deleted) {
        remote.set(canon, { key, info });
      }
    }
    return remote;
  }
  collectLocalFiles(ignores) {
    const out = /* @__PURE__ */ new Map();
    for (const file of this.ctx.app.vault.getFiles()) {
      const path = canonicalPath(file.path);
      if (!isSyncablePath(path, this.configDir, ignores)) continue;
      if (!out.has(path)) out.set(path, file);
    }
    return out;
  }
  /** More than this many (or this fraction of) remote deletions in one cycle
   *  requires the user's explicit consent — guards against server-side wipes. */
  massDeleteThreshold(localCount) {
    return Math.max(5, Math.floor(localCount * 0.1));
  }
  // ------------------------------------------------------------ execution
  /**
   * Fixed-size worker pool (PROB-7): pulls N items through `fn` with at most
   * `concurrency` in flight. JS single-threadedness makes the shared `next`
   * index race-free.
   */
  async runPool(items, concurrency, fn) {
    let next = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(concurrency, items.length)) },
      async () => {
        for (; ; ) {
          const idx = next++;
          if (idx >= items.length) return;
          await fn(items[idx]);
        }
      }
    );
    await Promise.all(workers);
  }
  /** IMP-3: map a planned action to its progress phase. */
  static progressPhase(action) {
    switch (action) {
      case "push":
        return "push";
      case "pull":
        return "pull";
      case "conflict":
      case "case-rename":
        return "conflict";
      case "delete-local":
      case "delete-remote":
        return "delete";
      case "forget":
        return "forget";
    }
  }
  /** IMP-3: report progress to the context, if a UI subscribed. */
  emitProgress(chunk) {
    const s = this.progressState;
    if (!s || !this.ctx.setProgress) return;
    const p = { done: s.done, total: s.total, phase: s.phase, currentPath: s.path };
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
  async executePlan(plan, setup) {
    var _a2, _b, _c;
    const summary = {
      pushed: 0,
      pulled: 0,
      moved: 0,
      conflicts: 0,
      merged: 0,
      skipped: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      failures: []
    };
    const pushTargets = /* @__PURE__ */ new Map();
    const deleteSources = /* @__PURE__ */ new Map();
    for (const op of plan) {
      if (op.action === "push") pushTargets.set(op.path, op);
      else if (op.action === "delete-remote") deleteSources.set(op.path, op);
    }
    const moveSourceToTarget = /* @__PURE__ */ new Map();
    const usedTargets = /* @__PURE__ */ new Set();
    for (const [newPath, oldPath] of this.pendingRenames) {
      if (pushTargets.has(newPath) && deleteSources.has(oldPath) && !moveSourceToTarget.has(oldPath)) {
        moveSourceToTarget.set(oldPath, newPath);
        usedTargets.add(newPath);
      }
    }
    const journal = this.ctx.getJournal();
    const pushesByMtime = /* @__PURE__ */ new Map();
    for (const [newPath, op] of pushTargets) {
      if (op.config || usedTargets.has(newPath)) continue;
      const mtime = (_a2 = op.local) == null ? void 0 : _a2.stat.mtime;
      if (mtime && mtime > 0) {
        const list = (_b = pushesByMtime.get(mtime)) != null ? _b : [];
        list.push(newPath);
        pushesByMtime.set(mtime, list);
      }
    }
    for (const [oldPath, delOp] of deleteSources) {
      if (delOp.config || moveSourceToTarget.has(oldPath)) continue;
      const oldMtime = (_c = journal[oldPath]) == null ? void 0 : _c.localMtime;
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
    const succeededPushes = /* @__PURE__ */ new Set();
    let done = 0;
    const total = plan.length;
    const runOp = async (op) => {
      var _a3;
      this.progressState = {
        done,
        total,
        phase: _SyncEngine.progressPhase(op.action),
        path: (_a3 = op.localPath) != null ? _a3 : op.path
        // config ops display their vault path
      };
      this.emitProgress();
      try {
        switch (op.action) {
          case "forget":
            this.putRecord(op.path, null);
            this.markJournalDirty();
            break;
          case "push":
            await this.doPush(op, setup, summary);
            succeededPushes.add(op.path);
            break;
          case "pull":
            await this.doPull(op, setup, summary);
            break;
          case "conflict":
            await this.doConflict(op, setup, summary);
            break;
          case "case-rename":
            await this.doCaseRename(op, summary);
            break;
          case "delete-local":
            await this.doDeleteLocal(op, summary);
            break;
          case "delete-remote": {
            const moveTarget = moveSourceToTarget.get(op.path);
            if (moveTarget !== void 0) {
              if (!succeededPushes.has(moveTarget)) {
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
    const forgets = [];
    const caseRenames = [];
    const localDeletes = [];
    const uploads = [];
    const remoteDeletes = [];
    const downloads = [];
    for (const op of plan) {
      if (op.action === "forget") forgets.push(op);
      else if (op.action === "case-rename") caseRenames.push(op);
      else if (op.action === "delete-local") localDeletes.push(op);
      else if (op.action === "push" || op.action === "conflict") uploads.push(op);
      else if (op.action === "delete-remote") remoteDeletes.push(op);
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
        `E2EE Sync: ${summary.failures.length} file(s) failed. First: ${first.path} \u2014 ${first.error}`,
        1e4
      );
    }
    return summary;
  }
  /** Read, encrypt and upload one vault file; then update its journal entry. */
  async doPush(op, setup, summary) {
    var _a2, _b, _c;
    const file = this.ctx.app.vault.getAbstractFileByPath(
      (_a2 = op.localPath) != null ? _a2 : op.local ? op.local.path : op.path
    );
    if (!(file instanceof import_obsidian3.TFile)) return;
    if (file.stat.size > MAX_FILE_BYTES) {
      throw new Error(
        `${op.path} is ${Math.round(file.stat.size / 1048576)} MB \u2014 above the sync limit of ${Math.round(MAX_FILE_BYTES / 1048576)} MB.`
      );
    }
    const plaintext = await this.ctx.app.vault.readBinary(file);
    const record = this.recordFor(op.path);
    const version = ((_b = record == null ? void 0 : record.remoteVersion) != null ? _b : 0) + 1;
    const uploaded = await this.encryptAndUpload(
      setup,
      op.path,
      plaintext,
      file.stat.mtime,
      version
    );
    const journalEntry = {
      localMtime: file.stat.mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version
    };
    this.setMergeBase(op.path, journalEntry, plaintext);
    this.setBaseChunkHashes(journalEntry, uploaded.chunkHashes, (_c = uploaded.cipherHashes) != null ? _c : null);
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
  async encryptAndUpload(setup, path, plaintext, clientMtime, version) {
    var _a2, _b;
    const bytes = new Uint8Array(plaintext);
    if (plaintext.byteLength <= CHUNKED_ABOVE_BYTES) {
      const packet = await setup.crypto.encrypt(plaintext, setup.salt, path, version);
      const entry2 = await setup.api.upload(
        path,
        packet,
        clientMtime,
        await sha256Hex(new Uint8Array(packet)),
        {
          keyId: setup.keyIdHex,
          fileVersion: version
        }
      );
      return { entry: entry2, chunkHashes: null };
    }
    let slices = cdcChunkSlices(bytes);
    if (slices.length + 1 > MAX_STAGING_CHUNKS) {
      slices = [];
      for (let o = 0; o < bytes.length; o += CHUNK_PLAINTEXT_BYTES) {
        slices.push([o, Math.min(o + CHUNK_PLAINTEXT_BYTES, bytes.length)]);
      }
    }
    const chunkHashes = new Array(slices.length);
    const chunkHashBytes = new Array(slices.length);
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
    manifestInput = new Uint8Array(0);
    const existingRecord = this.recordFor(path);
    const totalParts = slices.length + 1;
    const reuseMap = {};
    if ((existingRecord == null ? void 0 : existingRecord.baseChunkHashes) && (existingRecord == null ? void 0 : existingRecord.baseCipherHashes) && existingRecord.baseChunkHashes.length === existingRecord.baseCipherHashes.length) {
      const prevByPlain = /* @__PURE__ */ new Map();
      for (let j = 0; j < existingRecord.baseChunkHashes.length; j++) {
        prevByPlain.set(existingRecord.baseChunkHashes[j], existingRecord.baseCipherHashes[j]);
      }
      for (let i = 0; i < chunkHashes.length; i++) {
        const cHash = prevByPlain.get(chunkHashes[i]);
        if (cHash) reuseMap[String(i + 1)] = cHash;
      }
    }
    let uploadId = null;
    let accepted = /* @__PURE__ */ new Set();
    if (((_a2 = existingRecord == null ? void 0 : existingRecord.pendingUpload) == null ? void 0 : _a2.manifest) === manifestHex) {
      try {
        const status = await setup.api.uploadStatus(existingRecord.pendingUpload.uploadId);
        if (status.chunkCount === totalParts) {
          uploadId = existingRecord.pendingUpload.uploadId;
          accepted = new Set(status.accepted);
        }
      } catch (e) {
        uploadId = null;
      }
    }
    const reusedSet = /* @__PURE__ */ new Set();
    if (!uploadId) {
      const begun = await setup.api.beginUpload({
        path,
        // Declared assembled-size bound: plaintext + per-chunk header/tag
        // overhead + v4 manifest packet overhead.
        totalBytes: plaintext.byteLength + totalParts * 128 + chunkHashBytes.length * 32 + 256,
        chunkCount: totalParts,
        fileManifest: manifestHex,
        ...Object.keys(reuseMap).length > 0 ? { reuse: reuseMap } : {}
      });
      uploadId = begun.uploadId;
      for (const idx of (_b = begun.reused) != null ? _b : []) {
        reusedSet.add(idx);
      }
      if (existingRecord) {
        existingRecord.pendingUpload = { uploadId, manifest: manifestHex };
        this.putRecord(path, existingRecord);
        this.markJournalDirty();
        await this.flushJournal(true);
      }
    }
    const cipherHashes = new Array(slices.length);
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
    const pendingParts = [];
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
          chunkHashBytes,
          setup.salt,
          path,
          version,
          fileManifest
        );
        await this.putChunkWithRetry(setup, activeUploadId, 0, manifestPacket);
        return;
      }
      const i = partIdx - 1;
      const [o, end] = slices[i];
      const chunkPlain = bytes.slice(o, end);
      const packet = await setup.crypto.encryptChunkV4(
        chunkPlain.buffer,
        setup.salt,
        path,
        chunkHashBytes[i]
      );
      cipherHashes[i] = await sha256Hex(new Uint8Array(packet));
      await this.putChunkWithRetry(setup, activeUploadId, partIdx, packet);
      completedChunks++;
      this.emitProgress({ index: completedChunks, count: slices.length });
    });
    const entry = await setup.api.commitUpload(activeUploadId, {
      clientMtime,
      keyId: setup.keyIdHex,
      fileVersion: version
    });
    if (existingRecord == null ? void 0 : existingRecord.pendingUpload) {
      delete existingRecord.pendingUpload;
    }
    return {
      entry,
      chunkHashes,
      cipherHashes: cipherHashes.every((h) => typeof h === "string" && h.length === 64) ? cipherHashes : null
    };
  }
  /** PUT one chunk with bounded retries (network errors) and status-based resume. */
  async putChunkWithRetry(setup, uploadId, n, packet) {
    let lastError = null;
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
    try {
      const status = await setup.api.uploadStatus(uploadId);
      if (status.accepted.includes(n)) return;
    } catch (e) {
    }
    throw lastError;
  }
  /** Download, decrypt and write one remote file; then update its journal. */
  async doPull(op, setup, summary) {
    var _a2, _b, _c, _d, _e, _f, _g, _h, _i;
    const remote = op.remote;
    if (!remote) throw new Error("Pull planned without remote metadata.");
    const record = this.recordFor(op.path);
    const manifest = remote.manifest && remote.manifest.length === 64 ? remote.manifest : null;
    if (record && ((_a2 = remote.ver) != null ? _a2 : 0) > 0 && ((_b = remote.ver) != null ? _b : 0) < record.remoteVersion) {
      throw new Error(
        `Rollback detected: server reports version ${remote.ver} for ${op.path}, but this device already synced version ${record.remoteVersion} \u2014 refusing the pull.`
      );
    }
    let plaintext = null;
    let packetVersion = 0;
    let deltaChunkHashes = null;
    let deltaCipherHashes = null;
    const localCandidate = op.local ? this.ctx.app.vault.getAbstractFileByPath(op.local.path) : this.ctx.app.vault.getAbstractFileByPath((_c = op.localPath) != null ? _c : op.path);
    if (manifest && localCandidate instanceof import_obsidian3.TFile) {
      const delta = await this.tryDeltaPull(op, remote, manifest, localCandidate, record, setup);
      if (delta) {
        plaintext = delta.plaintext;
        packetVersion = delta.packetVersion;
        deltaChunkHashes = delta.chunkHashes;
        deltaCipherHashes = delta.cipherHashes;
      }
    }
    if (plaintext === null) {
      let packet;
      try {
        packet = await setup.api.download((_d = op.remoteKey) != null ? _d : op.path);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          this.putRecord(op.path, null);
          this.markJournalDirty();
          return;
        }
        throw error;
      }
      const actualHash = await sha256Hex(new Uint8Array(packet));
      if (actualHash !== remote.hash) {
        throw new Error(
          `Integrity check failed: downloaded bytes do not match the server index (rollback or corruption) \u2014 refusing to overwrite ${op.path}.`
        );
      }
      if (manifest) {
        const manifestBytes = hexToBytes(manifest);
        const peek = peekV3(new Uint8Array(packet));
        if (peek && peek.keyId && peek.keyId !== setup.keyIdHex) {
          throw new CryptoError(
            `${op.path} was encrypted with a different E2EE password (key ${peek.keyId.slice(0, 8)}\u2026). If the password was changed on another device, update it in the plugin settings.`
          );
        }
        const res = await setup.crypto.decryptChunked(packet, op.path, manifestBytes);
        plaintext = res.plaintext;
        packetVersion = res.version;
      } else {
        const peek = peekV3(new Uint8Array(packet));
        if (peek && peek.keyId && peek.keyId !== setup.keyIdHex) {
          throw new CryptoError(
            `${op.path} was encrypted with a different E2EE password (key ${peek.keyId.slice(0, 8)}\u2026). If the password was changed on another device, update it in the plugin settings.`
          );
        }
        const res = await setup.crypto.decrypt(packet, op.path);
        plaintext = res.plaintext;
        packetVersion = (_e = res.version) != null ? _e : 0;
      }
    }
    const refusal = record ? rollbackReason(record.remoteVersion, packetVersion) : null;
    if (refusal) throw new Error(`${refusal} (${op.path})`);
    const localTarget = (_f = op.localPath) != null ? _f : op.path;
    const caseVariant = findCaseVariant(localTarget, (_h = (_g = this.planLocals) == null ? void 0 : _g.keys()) != null ? _h : []);
    const targetLocal = caseVariant ? this.uniqueConflictPath(localTarget, "_remote-case_") : localTarget;
    const targetPath = op.config ? (_i = this.localPathToServer(targetLocal)) != null ? _i : op.path : targetLocal;
    if (caseVariant) {
      this.ctx.notify(
        `Case collision: "${localTarget}" and "${caseVariant}" differ only by letter case \u2014 the downloaded copy was saved as "${targetLocal}".`,
        12e3
      );
    }
    const existing = this.ctx.app.vault.getAbstractFileByPath(
      !caseVariant && op.local ? op.local.path : targetLocal
    );
    if (existing && !(existing instanceof import_obsidian3.TFile)) {
      throw new Error(`Local path exists but is a folder: ${targetLocal}`);
    }
    this.beginIgnore(targetLocal);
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
    const written = this.ctx.app.vault.getAbstractFileByPath(targetLocal);
    const journalEntry = {
      localMtime: written instanceof import_obsidian3.TFile ? written.stat.mtime : Date.now(),
      remoteHash: remote.hash,
      remoteMtime: remote.mtime,
      remoteVersion: packetVersion
    };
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
  async tryDeltaPull(op, remote, manifestHex, localFile, record, setup) {
    var _a2;
    if (typeof setup.api.getChunkMap !== "function" || typeof setup.api.downloadRange !== "function" || typeof setup.crypto.decryptManifestV4 !== "function" || typeof setup.crypto.decryptChunkV4 !== "function") {
      return null;
    }
    const remoteKey = (_a2 = op.remoteKey) != null ? _a2 : op.path;
    const parts = await setup.api.getChunkMap(remoteKey);
    if (!parts || parts.length < 2) return null;
    const p0Meta = parts[0];
    const p0Buf = await setup.api.downloadRange(remoteKey, p0Meta.offset, p0Meta.offset + p0Meta.length - 1);
    if (await sha256Hex(new Uint8Array(p0Buf)) !== p0Meta.hash) {
      throw new Error(`Integrity check failed for ${op.path} manifest chunk.`);
    }
    const p0Bytes = new Uint8Array(p0Buf);
    if (p0Bytes[0] !== 4) return null;
    const peek = peekV3(p0Bytes);
    if (peek && peek.keyId && peek.keyId !== setup.keyIdHex) {
      throw new CryptoError(
        `${op.path} was encrypted with a different E2EE password (key ${peek.keyId.slice(0, 8)}\u2026). If the password was changed on another device, update it in the plugin settings.`
      );
    }
    const mf = await setup.crypto.decryptManifestV4(p0Buf, op.path, hexToBytes(manifestHex));
    if (parts.length !== mf.chunkCount + 1) return null;
    const refusal = record ? rollbackReason(record.remoteVersion, mf.version) : null;
    if (refusal) throw new Error(`${refusal} (${op.path})`);
    const localBytes = new Uint8Array(await this.ctx.app.vault.readBinary(localFile));
    const localSlices = cdcChunkSlices(localBytes);
    const localByHash = /* @__PURE__ */ new Map();
    for (const [o, end] of localSlices) {
      const slice = localBytes.subarray(o, end);
      const h = await sha256Hex(slice);
      if (!localByHash.has(h)) localByHash.set(h, slice);
    }
    const assembledChunks = new Array(mf.chunkCount);
    const chunkHashes = new Array(mf.chunkCount);
    let totalBytes = 0;
    const missingIndices = [];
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
        partMeta.offset + partMeta.length - 1
      );
      if (await sha256Hex(new Uint8Array(partBuf)) !== partMeta.hash) {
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
      cipherHashes: parts.slice(1).map((p) => p.hash)
    };
  }
  // ------------------------------------------------- Markdown merge (IMP-1)
  /** Is the opt-in three-way Markdown merge active for this cycle? */
  mergeBaseEnabled() {
    return this.ctx.getSettings().enableMarkdownAutoMerge === true;
  }
  /** Only .md notes up to the merge size cap are auto-merge candidates. */
  isMergeCandidate(path, byteLength) {
    return /\.md$/i.test(path) && byteLength <= MERGE_MAX_BYTES;
  }
  /**
   * IMP-7: store (or drop) the plaintext chunk hashes of the last upload —
   * the delta-planning baseline. Capped to bound data.json growth.
   */
  setBaseChunkHashes(entry, chunkHashes, cipherHashes = null) {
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
  setMergeBase(path, entry, plaintext) {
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
  async tryMarkdownMerge(op, setup, summary, record) {
    var _a2, _b, _c, _d, _e;
    if (!op.local || !op.remote || !(record == null ? void 0 : record.basePlain)) return false;
    if (!this.isMergeCandidate(op.path, record.basePlain.length)) return false;
    const local = this.ctx.app.vault.getAbstractFileByPath(op.local.path);
    if (!(local instanceof import_obsidian3.TFile)) return false;
    if (local.stat.size > MERGE_MAX_BYTES) return false;
    const remote = op.remote;
    let packet;
    try {
      packet = await setup.api.download((_a2 = op.remoteKey) != null ? _a2 : op.path);
    } catch (e) {
      return false;
    }
    if (await sha256Hex(new Uint8Array(packet)) !== remote.hash) return false;
    const manifest = remote.manifest && remote.manifest.length === 64 ? remote.manifest : null;
    const theirs = manifest ? (await setup.crypto.decryptChunked(packet, op.path, hexToBytes(manifest))).plaintext : (await setup.crypto.decrypt(packet, op.path)).plaintext;
    const ours = await this.ctx.app.vault.readBinary(local);
    const decoder = new TextDecoder();
    const result = merge3(record.basePlain, decoder.decode(ours), decoder.decode(theirs));
    if (result.kind !== "merged") return false;
    const mergedBytes = new TextEncoder().encode(result.text);
    const mergedBuffer = mergedBytes.buffer;
    const localPath = (_b = op.localPath) != null ? _b : op.local.path;
    this.beginIgnore(localPath);
    try {
      await this.ctx.app.vault.modifyBinary(local, mergedBuffer);
    } catch (error) {
      this.ignorePaths.delete(localPath);
      throw error;
    }
    const written = this.ctx.app.vault.getAbstractFileByPath(localPath);
    const mtime = written instanceof import_obsidian3.TFile ? written.stat.mtime : local.stat.mtime;
    const version = Math.max((_c = record.remoteVersion) != null ? _c : 0, (_d = remote.ver) != null ? _d : 0) + 1;
    const uploaded = await this.encryptAndUpload(setup, op.path, mergedBuffer, mtime, version);
    const journalEntry = {
      localMtime: mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version
    };
    this.setMergeBase(op.path, journalEntry, mergedBuffer);
    this.setBaseChunkHashes(journalEntry, uploaded.chunkHashes, (_e = uploaded.cipherHashes) != null ? _e : null);
    this.putRecord(op.path, journalEntry);
    this.markJournalDirty();
    summary.merged++;
    if (this.runInteractive) {
      this.ctx.notify(`Conflict in ${op.path} resolved by Markdown auto-merge.`, 6e3);
    }
    return true;
  }
  /**
   * IMP-2: route a conflict to the user's choice. Auto-sync runs prompt for
   * at most CONFLICT_PROMPT_LIMIT conflicts and batch keep-both for the rest
   * (UI-storm guard); prompts are serialized so the upload pool can never
   * stack two modals. Null (Esc) resolves to keep-both.
   */
  askConflictResolution(path, info) {
    var _a2;
    const ask = (_a2 = this.ctx.resolveConflict) == null ? void 0 : _a2.bind(this.ctx);
    if (!ask) return Promise.resolve("both");
    if (!this.runInteractive && this.conflictsAsked >= CONFLICT_PROMPT_LIMIT) {
      return Promise.resolve("both");
    }
    this.conflictsAsked++;
    const run = this.conflictPromptChain.then(() => ask(path, info));
    this.conflictPromptChain = run.then(
      () => void 0,
      () => void 0
    );
    return run;
  }
  /** Build metadata + optional line diff for the interactive conflict modal. */
  async buildConflictInfo(op, local, setup) {
    var _a2, _b, _c;
    const info = {
      path: op.path,
      localMtime: local.stat.mtime,
      localSize: local.stat.size,
      remoteMtime: (_a2 = op.remote) == null ? void 0 : _a2.mtime,
      remoteSize: (_b = op.remote) == null ? void 0 : _b.size
    };
    const isText = /\.(md|txt|json|css|ya?ml|csv)$/i.test(op.path);
    const maxPreviewBytes = 256 * 1024;
    if (!isText || !op.remote || op.remote.size > maxPreviewBytes || local.stat.size > maxPreviewBytes) {
      return info;
    }
    try {
      const [localBuf, packet] = await Promise.all([
        this.ctx.app.vault.readBinary(local),
        setup.api.download((_c = op.remoteKey) != null ? _c : op.path)
      ]);
      const decrypted = await setup.crypto.decrypt(packet, op.path);
      const dec = new TextDecoder();
      info.diffLines = computeLineDiff(dec.decode(decrypted.plaintext), dec.decode(localBuf));
    } catch (e) {
    }
    return info;
  }
  /** IMP-2 "keep mine": overwrite the remote original with the local version. */
  async pushLocalOverRemote(op, setup, summary, record) {
    var _a2, _b, _c, _d, _e;
    const local = this.ctx.app.vault.getAbstractFileByPath(
      (_a2 = op.localPath) != null ? _a2 : op.local ? op.local.path : op.path
    );
    if (!(local instanceof import_obsidian3.TFile)) return;
    const plaintext = await this.ctx.app.vault.readBinary(local);
    const version = Math.max((_b = record == null ? void 0 : record.remoteVersion) != null ? _b : 0, (_d = (_c = op.remote) == null ? void 0 : _c.ver) != null ? _d : 0) + 1;
    const uploaded = await this.encryptAndUpload(
      setup,
      op.path,
      plaintext,
      local.stat.mtime,
      version
    );
    const entry = {
      localMtime: local.stat.mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version
    };
    this.setMergeBase(op.path, entry, plaintext);
    this.setBaseChunkHashes(entry, uploaded.chunkHashes, (_e = uploaded.cipherHashes) != null ? _e : null);
    this.putRecord(op.path, entry);
    this.markJournalDirty();
    summary.pushed++;
    this.ctx.notify(`Conflict in ${op.path} resolved: your version was kept.`, 6e3);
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
  async doConflict(op, setup, summary) {
    var _a2, _b, _c, _d, _e;
    if (!op.local) return;
    const local = this.ctx.app.vault.getAbstractFileByPath(op.local.path);
    if (!(local instanceof import_obsidian3.TFile)) return;
    const record = this.recordFor(op.path);
    if (this.mergeBaseEnabled()) {
      const merged = await this.tryMarkdownMerge(op, setup, summary, record);
      if (merged) return;
    }
    const info = this.ctx.resolveConflict && (this.runInteractive || this.conflictsAsked < CONFLICT_PROMPT_LIMIT) ? await this.buildConflictInfo(op, local, setup) : void 0;
    const choice = await this.askConflictResolution(op.path, info);
    if (choice === "skip") {
      summary.skipped++;
      this.ctx.notify(`Conflict in ${op.path} skipped \u2014 it will be offered again next sync.`, 6e3);
      return;
    }
    if (choice === "mine") {
      await this.pushLocalOverRemote(op, setup, summary, record);
      return;
    }
    if (choice === "remote") {
      await this.doPull({ ...op, local: void 0, remoteKey: op.remoteKey }, setup, summary);
      this.ctx.notify(`Conflict in ${op.path} resolved: the server version was kept.`, 6e3);
      return;
    }
    const conflictLocal = this.uniqueConflictPath((_a2 = op.localPath) != null ? _a2 : op.path);
    const conflictPath = op.config ? (_b = this.localPathToServer(conflictLocal)) != null ? _b : conflictLocal : conflictLocal;
    const localCopy = await this.ctx.app.vault.readBinary(local);
    const version = ((_c = record == null ? void 0 : record.remoteVersion) != null ? _c : 0) + 1;
    const uploaded = await this.encryptAndUpload(
      setup,
      conflictPath,
      localCopy,
      local.stat.mtime,
      version
    );
    this.beginIgnore(conflictLocal);
    try {
      await this.ctx.app.vault.createBinary(conflictLocal, localCopy);
    } catch (error) {
      this.ignorePaths.delete(conflictLocal);
      throw error;
    }
    const written = this.ctx.app.vault.getAbstractFileByPath(conflictLocal);
    const conflictEntry = {
      localMtime: written instanceof import_obsidian3.TFile ? written.stat.mtime : local.stat.mtime,
      remoteHash: uploaded.entry.hash,
      remoteMtime: uploaded.entry.mtime,
      remoteVersion: version
    };
    this.setMergeBase(conflictPath, conflictEntry, null);
    this.setBaseChunkHashes(conflictEntry, uploaded.chunkHashes, (_d = uploaded.cipherHashes) != null ? _d : null);
    this.putRecord(conflictPath, conflictEntry);
    this.markJournalDirty();
    await this.doPull({ ...op, local: void 0, remoteKey: op.remoteKey }, setup, summary);
    summary.conflicts++;
    this.ctx.notify(
      `Conflict detected in file: ${(_e = op.localPath) != null ? _e : op.path}
Both versions kept \u2014 local copy saved as: ${conflictLocal}`,
      1e4
    );
  }
  /** Keep-both for two local files differing only by ASCII case (PROB-4). */
  async doCaseRename(op, summary) {
    var _a2, _b, _c;
    const file = op.local instanceof import_obsidian3.TFile ? op.local : null;
    const target = file != null ? file : this.ctx.app.vault.getAbstractFileByPath((_a2 = op.localPath) != null ? _a2 : op.path);
    if (!(target instanceof import_obsidian3.TFile)) return;
    const localPath = (_b = op.localPath) != null ? _b : op.path;
    const renamed = this.uniqueConflictPath(localPath, "_case-collision_");
    this.beginIgnore(localPath);
    this.beginIgnore(renamed);
    try {
      await this.ctx.app.vault.rename(target, renamed);
    } catch (error) {
      this.ignorePaths.delete(localPath);
      this.ignorePaths.delete(renamed);
      throw error;
    }
    (_c = this.planLocals) == null ? void 0 : _c.delete(localPath);
    this.putRecord(op.path, null);
    this.markJournalDirty();
    summary.conflicts++;
    this.ctx.notify(
      `Case collision: "${localPath}" and another file differ only by letter case \u2014 renamed to "${renamed}" so both are kept.`,
      12e3
    );
  }
  async doDeleteLocal(op, summary) {
    var _a2, _b, _c;
    const localPath = (_a2 = op.localPath) != null ? _a2 : op.local ? op.local.path : op.path;
    const file = this.ctx.app.vault.getAbstractFileByPath(localPath);
    if (file instanceof import_obsidian3.TFile) {
      this.beginIgnore(localPath);
      try {
        await this.ctx.app.fileManager.trashFile(file);
      } catch (error) {
        this.ignorePaths.delete(localPath);
        throw error;
      }
    }
    (_b = this.planLocals) == null ? void 0 : _b.delete(localPath);
    (_c = this.planLocals) == null ? void 0 : _c.delete(op.path);
    this.putRecord(op.path, null);
    this.markJournalDirty();
    summary.deletedLocal++;
  }
  async doDeleteRemote(op, setup, summary) {
    var _a2;
    try {
      await setup.api.deleteFile((_a2 = op.remoteKey) != null ? _a2 : op.path);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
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
  async restoreFromServer(confirm) {
    var _a2, _b, _c, _d, _e, _f, _g, _h, _i;
    const settings = this.ctx.getSettings();
    const password = (_a2 = this.passwordOverride) != null ? _a2 : settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      this.ctx.notify("E2EE Sync: set server URL, API token and E2EE password in the plugin settings first.");
      return null;
    }
    if (this.running) {
      this.ctx.notify("E2EE Sync: a sync is already running \u2014 try again when it finishes.");
      return null;
    }
    this.running = true;
    try {
      const api = this.ensureApi(settings);
      const { index } = await api.getIndex();
      const setup = await this.ensureSetup(api, password, index);
      const liveCount = Object.entries((_b = index.files) != null ? _b : {}).filter(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p))
      ).length;
      if (confirm && !await confirm(liveCount)) {
        this.ctx.setStatus("idle");
        return null;
      }
      for (const path of Object.keys(this.ctx.getJournal())) {
        this.ctx.setJournalEntry(path, null);
      }
      const cfgJournal = (_d = (_c = this.ctx).getConfigJournal) == null ? void 0 : _d.call(_c);
      if (cfgJournal) {
        for (const path of Object.keys(cfgJournal)) (_f = (_e = this.ctx).setConfigJournalEntry) == null ? void 0 : _f.call(_e, path, null);
      }
      this.lastIndexEtag = "";
      this.lastSyncCursor = null;
      this.cachedRemoteFiles = null;
      (_h = (_g = this.ctx).setSyncCursor) == null ? void 0 : _h.call(_g, null, null);
      const remoteAll = this.canonicalizeRemote((_i = index.files) != null ? _i : {});
      const remote = /* @__PURE__ */ new Map();
      for (const [key, entry] of remoteAll) {
        if (!key.startsWith(_SyncEngine.CONFIG_PREFIX)) remote.set(key, entry);
      }
      const ignores = await this.currentIgnoreMatcher();
      const plan = planSync(/* @__PURE__ */ new Map(), remote, {}, this.configDir, ignores);
      plan.push(...this.planConfigSync(remoteAll, true));
      this.planLocals = this.collectLocalFiles(ignores);
      this.ctx.setStatus("syncing", `restoring ${liveCount} file(s)\u2026`);
      const summary = await this.executePlan(plan, setup);
      await this.flushJournal(true);
      this.ctx.setStatus(
        summary.failures.length === 0 ? "synced" : "error",
        summary.failures.length === 0 ? void 0 : `${summary.failures.length} file(s) failed`
      );
      return { pulled: summary.pulled, failures: summary.failures.length };
    } catch (error) {
      const offline = error instanceof ApiError && error.isNetworkError;
      this.ctx.setStatus(offline ? "offline" : "error", errorMessage(error));
      return null;
    } finally {
      this.planLocals = null;
      this.running = false;
    }
  }
  // ---------------------------------------------------- integrity audit (PROB-10)
  /** Result of a full-store integrity verification. */
  async verifyIntegrity() {
    var _a2;
    const settings = this.ctx.getSettings();
    const password = (_a2 = this.passwordOverride) != null ? _a2 : settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      this.ctx.notify("E2EE Sync: set server URL, API token and E2EE password first.");
      return null;
    }
    if (this.running || this.rotating) {
      this.ctx.notify("E2EE Sync: a sync is already running \u2014 try again when it finishes.");
      return null;
    }
    this.running = true;
    try {
      const api = this.ensureApi(settings);
      const { index } = await api.getIndex();
      const setup = await this.ensureSetup(api, password, index);
      const targets = Object.entries(index.files).filter(([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p))).map(([key, info]) => ({ key, path: canonicalPath(key), info }));
      const report = {
        checked: 0,
        hashMismatch: [],
        decryptFailed: [],
        failures: []
      };
      let done = 0;
      await this.runPool(targets, 3, async ({ key, path, info }) => {
        var _a3, _b;
        try {
          const blob = await api.download(key);
          report.checked++;
          if (await sha256Hex(new Uint8Array(blob)) !== info.hash) {
            report.hashMismatch.push(path);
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
          (_b = (_a3 = this.ctx).setProgress) == null ? void 0 : _b.call(_a3, { done, total: targets.length, phase: "pull", currentPath: path });
        }
      });
      return report;
    } catch (error) {
      this.ctx.setStatus("error", errorMessage(error));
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
  async repairPaths(paths) {
    var _a2;
    if (this.running || this.rotating) {
      throw new Error("A sync operation is already in progress.");
    }
    this.running = true;
    try {
      const settings = this.ctx.getSettings();
      const password = (_a2 = this.passwordOverride) != null ? _a2 : settings.encryptionPassword;
      const api = this.ensureApi(settings);
      const meta = await api.getMeta();
      const salt = await saltFromVaultId(meta.vaultId);
      const cryptoMgr = new CryptoManager(password, salt);
      const km = await cryptoMgr.keyMaterial(salt);
      const setup = { api, crypto: cryptoMgr, salt, keyIdHex: toHex(km.keyId) };
      const repaired = [];
      const skipped = [];
      let done = 0;
      await this.runPool(paths, 2, async (path) => {
        var _a3, _b, _c, _d, _e;
        try {
          const localPath = (_a3 = this.serverPathToLocal(path)) != null ? _a3 : path;
          const file = this.ctx.app.vault.getAbstractFileByPath(localPath);
          if (!(file instanceof import_obsidian3.TFile)) {
            skipped.push(path);
            return;
          }
          const plaintext = await this.ctx.app.vault.readBinary(file);
          const record = this.recordFor(path);
          const version = ((_b = record == null ? void 0 : record.remoteVersion) != null ? _b : 0) + 1;
          const uploaded = await this.encryptAndUpload(setup, path, plaintext, file.stat.mtime, version);
          const repairEntry = {
            localMtime: file.stat.mtime,
            remoteHash: uploaded.entry.hash,
            remoteMtime: uploaded.entry.mtime,
            remoteVersion: version
          };
          this.setMergeBase(path, repairEntry, plaintext);
          this.setBaseChunkHashes(repairEntry, uploaded.chunkHashes, (_c = uploaded.cipherHashes) != null ? _c : null);
          this.putRecord(path, repairEntry);
          this.markJournalDirty();
          repaired.push(path);
        } catch (e) {
          skipped.push(path);
        } finally {
          done++;
          (_e = (_d = this.ctx).setProgress) == null ? void 0 : _e.call(_d, { done, total: paths.length, phase: "push", currentPath: path });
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
  async rotatePassword(oldPassword, newPassword) {
    var _a2, _b, _c, _d, _e, _f;
    if (oldPassword === newPassword) {
      throw new Error("The new E2EE password must differ from the current one.");
    }
    if (this.rotating) throw new Error("A password rotation is already in progress.");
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
      const oldSetup = {
        api,
        crypto: oldManager,
        salt,
        keyIdHex: oldHex
      };
      const { index } = await api.getIndex();
      await this.checkVerifier(oldSetup, index);
      const probeEntry = Object.entries(index.files).find(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p))
      );
      if (probeEntry && probeEntry[1].keyId !== "" && probeEntry[1].keyId !== oldHex) {
        throw new Error(
          "The current password does not match this vault (files carry a different key id). Rotation aborted before any change."
        );
      }
      if (probeEntry && !probeEntry[1].keyId) {
        const blob = await api.download(probeEntry[0]);
        try {
          await oldManager.decrypt(blob, canonicalPath(probeEntry[0]));
        } catch (e) {
          throw new Error(
            "The current password does not match this vault (probe file failed to decrypt). Rotation aborted before any change."
          );
        }
      }
      const newSetup = {
        api,
        crypto: newManager,
        salt,
        keyIdHex: newHex
      };
      await this.seedVerifier(newSetup);
      const remoteFiles = Object.entries(index.files).filter(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p))
      );
      let done = 0;
      for (const [rawKey, entry] of remoteFiles) {
        const path = canonicalPath(rawKey);
        if (entry.keyId === newHex) {
          done++;
          continue;
        }
        const blob = await api.download(rawKey);
        const actualHash = await sha256Hex(new Uint8Array(blob));
        if (actualHash !== entry.hash) {
          throw new Error(
            `Integrity check failed for ${path} during rotation \u2014 the server index and stored bytes disagree. Rotation aborted; nothing was overwritten.`
          );
        }
        const manifest = entry.manifest && entry.manifest.length === 64 ? entry.manifest : null;
        let plaintext;
        if (manifest) {
          plaintext = (await oldManager.decryptChunked(blob, path, hexToBytes(manifest))).plaintext;
        } else {
          plaintext = (await oldManager.decrypt(blob, path)).plaintext;
        }
        const record = this.recordFor(path);
        const version = Math.max((_a2 = record == null ? void 0 : record.remoteVersion) != null ? _a2 : 0, (_b = entry.ver) != null ? _b : 0) + 1;
        const uploaded = await this.encryptAndUpload(newSetup, path, plaintext, Date.now(), version);
        const rotationEntry = {
          localMtime: (_c = record == null ? void 0 : record.localMtime) != null ? _c : Date.now(),
          remoteHash: uploaded.entry.hash,
          remoteMtime: uploaded.entry.mtime,
          remoteVersion: version
        };
        this.setMergeBase(path, rotationEntry, plaintext);
        this.setBaseChunkHashes(rotationEntry, uploaded.chunkHashes, (_d = uploaded.cipherHashes) != null ? _d : null);
        this.putRecord(path, rotationEntry);
        this.markJournalDirty();
        done++;
        if (done % 10 === 0 || done === remoteFiles.length) {
          this.ctx.setStatus("syncing", `rotating keys \u2014 ${done}/${remoteFiles.length} files`);
          await this.flushJournal();
        }
      }
      const { index: fresh } = await api.getIndex();
      const stale = Object.entries(fresh.files).filter(
        ([p, f]) => f && !f.deleted && !isVerifierPath(canonicalPath(p)) && f.keyId !== newHex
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
          `E2EE password rotated: ${done} file(s) re-encrypted. Enter the same new password on every other device when prompted.`,
          12e3
        );
      } else {
        this.ctx.notify(
          `E2EE password rotation left ${stale.length} file(s) under the old key (they decrypt with the old password only). Run the rotation again from this device to finish converting them.`,
          15e3
        );
      }
      this.passwordOverride = newPassword;
      this.invalidateCrypto();
      this.lastIndexEtag = "";
      this.lastSyncCursor = null;
      this.cachedRemoteFiles = null;
      (_f = (_e = this.ctx).setSyncCursor) == null ? void 0 : _f.call(_e, null, null);
      this.lastSyncCursor = null;
      this.cachedRemoteFiles = null;
      await this.flushJournal(true);
    } finally {
      this.rotating = false;
    }
  }
  // ------------------------------------------------------------- plumbing
  ensureApi(settings) {
    const signature = `${settings.serverUrl}\0${settings.apiToken}`;
    if (!this.api || this.apiSignature !== signature) {
      this.api = this.ctx.createApi ? this.ctx.createApi(settings.serverUrl, settings.apiToken) : new SyncApi(settings.serverUrl, settings.apiToken);
      this.apiSignature = signature;
    }
    return this.api;
  }
  async ensureSetup(api, password, index) {
    var _a2;
    const meta = await api.getMeta();
    if (!this.crypto || this.cryptoPassword !== password || this.vaultId !== meta.vaultId) {
      const salt2 = await saltFromVaultId(meta.vaultId);
      this.salt = salt2;
      this.crypto = new CryptoManager(password, salt2);
      this.cryptoPassword = password;
      this.vaultId = meta.vaultId;
      const km = await this.crypto.keyMaterial(salt2);
      this.keyIdHex = toHex(km.keyId);
    }
    const salt = this.salt;
    if (!salt || !this.crypto) throw new Error("Crypto setup failed unexpectedly.");
    const setup = { api, crypto: this.crypto, salt, keyIdHex: this.keyIdHex };
    await this.ensurePasswordVerifier(setup, index);
    return {
      api,
      crypto: this.crypto,
      salt: (_a2 = this.salt) != null ? _a2 : salt,
      keyIdHex: this.keyIdHex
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
  async ensurePasswordVerifier(setup, index) {
    var _a2, _b;
    try {
      await this.checkVerifier(setup, index);
      return;
    } catch (error) {
      if (!(error instanceof CryptoError)) throw error;
      const reason = /changed on another device/.test(error.message) ? "changed" : "wrong";
      const prompted = await this.promptForNewPassword(reason);
      if (!prompted) throw error;
    }
    const salt = this.salt;
    const crypto = this.crypto;
    if (!salt || !crypto) throw new Error("Crypto setup failed unexpectedly.");
    const freshSetup = {
      api: setup.api,
      crypto,
      salt,
      keyIdHex: this.keyIdHex
    };
    const { index: freshIndex } = await setup.api.getIndex();
    await this.checkVerifier(freshSetup, freshIndex);
    if (this.passwordOverride) {
      await ((_b = (_a2 = this.ctx).onPasswordRecovered) == null ? void 0 : _b.call(_a2, this.passwordOverride));
    }
  }
  /** Ask the user for the current vault password (rotation on another device). */
  async promptForNewPassword(reason) {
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
  async checkVerifier(setup, index) {
    const ourPath = verifierPathFor(setup.keyIdHex);
    const decrypts = async (path) => {
      let packet;
      try {
        packet = await setup.api.download(path);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return "missing";
        throw error;
      }
      try {
        const { plaintext } = await setup.crypto.decrypt(packet, path);
        const plain = new Uint8Array(plaintext);
        return plain.length === VERIFIER_PLAINTEXT.length && bytesEqual(plain, VERIFIER_PLAINTEXT) ? "yes" : "no";
      } catch (error) {
        if (error instanceof CryptoError) return "no";
        throw error;
      }
    };
    if (await decrypts(ourPath) === "yes") return;
    const otherVerifiers = [];
    const serverKeyIds = /* @__PURE__ */ new Set();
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
    if (otherVerifiers.length > 0 || liveForeign > 0) {
      const localHint = setup.keyIdHex.slice(0, 8);
      const serverHint = serverKeyIds.size > 0 ? [...serverKeyIds].slice(0, 2).join(", ") : "unknown";
      throw new CryptoError(
        `The E2EE password was changed on another device (or this password is wrong). Enter the current password to continue syncing (local key ${localHint}, server ${serverHint}).`
      );
    }
    const legacy = await decrypts(VERIFIER_LEGACY_PATH);
    if (legacy === "yes") {
      await this.seedVerifier(setup);
      return;
    }
    if (legacy === "no") {
      throw new CryptoError(
        "Wrong E2EE password for this vault (verifier check failed). Correct it in the plugin settings before syncing \u2014 nothing was changed on the server."
      );
    }
    await this.seedVerifier(setup);
  }
  /** Create (or refresh) the verifier entry for the setup's key. */
  async seedVerifier(setup) {
    const path = verifierPathFor(setup.keyIdHex);
    const packet = await setup.crypto.encrypt(
      VERIFIER_PLAINTEXT.buffer,
      setup.salt,
      path,
      1
    );
    await setup.api.upload(path, packet, Date.now(), await sha256Hex(new Uint8Array(packet)), {
      keyId: setup.keyIdHex,
      fileVersion: 1
    });
  }
  beginIgnore(path) {
    this.ignorePaths.add(path);
    const timer = window.setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.ignorePaths.delete(path);
    }, IGNORE_WINDOW_MS);
    this.pendingTimers.add(timer);
  }
  /** createFolder() is not reliably recursive — walk each segment down. */
  async ensureParentFolder(filePath) {
    const slash = filePath.lastIndexOf("/");
    if (slash <= 0) return;
    const folderPath = filePath.slice(0, slash);
    const existing = this.ctx.app.vault.getAbstractFileByPath(folderPath);
    if (existing instanceof import_obsidian3.TFolder) return;
    if (existing) throw new Error(`'${folderPath}' exists and is not a folder.`);
    let current = "";
    for (const segment of folderPath.split("/")) {
      current = current ? `${current}/${segment}` : segment;
      const entry = this.ctx.app.vault.getAbstractFileByPath(current);
      if (entry instanceof import_obsidian3.TFolder) continue;
      if (entry) throw new Error(`'${current}' exists and is not a folder.`);
      try {
        await this.ctx.app.vault.createFolder(current);
      } catch (e) {
        const raced = this.ctx.app.vault.getAbstractFileByPath(current);
        if (!(raced instanceof import_obsidian3.TFolder)) throw new Error(`'${current}' exists and is not a folder.`);
      }
    }
  }
  conflictStamp(d = /* @__PURE__ */ new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  }
  /** filename.md -> filename<marker>YYYY-MM-DD_HH-mm-ss[_N].md */
  uniqueConflictPath(original, marker = "_conflict_") {
    const slash = original.lastIndexOf("/");
    const dir = slash >= 0 ? original.slice(0, slash + 1) : "";
    const name = slash >= 0 ? original.slice(slash + 1) : original;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let candidate = `${dir}${base}${marker}${this.conflictStamp()}${ext}`;
    let attempt = 2;
    while (this.ctx.app.vault.getAbstractFileByPath(candidate)) {
      candidate = `${dir}${base}${marker}${this.conflictStamp()}_${attempt++}${ext}`;
    }
    return candidate;
  }
  markJournalDirty() {
    this.journalOpsSinceFlush++;
    if (this.journalOpsSinceFlush >= JOURNAL_FLUSH_EVERY) {
      this.journalOpsSinceFlush = 0;
      void this.ctx.persist().catch(() => {
      });
    }
  }
  async flushJournal(force = false) {
    if (force || this.journalOpsSinceFlush > 0) {
      this.journalOpsSinceFlush = 0;
      await this.ctx.persist();
    }
  }
  /** List server-archived ciphertext snapshots for a vault path. */
  async listRemoteVersions(path) {
    var _a2;
    const settings = this.ctx.getSettings();
    const password = (_a2 = this.passwordOverride) != null ? _a2 : settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      throw new Error("Set Server URL, API token, and E2EE password in settings first.");
    }
    const api = this.ensureApi(settings);
    return api.listVersions(canonicalPath(path));
  }
  /** Restore a specific server-archived version and pull it into the local vault. */
  async restoreRemoteVersion(path, versionId) {
    var _a2, _b;
    const settings = this.ctx.getSettings();
    const password = (_a2 = this.passwordOverride) != null ? _a2 : settings.encryptionPassword;
    if (!settings.serverUrl || !settings.apiToken || !password) {
      throw new Error("Set Server URL, API token, and E2EE password in settings first.");
    }
    if (this.isBusy) {
      throw new Error("Another sync operation is already in progress.");
    }
    this.running = true;
    try {
      const cPath = canonicalPath(path);
      const api = this.ensureApi(settings);
      const restored = await api.restoreVersion(cPath, versionId);
      const { index } = await api.getIndex();
      const setup = await this.ensureSetup(api, password, index);
      const packet = await api.download(cPath);
      let plaintext;
      let packetVersion;
      if (restored.manifest && restored.manifest.length === 64) {
        const res = await setup.crypto.decryptChunked(packet, cPath, hexToBytes(restored.manifest));
        plaintext = res.plaintext;
        packetVersion = res.version;
      } else {
        const res = await setup.crypto.decrypt(packet, cPath);
        plaintext = res.plaintext;
        packetVersion = (_b = res.version) != null ? _b : 0;
      }
      const existing = this.ctx.app.vault.getAbstractFileByPath(cPath);
      this.beginIgnore(cPath);
      try {
        if (existing instanceof import_obsidian3.TFile) {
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
      const entry = {
        localMtime: written instanceof import_obsidian3.TFile ? written.stat.mtime : Date.now(),
        remoteHash: restored.hash,
        remoteMtime: restored.mtime,
        remoteVersion: packetVersion
      };
      this.setMergeBase(cPath, entry, plaintext);
      this.putRecord(cPath, entry);
      this.markJournalDirty();
      await this.flushJournal(true);
      this.ctx.setStatus("synced", `restored ${cPath}`);
    } finally {
      this.running = false;
    }
  }
};
// ------------------------------------------------ config namespace (IMP-6)
_SyncEngine.CONFIG_PREFIX = "config/";
var SyncEngine = _SyncEngine;

// src/connection.ts
var UNMETERED_TYPES = /* @__PURE__ */ new Set(["wifi", "ethernet"]);
var METERED_TYPES = /* @__PURE__ */ new Set(["cellular"]);
function readConnectionInfo(nav) {
  var _a2;
  const conn = nav == null ? void 0 : nav.connection;
  if (!conn) return { supported: false, metered: false, source: "none" };
  const type = String((_a2 = conn.type) != null ? _a2 : "").toLowerCase();
  if (UNMETERED_TYPES.has(type)) {
    return { supported: true, metered: false, source: "type" };
  }
  if (METERED_TYPES.has(type)) {
    return { supported: true, metered: true, source: "type" };
  }
  if (conn.saveData === true) {
    return { supported: true, metered: true, source: "saveData" };
  }
  return { supported: false, metered: false, source: "none" };
}
function currentConnectionInfo() {
  const nav = typeof navigator !== "undefined" ? navigator : void 0;
  return readConnectionInfo(nav);
}
function isAutoSyncAllowed(wifiOnly, info) {
  if (!wifiOnly) return true;
  if (!info.supported) return true;
  return !info.metered;
}

// src/settings.ts
var import_obsidian4 = require("obsidian");

// node_modules/qrcode-generator/dist/qrcode.mjs
var qrcode_exports = {};
__export(qrcode_exports, {
  default: () => qrcode_default,
  qrcode: () => qrcode,
  stringToBytes: () => stringToBytes
});
var qrcode = function(typeNumber, errorCorrectionLevel) {
  const PAD0 = 236;
  const PAD1 = 17;
  let _typeNumber = typeNumber;
  const _errorCorrectionLevel = QRErrorCorrectionLevel[errorCorrectionLevel];
  let _modules = null;
  let _moduleCount = 0;
  let _dataCache = null;
  const _dataList = [];
  const _this = {};
  const makeImpl = function(test, maskPattern) {
    _moduleCount = _typeNumber * 4 + 17;
    _modules = function(moduleCount) {
      const modules = new Array(moduleCount);
      for (let row = 0; row < moduleCount; row += 1) {
        modules[row] = new Array(moduleCount);
        for (let col = 0; col < moduleCount; col += 1) {
          modules[row][col] = null;
        }
      }
      return modules;
    }(_moduleCount);
    setupPositionProbePattern(0, 0);
    setupPositionProbePattern(_moduleCount - 7, 0);
    setupPositionProbePattern(0, _moduleCount - 7);
    setupPositionAdjustPattern();
    setupTimingPattern();
    setupTypeInfo(test, maskPattern);
    if (_typeNumber >= 7) {
      setupTypeNumber(test);
    }
    if (_dataCache == null) {
      _dataCache = createData(_typeNumber, _errorCorrectionLevel, _dataList);
    }
    mapData(_dataCache, maskPattern);
  };
  const setupPositionProbePattern = function(row, col) {
    for (let r = -1; r <= 7; r += 1) {
      if (row + r <= -1 || _moduleCount <= row + r) continue;
      for (let c = -1; c <= 7; c += 1) {
        if (col + c <= -1 || _moduleCount <= col + c) continue;
        if (0 <= r && r <= 6 && (c == 0 || c == 6) || 0 <= c && c <= 6 && (r == 0 || r == 6) || 2 <= r && r <= 4 && 2 <= c && c <= 4) {
          _modules[row + r][col + c] = true;
        } else {
          _modules[row + r][col + c] = false;
        }
      }
    }
  };
  const getBestMaskPattern = function() {
    let minLostPoint = 0;
    let pattern = 0;
    for (let i = 0; i < 8; i += 1) {
      makeImpl(true, i);
      const lostPoint = QRUtil.getLostPoint(_this);
      if (i == 0 || minLostPoint > lostPoint) {
        minLostPoint = lostPoint;
        pattern = i;
      }
    }
    return pattern;
  };
  const setupTimingPattern = function() {
    for (let r = 8; r < _moduleCount - 8; r += 1) {
      if (_modules[r][6] != null) {
        continue;
      }
      _modules[r][6] = r % 2 == 0;
    }
    for (let c = 8; c < _moduleCount - 8; c += 1) {
      if (_modules[6][c] != null) {
        continue;
      }
      _modules[6][c] = c % 2 == 0;
    }
  };
  const setupPositionAdjustPattern = function() {
    const pos = QRUtil.getPatternPosition(_typeNumber);
    for (let i = 0; i < pos.length; i += 1) {
      for (let j = 0; j < pos.length; j += 1) {
        const row = pos[i];
        const col = pos[j];
        if (_modules[row][col] != null) {
          continue;
        }
        for (let r = -2; r <= 2; r += 1) {
          for (let c = -2; c <= 2; c += 1) {
            if (r == -2 || r == 2 || c == -2 || c == 2 || r == 0 && c == 0) {
              _modules[row + r][col + c] = true;
            } else {
              _modules[row + r][col + c] = false;
            }
          }
        }
      }
    }
  };
  const setupTypeNumber = function(test) {
    const bits = QRUtil.getBCHTypeNumber(_typeNumber);
    for (let i = 0; i < 18; i += 1) {
      const mod = !test && (bits >> i & 1) == 1;
      _modules[Math.floor(i / 3)][i % 3 + _moduleCount - 8 - 3] = mod;
    }
    for (let i = 0; i < 18; i += 1) {
      const mod = !test && (bits >> i & 1) == 1;
      _modules[i % 3 + _moduleCount - 8 - 3][Math.floor(i / 3)] = mod;
    }
  };
  const setupTypeInfo = function(test, maskPattern) {
    const data = _errorCorrectionLevel << 3 | maskPattern;
    const bits = QRUtil.getBCHTypeInfo(data);
    for (let i = 0; i < 15; i += 1) {
      const mod = !test && (bits >> i & 1) == 1;
      if (i < 6) {
        _modules[i][8] = mod;
      } else if (i < 8) {
        _modules[i + 1][8] = mod;
      } else {
        _modules[_moduleCount - 15 + i][8] = mod;
      }
    }
    for (let i = 0; i < 15; i += 1) {
      const mod = !test && (bits >> i & 1) == 1;
      if (i < 8) {
        _modules[8][_moduleCount - i - 1] = mod;
      } else if (i < 9) {
        _modules[8][15 - i - 1 + 1] = mod;
      } else {
        _modules[8][15 - i - 1] = mod;
      }
    }
    _modules[_moduleCount - 8][8] = !test;
  };
  const mapData = function(data, maskPattern) {
    let inc = -1;
    let row = _moduleCount - 1;
    let bitIndex = 7;
    let byteIndex = 0;
    const maskFunc = QRUtil.getMaskFunction(maskPattern);
    for (let col = _moduleCount - 1; col > 0; col -= 2) {
      if (col == 6) col -= 1;
      while (true) {
        for (let c = 0; c < 2; c += 1) {
          if (_modules[row][col - c] == null) {
            let dark = false;
            if (byteIndex < data.length) {
              dark = (data[byteIndex] >>> bitIndex & 1) == 1;
            }
            const mask = maskFunc(row, col - c);
            if (mask) {
              dark = !dark;
            }
            _modules[row][col - c] = dark;
            bitIndex -= 1;
            if (bitIndex == -1) {
              byteIndex += 1;
              bitIndex = 7;
            }
          }
        }
        row += inc;
        if (row < 0 || _moduleCount <= row) {
          row -= inc;
          inc = -inc;
          break;
        }
      }
    }
  };
  const createBytes = function(buffer, rsBlocks) {
    let offset = 0;
    let maxDcCount = 0;
    let maxEcCount = 0;
    const dcdata = new Array(rsBlocks.length);
    const ecdata = new Array(rsBlocks.length);
    for (let r = 0; r < rsBlocks.length; r += 1) {
      const dcCount = rsBlocks[r].dataCount;
      const ecCount = rsBlocks[r].totalCount - dcCount;
      maxDcCount = Math.max(maxDcCount, dcCount);
      maxEcCount = Math.max(maxEcCount, ecCount);
      dcdata[r] = new Array(dcCount);
      for (let i = 0; i < dcdata[r].length; i += 1) {
        dcdata[r][i] = 255 & buffer.getBuffer()[i + offset];
      }
      offset += dcCount;
      const rsPoly = QRUtil.getErrorCorrectPolynomial(ecCount);
      const rawPoly = qrPolynomial(dcdata[r], rsPoly.getLength() - 1);
      const modPoly = rawPoly.mod(rsPoly);
      ecdata[r] = new Array(rsPoly.getLength() - 1);
      for (let i = 0; i < ecdata[r].length; i += 1) {
        const modIndex = i + modPoly.getLength() - ecdata[r].length;
        ecdata[r][i] = modIndex >= 0 ? modPoly.getAt(modIndex) : 0;
      }
    }
    let totalCodeCount = 0;
    for (let i = 0; i < rsBlocks.length; i += 1) {
      totalCodeCount += rsBlocks[i].totalCount;
    }
    const data = new Array(totalCodeCount);
    let index = 0;
    for (let i = 0; i < maxDcCount; i += 1) {
      for (let r = 0; r < rsBlocks.length; r += 1) {
        if (i < dcdata[r].length) {
          data[index] = dcdata[r][i];
          index += 1;
        }
      }
    }
    for (let i = 0; i < maxEcCount; i += 1) {
      for (let r = 0; r < rsBlocks.length; r += 1) {
        if (i < ecdata[r].length) {
          data[index] = ecdata[r][i];
          index += 1;
        }
      }
    }
    return data;
  };
  const createData = function(typeNumber2, errorCorrectionLevel2, dataList) {
    const rsBlocks = QRRSBlock.getRSBlocks(typeNumber2, errorCorrectionLevel2);
    const buffer = qrBitBuffer();
    for (let i = 0; i < dataList.length; i += 1) {
      const data = dataList[i];
      buffer.put(data.getMode(), 4);
      buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber2));
      data.write(buffer);
    }
    let totalDataCount = 0;
    for (let i = 0; i < rsBlocks.length; i += 1) {
      totalDataCount += rsBlocks[i].dataCount;
    }
    if (buffer.getLengthInBits() > totalDataCount * 8) {
      throw "code length overflow. (" + buffer.getLengthInBits() + ">" + totalDataCount * 8 + ")";
    }
    if (buffer.getLengthInBits() + 4 <= totalDataCount * 8) {
      buffer.put(0, 4);
    }
    while (buffer.getLengthInBits() % 8 != 0) {
      buffer.putBit(false);
    }
    while (true) {
      if (buffer.getLengthInBits() >= totalDataCount * 8) {
        break;
      }
      buffer.put(PAD0, 8);
      if (buffer.getLengthInBits() >= totalDataCount * 8) {
        break;
      }
      buffer.put(PAD1, 8);
    }
    return createBytes(buffer, rsBlocks);
  };
  _this.addData = function(data, mode) {
    mode = mode || "Byte";
    let newData = null;
    switch (mode) {
      case "Numeric":
        newData = qrNumber(data);
        break;
      case "Alphanumeric":
        newData = qrAlphaNum(data);
        break;
      case "Byte":
        newData = qr8BitByte(data);
        break;
      case "Kanji":
        newData = qrKanji(data);
        break;
      default:
        throw "mode:" + mode;
    }
    _dataList.push(newData);
    _dataCache = null;
  };
  _this.isDark = function(row, col) {
    if (row < 0 || _moduleCount <= row || col < 0 || _moduleCount <= col) {
      throw row + "," + col;
    }
    return _modules[row][col];
  };
  _this.getModuleCount = function() {
    return _moduleCount;
  };
  _this.make = function() {
    if (_typeNumber < 1) {
      let typeNumber2 = 1;
      for (; typeNumber2 < 40; typeNumber2++) {
        const rsBlocks = QRRSBlock.getRSBlocks(typeNumber2, _errorCorrectionLevel);
        const buffer = qrBitBuffer();
        for (let i = 0; i < _dataList.length; i++) {
          const data = _dataList[i];
          buffer.put(data.getMode(), 4);
          buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber2));
          data.write(buffer);
        }
        let totalDataCount = 0;
        for (let i = 0; i < rsBlocks.length; i++) {
          totalDataCount += rsBlocks[i].dataCount;
        }
        if (buffer.getLengthInBits() <= totalDataCount * 8) {
          break;
        }
      }
      _typeNumber = typeNumber2;
    }
    makeImpl(false, getBestMaskPattern());
  };
  _this.createTableTag = function(cellSize, margin) {
    cellSize = cellSize || 2;
    margin = typeof margin == "undefined" ? cellSize * 4 : margin;
    let qrHtml = "";
    qrHtml += '<table style="';
    qrHtml += " border-width: 0px; border-style: none;";
    qrHtml += " border-collapse: collapse;";
    qrHtml += " padding: 0px; margin: " + margin + "px;";
    qrHtml += '">';
    qrHtml += "<tbody>";
    for (let r = 0; r < _this.getModuleCount(); r += 1) {
      qrHtml += "<tr>";
      for (let c = 0; c < _this.getModuleCount(); c += 1) {
        qrHtml += '<td style="';
        qrHtml += " border-width: 0px; border-style: none;";
        qrHtml += " border-collapse: collapse;";
        qrHtml += " padding: 0px; margin: 0px;";
        qrHtml += " width: " + cellSize + "px;";
        qrHtml += " height: " + cellSize + "px;";
        qrHtml += " background-color: ";
        qrHtml += _this.isDark(r, c) ? "#000000" : "#ffffff";
        qrHtml += ";";
        qrHtml += '"/>';
      }
      qrHtml += "</tr>";
    }
    qrHtml += "</tbody>";
    qrHtml += "</table>";
    return qrHtml;
  };
  _this.createSvgTag = function(cellSize, margin, alt, title) {
    let opts = {};
    if (typeof arguments[0] == "object") {
      opts = arguments[0];
      cellSize = opts.cellSize;
      margin = opts.margin;
      alt = opts.alt;
      title = opts.title;
    }
    cellSize = cellSize || 2;
    margin = typeof margin == "undefined" ? cellSize * 4 : margin;
    alt = typeof alt === "string" ? { text: alt } : alt || {};
    alt.text = alt.text || null;
    alt.id = alt.text ? alt.id || "qrcode-description" : null;
    title = typeof title === "string" ? { text: title } : title || {};
    title.text = title.text || null;
    title.id = title.text ? title.id || "qrcode-title" : null;
    const size = _this.getModuleCount() * cellSize + margin * 2;
    let c, mc, r, mr, qrSvg = "", rect;
    rect = "l" + cellSize + ",0 0," + cellSize + " -" + cellSize + ",0 0,-" + cellSize + "z ";
    qrSvg += '<svg version="1.1" xmlns="http://www.w3.org/2000/svg"';
    qrSvg += !opts.scalable ? ' width="' + size + 'px" height="' + size + 'px"' : "";
    qrSvg += ' viewBox="0 0 ' + size + " " + size + '" ';
    qrSvg += ' preserveAspectRatio="xMinYMin meet"';
    qrSvg += title.text || alt.text ? ' role="img" aria-labelledby="' + escapeXml([title.id, alt.id].join(" ").trim()) + '"' : "";
    qrSvg += ">";
    qrSvg += title.text ? '<title id="' + escapeXml(title.id) + '">' + escapeXml(title.text) + "</title>" : "";
    qrSvg += alt.text ? '<description id="' + escapeXml(alt.id) + '">' + escapeXml(alt.text) + "</description>" : "";
    qrSvg += '<rect width="100%" height="100%" fill="white" cx="0" cy="0"/>';
    qrSvg += '<path d="';
    for (r = 0; r < _this.getModuleCount(); r += 1) {
      mr = r * cellSize + margin;
      for (c = 0; c < _this.getModuleCount(); c += 1) {
        if (_this.isDark(r, c)) {
          mc = c * cellSize + margin;
          qrSvg += "M" + mc + "," + mr + rect;
        }
      }
    }
    qrSvg += '" stroke="transparent" fill="black"/>';
    qrSvg += "</svg>";
    return qrSvg;
  };
  _this.createDataURL = function(cellSize, margin) {
    cellSize = cellSize || 2;
    margin = typeof margin == "undefined" ? cellSize * 4 : margin;
    const size = _this.getModuleCount() * cellSize + margin * 2;
    const min = margin;
    const max = size - margin;
    return createDataURL(size, size, function(x, y) {
      if (min <= x && x < max && min <= y && y < max) {
        const c = Math.floor((x - min) / cellSize);
        const r = Math.floor((y - min) / cellSize);
        return _this.isDark(r, c) ? 0 : 1;
      } else {
        return 1;
      }
    });
  };
  _this.createImgTag = function(cellSize, margin, alt) {
    cellSize = cellSize || 2;
    margin = typeof margin == "undefined" ? cellSize * 4 : margin;
    const size = _this.getModuleCount() * cellSize + margin * 2;
    let img = "";
    img += "<img";
    img += ' src="';
    img += _this.createDataURL(cellSize, margin);
    img += '"';
    img += ' width="';
    img += size;
    img += '"';
    img += ' height="';
    img += size;
    img += '"';
    if (alt) {
      img += ' alt="';
      img += escapeXml(alt);
      img += '"';
    }
    img += "/>";
    return img;
  };
  const escapeXml = function(s) {
    let escaped = "";
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charAt(i);
      switch (c) {
        case "<":
          escaped += "&lt;";
          break;
        case ">":
          escaped += "&gt;";
          break;
        case "&":
          escaped += "&amp;";
          break;
        case '"':
          escaped += "&quot;";
          break;
        default:
          escaped += c;
          break;
      }
    }
    return escaped;
  };
  const _createHalfASCII = function(margin) {
    const cellSize = 1;
    margin = typeof margin == "undefined" ? cellSize * 2 : margin;
    const size = _this.getModuleCount() * cellSize + margin * 2;
    const min = margin;
    const max = size - margin;
    let y, x, r1, r2, p;
    const blocks = {
      "\u2588\u2588": "\u2588",
      "\u2588 ": "\u2580",
      " \u2588": "\u2584",
      "  ": " "
    };
    const blocksLastLineNoMargin = {
      "\u2588\u2588": "\u2580",
      "\u2588 ": "\u2580",
      " \u2588": " ",
      "  ": " "
    };
    let ascii = "";
    for (y = 0; y < size; y += 2) {
      r1 = Math.floor((y - min) / cellSize);
      r2 = Math.floor((y + 1 - min) / cellSize);
      for (x = 0; x < size; x += 1) {
        p = "\u2588";
        if (min <= x && x < max && min <= y && y < max && _this.isDark(r1, Math.floor((x - min) / cellSize))) {
          p = " ";
        }
        if (min <= x && x < max && min <= y + 1 && y + 1 < max && _this.isDark(r2, Math.floor((x - min) / cellSize))) {
          p += " ";
        } else {
          p += "\u2588";
        }
        ascii += margin < 1 && y + 1 >= max ? blocksLastLineNoMargin[p] : blocks[p];
      }
      ascii += "\n";
    }
    if (size % 2 && margin > 0) {
      return ascii.substring(0, ascii.length - size - 1) + Array(size + 1).join("\u2580");
    }
    return ascii.substring(0, ascii.length - 1);
  };
  _this.createASCII = function(cellSize, margin) {
    cellSize = cellSize || 1;
    if (cellSize < 2) {
      return _createHalfASCII(margin);
    }
    cellSize -= 1;
    margin = typeof margin == "undefined" ? cellSize * 2 : margin;
    const size = _this.getModuleCount() * cellSize + margin * 2;
    const min = margin;
    const max = size - margin;
    let y, x, r, p;
    const white = Array(cellSize + 1).join("\u2588\u2588");
    const black = Array(cellSize + 1).join("  ");
    let ascii = "";
    let line = "";
    for (y = 0; y < size; y += 1) {
      r = Math.floor((y - min) / cellSize);
      line = "";
      for (x = 0; x < size; x += 1) {
        p = 1;
        if (min <= x && x < max && min <= y && y < max && _this.isDark(r, Math.floor((x - min) / cellSize))) {
          p = 0;
        }
        line += p ? white : black;
      }
      for (r = 0; r < cellSize; r += 1) {
        ascii += line + "\n";
      }
    }
    return ascii.substring(0, ascii.length - 1);
  };
  _this.renderTo2dContext = function(context, cellSize) {
    cellSize = cellSize || 2;
    const length = _this.getModuleCount();
    for (let row = 0; row < length; row++) {
      for (let col = 0; col < length; col++) {
        context.fillStyle = _this.isDark(row, col) ? "black" : "white";
        context.fillRect(col * cellSize, row * cellSize, cellSize, cellSize);
      }
    }
  };
  return _this;
};
qrcode.stringToBytes = function(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    bytes.push(c & 255);
  }
  return bytes;
};
qrcode.createStringToBytes = function(unicodeData, numChars) {
  const unicodeMap = function() {
    const bin = base64DecodeInputStream(unicodeData);
    const read = function() {
      const b = bin.read();
      if (b == -1) throw "eof";
      return b;
    };
    let count = 0;
    const unicodeMap2 = {};
    while (true) {
      const b0 = bin.read();
      if (b0 == -1) break;
      const b1 = read();
      const b2 = read();
      const b3 = read();
      const k = String.fromCharCode(b0 << 8 | b1);
      const v = b2 << 8 | b3;
      unicodeMap2[k] = v;
      count += 1;
    }
    if (count != numChars) {
      throw count + " != " + numChars;
    }
    return unicodeMap2;
  }();
  const unknownChar = "?".charCodeAt(0);
  return function(s) {
    const bytes = [];
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c < 128) {
        bytes.push(c);
      } else {
        const b = unicodeMap[s.charAt(i)];
        if (typeof b == "number") {
          if ((b & 255) == b) {
            bytes.push(b);
          } else {
            bytes.push(b >>> 8);
            bytes.push(b & 255);
          }
        } else {
          bytes.push(unknownChar);
        }
      }
    }
    return bytes;
  };
};
var QRMode = {
  MODE_NUMBER: 1 << 0,
  MODE_ALPHA_NUM: 1 << 1,
  MODE_8BIT_BYTE: 1 << 2,
  MODE_KANJI: 1 << 3
};
var QRErrorCorrectionLevel = {
  L: 1,
  M: 0,
  Q: 3,
  H: 2
};
var QRMaskPattern = {
  PATTERN000: 0,
  PATTERN001: 1,
  PATTERN010: 2,
  PATTERN011: 3,
  PATTERN100: 4,
  PATTERN101: 5,
  PATTERN110: 6,
  PATTERN111: 7
};
var QRUtil = function() {
  const PATTERN_POSITION_TABLE = [
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
    [6, 30, 54],
    [6, 32, 58],
    [6, 34, 62],
    [6, 26, 46, 66],
    [6, 26, 48, 70],
    [6, 26, 50, 74],
    [6, 30, 54, 78],
    [6, 30, 56, 82],
    [6, 30, 58, 86],
    [6, 34, 62, 90],
    [6, 28, 50, 72, 94],
    [6, 26, 50, 74, 98],
    [6, 30, 54, 78, 102],
    [6, 28, 54, 80, 106],
    [6, 32, 58, 84, 110],
    [6, 30, 58, 86, 114],
    [6, 34, 62, 90, 118],
    [6, 26, 50, 74, 98, 122],
    [6, 30, 54, 78, 102, 126],
    [6, 26, 52, 78, 104, 130],
    [6, 30, 56, 82, 108, 134],
    [6, 34, 60, 86, 112, 138],
    [6, 30, 58, 86, 114, 142],
    [6, 34, 62, 90, 118, 146],
    [6, 30, 54, 78, 102, 126, 150],
    [6, 24, 50, 76, 102, 128, 154],
    [6, 28, 54, 80, 106, 132, 158],
    [6, 32, 58, 84, 110, 136, 162],
    [6, 26, 54, 82, 110, 138, 166],
    [6, 30, 58, 86, 114, 142, 170]
  ];
  const G15 = 1 << 10 | 1 << 8 | 1 << 5 | 1 << 4 | 1 << 2 | 1 << 1 | 1 << 0;
  const G18 = 1 << 12 | 1 << 11 | 1 << 10 | 1 << 9 | 1 << 8 | 1 << 5 | 1 << 2 | 1 << 0;
  const G15_MASK = 1 << 14 | 1 << 12 | 1 << 10 | 1 << 4 | 1 << 1;
  const _this = {};
  const getBCHDigit = function(data) {
    let digit = 0;
    while (data != 0) {
      digit += 1;
      data >>>= 1;
    }
    return digit;
  };
  _this.getBCHTypeInfo = function(data) {
    let d = data << 10;
    while (getBCHDigit(d) - getBCHDigit(G15) >= 0) {
      d ^= G15 << getBCHDigit(d) - getBCHDigit(G15);
    }
    return (data << 10 | d) ^ G15_MASK;
  };
  _this.getBCHTypeNumber = function(data) {
    let d = data << 12;
    while (getBCHDigit(d) - getBCHDigit(G18) >= 0) {
      d ^= G18 << getBCHDigit(d) - getBCHDigit(G18);
    }
    return data << 12 | d;
  };
  _this.getPatternPosition = function(typeNumber) {
    return PATTERN_POSITION_TABLE[typeNumber - 1];
  };
  _this.getMaskFunction = function(maskPattern) {
    switch (maskPattern) {
      case QRMaskPattern.PATTERN000:
        return function(i, j) {
          return (i + j) % 2 == 0;
        };
      case QRMaskPattern.PATTERN001:
        return function(i, j) {
          return i % 2 == 0;
        };
      case QRMaskPattern.PATTERN010:
        return function(i, j) {
          return j % 3 == 0;
        };
      case QRMaskPattern.PATTERN011:
        return function(i, j) {
          return (i + j) % 3 == 0;
        };
      case QRMaskPattern.PATTERN100:
        return function(i, j) {
          return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 == 0;
        };
      case QRMaskPattern.PATTERN101:
        return function(i, j) {
          return i * j % 2 + i * j % 3 == 0;
        };
      case QRMaskPattern.PATTERN110:
        return function(i, j) {
          return (i * j % 2 + i * j % 3) % 2 == 0;
        };
      case QRMaskPattern.PATTERN111:
        return function(i, j) {
          return (i * j % 3 + (i + j) % 2) % 2 == 0;
        };
      default:
        throw "bad maskPattern:" + maskPattern;
    }
  };
  _this.getErrorCorrectPolynomial = function(errorCorrectLength) {
    let a = qrPolynomial([1], 0);
    for (let i = 0; i < errorCorrectLength; i += 1) {
      a = a.multiply(qrPolynomial([1, QRMath.gexp(i)], 0));
    }
    return a;
  };
  _this.getLengthInBits = function(mode, type) {
    if (1 <= type && type < 10) {
      switch (mode) {
        case QRMode.MODE_NUMBER:
          return 10;
        case QRMode.MODE_ALPHA_NUM:
          return 9;
        case QRMode.MODE_8BIT_BYTE:
          return 8;
        case QRMode.MODE_KANJI:
          return 8;
        default:
          throw "mode:" + mode;
      }
    } else if (type < 27) {
      switch (mode) {
        case QRMode.MODE_NUMBER:
          return 12;
        case QRMode.MODE_ALPHA_NUM:
          return 11;
        case QRMode.MODE_8BIT_BYTE:
          return 16;
        case QRMode.MODE_KANJI:
          return 10;
        default:
          throw "mode:" + mode;
      }
    } else if (type < 41) {
      switch (mode) {
        case QRMode.MODE_NUMBER:
          return 14;
        case QRMode.MODE_ALPHA_NUM:
          return 13;
        case QRMode.MODE_8BIT_BYTE:
          return 16;
        case QRMode.MODE_KANJI:
          return 12;
        default:
          throw "mode:" + mode;
      }
    } else {
      throw "type:" + type;
    }
  };
  _this.getLostPoint = function(qrcode3) {
    const moduleCount = qrcode3.getModuleCount();
    let lostPoint = 0;
    for (let row = 0; row < moduleCount; row += 1) {
      for (let col = 0; col < moduleCount; col += 1) {
        let sameCount = 0;
        const dark = qrcode3.isDark(row, col);
        for (let r = -1; r <= 1; r += 1) {
          if (row + r < 0 || moduleCount <= row + r) {
            continue;
          }
          for (let c = -1; c <= 1; c += 1) {
            if (col + c < 0 || moduleCount <= col + c) {
              continue;
            }
            if (r == 0 && c == 0) {
              continue;
            }
            if (dark == qrcode3.isDark(row + r, col + c)) {
              sameCount += 1;
            }
          }
        }
        if (sameCount > 5) {
          lostPoint += 3 + sameCount - 5;
        }
      }
    }
    ;
    for (let row = 0; row < moduleCount - 1; row += 1) {
      for (let col = 0; col < moduleCount - 1; col += 1) {
        let count = 0;
        if (qrcode3.isDark(row, col)) count += 1;
        if (qrcode3.isDark(row + 1, col)) count += 1;
        if (qrcode3.isDark(row, col + 1)) count += 1;
        if (qrcode3.isDark(row + 1, col + 1)) count += 1;
        if (count == 0 || count == 4) {
          lostPoint += 3;
        }
      }
    }
    for (let row = 0; row < moduleCount; row += 1) {
      for (let col = 0; col < moduleCount - 6; col += 1) {
        if (qrcode3.isDark(row, col) && !qrcode3.isDark(row, col + 1) && qrcode3.isDark(row, col + 2) && qrcode3.isDark(row, col + 3) && qrcode3.isDark(row, col + 4) && !qrcode3.isDark(row, col + 5) && qrcode3.isDark(row, col + 6)) {
          lostPoint += 40;
        }
      }
    }
    for (let col = 0; col < moduleCount; col += 1) {
      for (let row = 0; row < moduleCount - 6; row += 1) {
        if (qrcode3.isDark(row, col) && !qrcode3.isDark(row + 1, col) && qrcode3.isDark(row + 2, col) && qrcode3.isDark(row + 3, col) && qrcode3.isDark(row + 4, col) && !qrcode3.isDark(row + 5, col) && qrcode3.isDark(row + 6, col)) {
          lostPoint += 40;
        }
      }
    }
    let darkCount = 0;
    for (let col = 0; col < moduleCount; col += 1) {
      for (let row = 0; row < moduleCount; row += 1) {
        if (qrcode3.isDark(row, col)) {
          darkCount += 1;
        }
      }
    }
    const ratio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;
    lostPoint += ratio * 10;
    return lostPoint;
  };
  return _this;
}();
var QRMath = function() {
  const EXP_TABLE = new Array(256);
  const LOG_TABLE = new Array(256);
  for (let i = 0; i < 8; i += 1) {
    EXP_TABLE[i] = 1 << i;
  }
  for (let i = 8; i < 256; i += 1) {
    EXP_TABLE[i] = EXP_TABLE[i - 4] ^ EXP_TABLE[i - 5] ^ EXP_TABLE[i - 6] ^ EXP_TABLE[i - 8];
  }
  for (let i = 0; i < 255; i += 1) {
    LOG_TABLE[EXP_TABLE[i]] = i;
  }
  const _this = {};
  _this.glog = function(n) {
    if (n < 1) {
      throw "glog(" + n + ")";
    }
    return LOG_TABLE[n];
  };
  _this.gexp = function(n) {
    while (n < 0) {
      n += 255;
    }
    while (n >= 256) {
      n -= 255;
    }
    return EXP_TABLE[n];
  };
  return _this;
}();
var qrPolynomial = function(num, shift) {
  if (typeof num.length == "undefined") {
    throw num.length + "/" + shift;
  }
  const _num = function() {
    let offset = 0;
    while (offset < num.length && num[offset] == 0) {
      offset += 1;
    }
    const _num2 = new Array(num.length - offset + shift);
    for (let i = 0; i < num.length - offset; i += 1) {
      _num2[i] = num[i + offset];
    }
    return _num2;
  }();
  const _this = {};
  _this.getAt = function(index) {
    return _num[index];
  };
  _this.getLength = function() {
    return _num.length;
  };
  _this.multiply = function(e) {
    const num2 = new Array(_this.getLength() + e.getLength() - 1);
    for (let i = 0; i < _this.getLength(); i += 1) {
      for (let j = 0; j < e.getLength(); j += 1) {
        num2[i + j] ^= QRMath.gexp(QRMath.glog(_this.getAt(i)) + QRMath.glog(e.getAt(j)));
      }
    }
    return qrPolynomial(num2, 0);
  };
  _this.mod = function(e) {
    if (_this.getLength() - e.getLength() < 0) {
      return _this;
    }
    const ratio = QRMath.glog(_this.getAt(0)) - QRMath.glog(e.getAt(0));
    const num2 = new Array(_this.getLength());
    for (let i = 0; i < _this.getLength(); i += 1) {
      num2[i] = _this.getAt(i);
    }
    for (let i = 0; i < e.getLength(); i += 1) {
      num2[i] ^= QRMath.gexp(QRMath.glog(e.getAt(i)) + ratio);
    }
    return qrPolynomial(num2, 0).mod(e);
  };
  return _this;
};
var QRRSBlock = function() {
  const RS_BLOCK_TABLE = [
    // L
    // M
    // Q
    // H
    // 1
    [1, 26, 19],
    [1, 26, 16],
    [1, 26, 13],
    [1, 26, 9],
    // 2
    [1, 44, 34],
    [1, 44, 28],
    [1, 44, 22],
    [1, 44, 16],
    // 3
    [1, 70, 55],
    [1, 70, 44],
    [2, 35, 17],
    [2, 35, 13],
    // 4
    [1, 100, 80],
    [2, 50, 32],
    [2, 50, 24],
    [4, 25, 9],
    // 5
    [1, 134, 108],
    [2, 67, 43],
    [2, 33, 15, 2, 34, 16],
    [2, 33, 11, 2, 34, 12],
    // 6
    [2, 86, 68],
    [4, 43, 27],
    [4, 43, 19],
    [4, 43, 15],
    // 7
    [2, 98, 78],
    [4, 49, 31],
    [2, 32, 14, 4, 33, 15],
    [4, 39, 13, 1, 40, 14],
    // 8
    [2, 121, 97],
    [2, 60, 38, 2, 61, 39],
    [4, 40, 18, 2, 41, 19],
    [4, 40, 14, 2, 41, 15],
    // 9
    [2, 146, 116],
    [3, 58, 36, 2, 59, 37],
    [4, 36, 16, 4, 37, 17],
    [4, 36, 12, 4, 37, 13],
    // 10
    [2, 86, 68, 2, 87, 69],
    [4, 69, 43, 1, 70, 44],
    [6, 43, 19, 2, 44, 20],
    [6, 43, 15, 2, 44, 16],
    // 11
    [4, 101, 81],
    [1, 80, 50, 4, 81, 51],
    [4, 50, 22, 4, 51, 23],
    [3, 36, 12, 8, 37, 13],
    // 12
    [2, 116, 92, 2, 117, 93],
    [6, 58, 36, 2, 59, 37],
    [4, 46, 20, 6, 47, 21],
    [7, 42, 14, 4, 43, 15],
    // 13
    [4, 133, 107],
    [8, 59, 37, 1, 60, 38],
    [8, 44, 20, 4, 45, 21],
    [12, 33, 11, 4, 34, 12],
    // 14
    [3, 145, 115, 1, 146, 116],
    [4, 64, 40, 5, 65, 41],
    [11, 36, 16, 5, 37, 17],
    [11, 36, 12, 5, 37, 13],
    // 15
    [5, 109, 87, 1, 110, 88],
    [5, 65, 41, 5, 66, 42],
    [5, 54, 24, 7, 55, 25],
    [11, 36, 12, 7, 37, 13],
    // 16
    [5, 122, 98, 1, 123, 99],
    [7, 73, 45, 3, 74, 46],
    [15, 43, 19, 2, 44, 20],
    [3, 45, 15, 13, 46, 16],
    // 17
    [1, 135, 107, 5, 136, 108],
    [10, 74, 46, 1, 75, 47],
    [1, 50, 22, 15, 51, 23],
    [2, 42, 14, 17, 43, 15],
    // 18
    [5, 150, 120, 1, 151, 121],
    [9, 69, 43, 4, 70, 44],
    [17, 50, 22, 1, 51, 23],
    [2, 42, 14, 19, 43, 15],
    // 19
    [3, 141, 113, 4, 142, 114],
    [3, 70, 44, 11, 71, 45],
    [17, 47, 21, 4, 48, 22],
    [9, 39, 13, 16, 40, 14],
    // 20
    [3, 135, 107, 5, 136, 108],
    [3, 67, 41, 13, 68, 42],
    [15, 54, 24, 5, 55, 25],
    [15, 43, 15, 10, 44, 16],
    // 21
    [4, 144, 116, 4, 145, 117],
    [17, 68, 42],
    [17, 50, 22, 6, 51, 23],
    [19, 46, 16, 6, 47, 17],
    // 22
    [2, 139, 111, 7, 140, 112],
    [17, 74, 46],
    [7, 54, 24, 16, 55, 25],
    [34, 37, 13],
    // 23
    [4, 151, 121, 5, 152, 122],
    [4, 75, 47, 14, 76, 48],
    [11, 54, 24, 14, 55, 25],
    [16, 45, 15, 14, 46, 16],
    // 24
    [6, 147, 117, 4, 148, 118],
    [6, 73, 45, 14, 74, 46],
    [11, 54, 24, 16, 55, 25],
    [30, 46, 16, 2, 47, 17],
    // 25
    [8, 132, 106, 4, 133, 107],
    [8, 75, 47, 13, 76, 48],
    [7, 54, 24, 22, 55, 25],
    [22, 45, 15, 13, 46, 16],
    // 26
    [10, 142, 114, 2, 143, 115],
    [19, 74, 46, 4, 75, 47],
    [28, 50, 22, 6, 51, 23],
    [33, 46, 16, 4, 47, 17],
    // 27
    [8, 152, 122, 4, 153, 123],
    [22, 73, 45, 3, 74, 46],
    [8, 53, 23, 26, 54, 24],
    [12, 45, 15, 28, 46, 16],
    // 28
    [3, 147, 117, 10, 148, 118],
    [3, 73, 45, 23, 74, 46],
    [4, 54, 24, 31, 55, 25],
    [11, 45, 15, 31, 46, 16],
    // 29
    [7, 146, 116, 7, 147, 117],
    [21, 73, 45, 7, 74, 46],
    [1, 53, 23, 37, 54, 24],
    [19, 45, 15, 26, 46, 16],
    // 30
    [5, 145, 115, 10, 146, 116],
    [19, 75, 47, 10, 76, 48],
    [15, 54, 24, 25, 55, 25],
    [23, 45, 15, 25, 46, 16],
    // 31
    [13, 145, 115, 3, 146, 116],
    [2, 74, 46, 29, 75, 47],
    [42, 54, 24, 1, 55, 25],
    [23, 45, 15, 28, 46, 16],
    // 32
    [17, 145, 115],
    [10, 74, 46, 23, 75, 47],
    [10, 54, 24, 35, 55, 25],
    [19, 45, 15, 35, 46, 16],
    // 33
    [17, 145, 115, 1, 146, 116],
    [14, 74, 46, 21, 75, 47],
    [29, 54, 24, 19, 55, 25],
    [11, 45, 15, 46, 46, 16],
    // 34
    [13, 145, 115, 6, 146, 116],
    [14, 74, 46, 23, 75, 47],
    [44, 54, 24, 7, 55, 25],
    [59, 46, 16, 1, 47, 17],
    // 35
    [12, 151, 121, 7, 152, 122],
    [12, 75, 47, 26, 76, 48],
    [39, 54, 24, 14, 55, 25],
    [22, 45, 15, 41, 46, 16],
    // 36
    [6, 151, 121, 14, 152, 122],
    [6, 75, 47, 34, 76, 48],
    [46, 54, 24, 10, 55, 25],
    [2, 45, 15, 64, 46, 16],
    // 37
    [17, 152, 122, 4, 153, 123],
    [29, 74, 46, 14, 75, 47],
    [49, 54, 24, 10, 55, 25],
    [24, 45, 15, 46, 46, 16],
    // 38
    [4, 152, 122, 18, 153, 123],
    [13, 74, 46, 32, 75, 47],
    [48, 54, 24, 14, 55, 25],
    [42, 45, 15, 32, 46, 16],
    // 39
    [20, 147, 117, 4, 148, 118],
    [40, 75, 47, 7, 76, 48],
    [43, 54, 24, 22, 55, 25],
    [10, 45, 15, 67, 46, 16],
    // 40
    [19, 148, 118, 6, 149, 119],
    [18, 75, 47, 31, 76, 48],
    [34, 54, 24, 34, 55, 25],
    [20, 45, 15, 61, 46, 16]
  ];
  const qrRSBlock = function(totalCount, dataCount) {
    const _this2 = {};
    _this2.totalCount = totalCount;
    _this2.dataCount = dataCount;
    return _this2;
  };
  const _this = {};
  const getRsBlockTable = function(typeNumber, errorCorrectionLevel) {
    switch (errorCorrectionLevel) {
      case QRErrorCorrectionLevel.L:
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 0];
      case QRErrorCorrectionLevel.M:
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 1];
      case QRErrorCorrectionLevel.Q:
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 2];
      case QRErrorCorrectionLevel.H:
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 3];
      default:
        return void 0;
    }
  };
  _this.getRSBlocks = function(typeNumber, errorCorrectionLevel) {
    const rsBlock = getRsBlockTable(typeNumber, errorCorrectionLevel);
    if (typeof rsBlock == "undefined") {
      throw "bad rs block @ typeNumber:" + typeNumber + "/errorCorrectionLevel:" + errorCorrectionLevel;
    }
    const length = rsBlock.length / 3;
    const list = [];
    for (let i = 0; i < length; i += 1) {
      const count = rsBlock[i * 3 + 0];
      const totalCount = rsBlock[i * 3 + 1];
      const dataCount = rsBlock[i * 3 + 2];
      for (let j = 0; j < count; j += 1) {
        list.push(qrRSBlock(totalCount, dataCount));
      }
    }
    return list;
  };
  return _this;
}();
var qrBitBuffer = function() {
  const _buffer = [];
  let _length = 0;
  const _this = {};
  _this.getBuffer = function() {
    return _buffer;
  };
  _this.getAt = function(index) {
    const bufIndex = Math.floor(index / 8);
    return (_buffer[bufIndex] >>> 7 - index % 8 & 1) == 1;
  };
  _this.put = function(num, length) {
    for (let i = 0; i < length; i += 1) {
      _this.putBit((num >>> length - i - 1 & 1) == 1);
    }
  };
  _this.getLengthInBits = function() {
    return _length;
  };
  _this.putBit = function(bit) {
    const bufIndex = Math.floor(_length / 8);
    if (_buffer.length <= bufIndex) {
      _buffer.push(0);
    }
    if (bit) {
      _buffer[bufIndex] |= 128 >>> _length % 8;
    }
    _length += 1;
  };
  return _this;
};
var qrNumber = function(data) {
  const _mode = QRMode.MODE_NUMBER;
  const _data = data;
  const _this = {};
  _this.getMode = function() {
    return _mode;
  };
  _this.getLength = function(buffer) {
    return _data.length;
  };
  _this.write = function(buffer) {
    const data2 = _data;
    let i = 0;
    while (i + 2 < data2.length) {
      buffer.put(strToNum(data2.substring(i, i + 3)), 10);
      i += 3;
    }
    if (i < data2.length) {
      if (data2.length - i == 1) {
        buffer.put(strToNum(data2.substring(i, i + 1)), 4);
      } else if (data2.length - i == 2) {
        buffer.put(strToNum(data2.substring(i, i + 2)), 7);
      }
    }
  };
  const strToNum = function(s) {
    let num = 0;
    for (let i = 0; i < s.length; i += 1) {
      num = num * 10 + chatToNum(s.charAt(i));
    }
    return num;
  };
  const chatToNum = function(c) {
    if ("0" <= c && c <= "9") {
      return c.charCodeAt(0) - "0".charCodeAt(0);
    }
    throw "illegal char :" + c;
  };
  return _this;
};
var qrAlphaNum = function(data) {
  const _mode = QRMode.MODE_ALPHA_NUM;
  const _data = data;
  const _this = {};
  _this.getMode = function() {
    return _mode;
  };
  _this.getLength = function(buffer) {
    return _data.length;
  };
  _this.write = function(buffer) {
    const s = _data;
    let i = 0;
    while (i + 1 < s.length) {
      buffer.put(
        getCode(s.charAt(i)) * 45 + getCode(s.charAt(i + 1)),
        11
      );
      i += 2;
    }
    if (i < s.length) {
      buffer.put(getCode(s.charAt(i)), 6);
    }
  };
  const getCode = function(c) {
    if ("0" <= c && c <= "9") {
      return c.charCodeAt(0) - "0".charCodeAt(0);
    } else if ("A" <= c && c <= "Z") {
      return c.charCodeAt(0) - "A".charCodeAt(0) + 10;
    } else {
      switch (c) {
        case " ":
          return 36;
        case "$":
          return 37;
        case "%":
          return 38;
        case "*":
          return 39;
        case "+":
          return 40;
        case "-":
          return 41;
        case ".":
          return 42;
        case "/":
          return 43;
        case ":":
          return 44;
        default:
          throw "illegal char :" + c;
      }
    }
  };
  return _this;
};
var qr8BitByte = function(data) {
  const _mode = QRMode.MODE_8BIT_BYTE;
  const _data = data;
  const _bytes = qrcode.stringToBytes(data);
  const _this = {};
  _this.getMode = function() {
    return _mode;
  };
  _this.getLength = function(buffer) {
    return _bytes.length;
  };
  _this.write = function(buffer) {
    for (let i = 0; i < _bytes.length; i += 1) {
      buffer.put(_bytes[i], 8);
    }
  };
  return _this;
};
var qrKanji = function(data) {
  const _mode = QRMode.MODE_KANJI;
  const _data = data;
  const stringToBytes2 = qrcode.stringToBytes;
  !function(c, code) {
    const test = stringToBytes2(c);
    if (test.length != 2 || (test[0] << 8 | test[1]) != code) {
      throw "sjis not supported.";
    }
  }("\u53CB", 38726);
  const _bytes = stringToBytes2(data);
  const _this = {};
  _this.getMode = function() {
    return _mode;
  };
  _this.getLength = function(buffer) {
    return ~~(_bytes.length / 2);
  };
  _this.write = function(buffer) {
    const data2 = _bytes;
    let i = 0;
    while (i + 1 < data2.length) {
      let c = (255 & data2[i]) << 8 | 255 & data2[i + 1];
      if (33088 <= c && c <= 40956) {
        c -= 33088;
      } else if (57408 <= c && c <= 60351) {
        c -= 49472;
      } else {
        throw "illegal char at " + (i + 1) + "/" + c;
      }
      c = (c >>> 8 & 255) * 192 + (c & 255);
      buffer.put(c, 13);
      i += 2;
    }
    if (i < data2.length) {
      throw "illegal char at " + (i + 1);
    }
  };
  return _this;
};
var byteArrayOutputStream = function() {
  const _bytes = [];
  const _this = {};
  _this.writeByte = function(b) {
    _bytes.push(b & 255);
  };
  _this.writeShort = function(i) {
    _this.writeByte(i);
    _this.writeByte(i >>> 8);
  };
  _this.writeBytes = function(b, off, len) {
    off = off || 0;
    len = len || b.length;
    for (let i = 0; i < len; i += 1) {
      _this.writeByte(b[i + off]);
    }
  };
  _this.writeString = function(s) {
    for (let i = 0; i < s.length; i += 1) {
      _this.writeByte(s.charCodeAt(i));
    }
  };
  _this.toByteArray = function() {
    return _bytes;
  };
  _this.toString = function() {
    let s = "";
    s += "[";
    for (let i = 0; i < _bytes.length; i += 1) {
      if (i > 0) {
        s += ",";
      }
      s += _bytes[i];
    }
    s += "]";
    return s;
  };
  return _this;
};
var base64EncodeOutputStream = function() {
  let _buffer = 0;
  let _buflen = 0;
  let _length = 0;
  let _base64 = "";
  const _this = {};
  const writeEncoded = function(b) {
    _base64 += String.fromCharCode(encode(b & 63));
  };
  const encode = function(n) {
    if (n < 0) {
      throw "n:" + n;
    } else if (n < 26) {
      return 65 + n;
    } else if (n < 52) {
      return 97 + (n - 26);
    } else if (n < 62) {
      return 48 + (n - 52);
    } else if (n == 62) {
      return 43;
    } else if (n == 63) {
      return 47;
    } else {
      throw "n:" + n;
    }
  };
  _this.writeByte = function(n) {
    _buffer = _buffer << 8 | n & 255;
    _buflen += 8;
    _length += 1;
    while (_buflen >= 6) {
      writeEncoded(_buffer >>> _buflen - 6);
      _buflen -= 6;
    }
  };
  _this.flush = function() {
    if (_buflen > 0) {
      writeEncoded(_buffer << 6 - _buflen);
      _buffer = 0;
      _buflen = 0;
    }
    if (_length % 3 != 0) {
      const padlen = 3 - _length % 3;
      for (let i = 0; i < padlen; i += 1) {
        _base64 += "=";
      }
    }
  };
  _this.toString = function() {
    return _base64;
  };
  return _this;
};
var base64DecodeInputStream = function(str) {
  const _str = str;
  let _pos = 0;
  let _buffer = 0;
  let _buflen = 0;
  const _this = {};
  _this.read = function() {
    while (_buflen < 8) {
      if (_pos >= _str.length) {
        if (_buflen == 0) {
          return -1;
        }
        throw "unexpected end of file./" + _buflen;
      }
      const c = _str.charAt(_pos);
      _pos += 1;
      if (c == "=") {
        _buflen = 0;
        return -1;
      } else if (c.match(/^\s$/)) {
        continue;
      }
      _buffer = _buffer << 6 | decode(c.charCodeAt(0));
      _buflen += 6;
    }
    const n = _buffer >>> _buflen - 8 & 255;
    _buflen -= 8;
    return n;
  };
  const decode = function(c) {
    if (65 <= c && c <= 90) {
      return c - 65;
    } else if (97 <= c && c <= 122) {
      return c - 97 + 26;
    } else if (48 <= c && c <= 57) {
      return c - 48 + 52;
    } else if (c == 43) {
      return 62;
    } else if (c == 47) {
      return 63;
    } else {
      throw "c:" + c;
    }
  };
  return _this;
};
var gifImage = function(width, height) {
  const _width = width;
  const _height = height;
  const _data = new Array(width * height);
  const _this = {};
  _this.setPixel = function(x, y, pixel) {
    _data[y * _width + x] = pixel;
  };
  _this.write = function(out) {
    out.writeString("GIF87a");
    out.writeShort(_width);
    out.writeShort(_height);
    out.writeByte(128);
    out.writeByte(0);
    out.writeByte(0);
    out.writeByte(0);
    out.writeByte(0);
    out.writeByte(0);
    out.writeByte(255);
    out.writeByte(255);
    out.writeByte(255);
    out.writeString(",");
    out.writeShort(0);
    out.writeShort(0);
    out.writeShort(_width);
    out.writeShort(_height);
    out.writeByte(0);
    const lzwMinCodeSize = 2;
    const raster = getLZWRaster(lzwMinCodeSize);
    out.writeByte(lzwMinCodeSize);
    let offset = 0;
    while (raster.length - offset > 255) {
      out.writeByte(255);
      out.writeBytes(raster, offset, 255);
      offset += 255;
    }
    out.writeByte(raster.length - offset);
    out.writeBytes(raster, offset, raster.length - offset);
    out.writeByte(0);
    out.writeString(";");
  };
  const bitOutputStream = function(out) {
    const _out = out;
    let _bitLength = 0;
    let _bitBuffer = 0;
    const _this2 = {};
    _this2.write = function(data, length) {
      if (data >>> length != 0) {
        throw "length over";
      }
      while (_bitLength + length >= 8) {
        _out.writeByte(255 & (data << _bitLength | _bitBuffer));
        length -= 8 - _bitLength;
        data >>>= 8 - _bitLength;
        _bitBuffer = 0;
        _bitLength = 0;
      }
      _bitBuffer = data << _bitLength | _bitBuffer;
      _bitLength = _bitLength + length;
    };
    _this2.flush = function() {
      if (_bitLength > 0) {
        _out.writeByte(_bitBuffer);
      }
    };
    return _this2;
  };
  const getLZWRaster = function(lzwMinCodeSize) {
    const clearCode = 1 << lzwMinCodeSize;
    const endCode = (1 << lzwMinCodeSize) + 1;
    let bitLength = lzwMinCodeSize + 1;
    const table = lzwTable();
    for (let i = 0; i < clearCode; i += 1) {
      table.add(String.fromCharCode(i));
    }
    table.add(String.fromCharCode(clearCode));
    table.add(String.fromCharCode(endCode));
    const byteOut = byteArrayOutputStream();
    const bitOut = bitOutputStream(byteOut);
    bitOut.write(clearCode, bitLength);
    let dataIndex = 0;
    let s = String.fromCharCode(_data[dataIndex]);
    dataIndex += 1;
    while (dataIndex < _data.length) {
      const c = String.fromCharCode(_data[dataIndex]);
      dataIndex += 1;
      if (table.contains(s + c)) {
        s = s + c;
      } else {
        bitOut.write(table.indexOf(s), bitLength);
        if (table.size() < 4095) {
          if (table.size() == 1 << bitLength) {
            bitLength += 1;
          }
          table.add(s + c);
        }
        s = c;
      }
    }
    bitOut.write(table.indexOf(s), bitLength);
    bitOut.write(endCode, bitLength);
    bitOut.flush();
    return byteOut.toByteArray();
  };
  const lzwTable = function() {
    const _map = {};
    let _size = 0;
    const _this2 = {};
    _this2.add = function(key) {
      if (_this2.contains(key)) {
        throw "dup key:" + key;
      }
      _map[key] = _size;
      _size += 1;
    };
    _this2.size = function() {
      return _size;
    };
    _this2.indexOf = function(key) {
      return _map[key];
    };
    _this2.contains = function(key) {
      return typeof _map[key] != "undefined";
    };
    return _this2;
  };
  return _this;
};
var createDataURL = function(width, height, getPixel) {
  const gif = gifImage(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      gif.setPixel(x, y, getPixel(x, y));
    }
  }
  const b = byteArrayOutputStream();
  gif.write(b);
  const base64 = base64EncodeOutputStream();
  const bytes = b.toByteArray();
  for (let i = 0; i < bytes.length; i += 1) {
    base64.writeByte(bytes[i]);
  }
  base64.flush();
  return "data:image/gif;base64," + base64;
};
var qrcode_default = qrcode;
var stringToBytes = qrcode.stringToBytes;

// src/settings.ts
var _a;
var qrcode2 = (_a = qrcode_default) != null ? _a : qrcode_exports;
var SetupQrModal = class extends import_obsidian4.Modal {
  constructor(app, code) {
    super(app);
    this.code = code;
  }
  onOpen() {
    this.titleEl.setText("E2EE Sync: connection setup");
    this.contentEl.createEl("p", {
      text: "Scan this QR code or copy the setup string to another device (excludes your E2EE password).",
      cls: "setting-item-description"
    });
    const qr = qrcode2(0, "M");
    qr.addData(this.code);
    qr.make();
    const count = qr.getModuleCount();
    const pad = 2;
    const size = count + pad * 2;
    const wrap = this.contentEl.createDiv({ cls: "e2ee-qr-wrap" });
    const svg = createSvg("svg");
    svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
    svg.setAttribute("width", "220");
    svg.setAttribute("height", "220");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Connection setup QR code");
    const bg = createSvg("rect");
    bg.setAttribute("width", String(size));
    bg.setAttribute("height", String(size));
    bg.setAttribute("fill", "#ffffff");
    svg.appendChild(bg);
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (!qr.isDark(r, c)) continue;
        const rect = createSvg("rect");
        rect.setAttribute("x", String(c + pad));
        rect.setAttribute("y", String(r + pad));
        rect.setAttribute("width", "1");
        rect.setAttribute("height", "1");
        rect.setAttribute("fill", "#000000");
        svg.appendChild(rect);
      }
    }
    wrap.appendChild(svg);
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    const closeBtn = row.createEl("button", { text: "Close" });
    const copyBtn = row.createEl("button", { text: "Copy code", cls: "mod-cta" });
    closeBtn.onclick = () => this.close();
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(this.code);
        new import_obsidian4.Notice("E2EE Sync: setup code copied to clipboard.", 3500);
      } catch (error) {
        new import_obsidian4.Notice(`E2EE Sync: copy failed \u2014 ${errorMessage(error)}`, 6e3);
      }
    };
  }
};
var ImportSetupModal = class extends import_obsidian4.Modal {
  constructor(app, onImport) {
    super(app);
    this.onImport = onImport;
  }
  onOpen() {
    this.titleEl.setText("E2EE Sync: import connection setup");
    this.contentEl.createEl("p", {
      text: 'Paste the "e2ee-sync-v1:..." setup code copied from another device. You will still enter your E2EE password separately.'
    });
    const input = this.contentEl.createEl("textarea", {
      cls: "e2ee-setup-textarea",
      attr: { rows: "3", placeholder: "e2ee-sync-v1:..." }
    });
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    const cancel = row.createEl("button", { text: "Cancel" });
    const apply = row.createEl("button", { text: "Import", cls: "mod-cta" });
    cancel.onclick = () => this.close();
    apply.onclick = async () => {
      try {
        await this.onImport(input.value);
        this.close();
      } catch (error) {
        new import_obsidian4.Notice(`E2EE Sync: ${errorMessage(error)}`, 6e3);
      }
    };
    window.setTimeout(() => input.focus(), 50);
  }
};
var INTRO_TEXT = "Files are encrypted on this device before upload; file paths, sizes, and timestamps remain visible to the server.";
var E2eeSyncSettingTab = class extends import_obsidian4.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.isTestingConnection = false;
    this.testConnBtn = null;
    this.syncNowBtn = null;
    this.verifyBtn = null;
    this.restoreBtn = null;
    this.pendingSave = Promise.resolve();
  }
  enqueueSave(task) {
    this.pendingSave = this.pendingSave.then(task, task);
  }
  getSettingDefinitions() {
    return [
      {
        type: "group",
        heading: "Connection & Sync",
        items: [
          { name: "End-to-end encryption", desc: INTRO_TEXT },
          {
            name: "Server URL",
            desc: "Base URL of your sync server (HTTPS required for remote hosts).",
            control: {
              type: "text",
              key: "serverUrl",
              placeholder: "https://sync.example.com",
              validate: (value) => {
                var _a2;
                return (_a2 = validateServerUrl(String(value))) != null ? _a2 : void 0;
              }
            }
          },
          {
            name: "API token",
            desc: "Bearer token configured on your server.",
            render: (setting) => {
              this.renderSecretInput(setting, {
                key: "apiToken",
                placeholder: "Paste API token",
                value: this.plugin.settings.apiToken
              });
            }
          },
          {
            name: "E2EE password",
            desc: "Never sent to the server. All devices must use the same password; changing it re-encrypts remote files.",
            render: (setting) => {
              this.renderSecretInput(setting, {
                key: "encryptionPassword",
                placeholder: "Enter E2EE password",
                value: this.plugin.effectivePassword
              });
            }
          },
          {
            name: "Auto-sync interval (minutes)",
            desc: "Sync automatically every N minutes (1\u20131440). Set 0 to disable.",
            control: {
              type: "number",
              key: "autoSyncMinutes",
              min: 0,
              max: 1440,
              validate: (value) => {
                const n = Number(value);
                if (!Number.isInteger(n) || n < 0 || n > 1440) {
                  return "Enter an integer between 0 and 1440.";
                }
                return void 0;
              }
            }
          },
          {
            name: "Actions",
            desc: "Verify your server connection or start a sync now.",
            render: (setting) => {
              setting.addButton((btn) => {
                btn.setButtonText("Test connection").onClick(() => {
                  void this.runConnectionTest();
                });
                this.testConnBtn = btn.buttonEl;
              });
              setting.addButton((btn) => {
                btn.setButtonText("Sync now").setCta().onClick(() => {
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
            }
          }
        ]
      },
      {
        type: "page",
        name: "Advanced",
        desc: "Session password, Wi-Fi only, ignore patterns, auto-merge, and hidden config sync.",
        items: [
          {
            type: "group",
            heading: "Security & Network",
            items: [
              {
                name: "Keep E2EE password on this device",
                desc: "When off, the password stays in memory only and is asked again after each restart.",
                control: {
                  type: "toggle",
                  key: "rememberEncryptionPassword"
                }
              },
              {
                name: "Sync only on Wi-Fi",
                desc: "Skip automatic syncs on metered connections (supported on Android; manual syncs always run).",
                control: {
                  type: "toggle",
                  key: "wifiOnly"
                }
              }
            ]
          },
          {
            type: "group",
            heading: "Exclusions & Conflicts",
            items: [
              {
                name: "Ignore patterns",
                desc: "One glob per line (merged with .syncignore). Ignored paths never sync or delete.",
                control: {
                  type: "textarea",
                  key: "ignorePatterns",
                  placeholder: "private/\n*.bak"
                }
              },
              {
                name: "Auto-merge Markdown conflicts",
                desc: "Experimental: merges non-overlapping edits automatically (stores last synced note text in plugin data).",
                control: {
                  type: "toggle",
                  key: "enableMarkdownAutoMerge"
                }
              },
              {
                name: "Conflicts & exclusions",
                desc: `Unmerged conflicts keep both copies. The ${this.app.vault.configDir}/ and .trash/ folders are excluded unless enabled below.`
              }
            ]
          },
          {
            type: "group",
            heading: "Hidden Configuration Sync (experimental)",
            items: [
              {
                name: "Sync hidden configuration",
                desc: `Sync selected settings, themes, and plugins from ${this.app.vault.configDir}/.`,
                control: {
                  type: "toggle",
                  key: "configSync.enabled"
                }
              }
            ]
          },
          {
            type: "group",
            heading: "Synced configuration items",
            visible: () => this.plugin.settings.configSync.enabled,
            items: [
              {
                name: "appearance.json",
                desc: "Theme selection and appearance settings.",
                control: { type: "toggle", key: "configSync.appearance" }
              },
              {
                name: "app.json",
                desc: "Core app settings.",
                control: { type: "toggle", key: "configSync.app" }
              },
              {
                name: "hotkeys.json",
                desc: "Custom keyboard shortcuts.",
                control: { type: "toggle", key: "configSync.hotkeys" }
              },
              {
                name: "snippets/",
                desc: "CSS snippets.",
                control: { type: "toggle", key: "configSync.snippets" }
              },
              {
                name: "themes/",
                desc: "Installed themes.",
                control: { type: "toggle", key: "configSync.themes" }
              },
              {
                name: "Plugin code",
                desc: "Installed plugin bundles (main.js, manifest.json, styles.css).",
                control: { type: "toggle", key: "configSync.pluginCode" }
              },
              {
                name: "Plugin data (plugins/<id>/data.json)",
                desc: "Caution: may contain device-local tokens or secrets. Off by default.",
                control: { type: "toggle", key: "configSync.pluginData" }
              },
              {
                name: "workspace.json",
                desc: "Caution: open tabs and layout are per-device. Off by default.",
                control: { type: "toggle", key: "configSync.workspace" }
              }
            ]
          },
          {
            type: "group",
            heading: "Device Onboarding & Recovery",
            items: [
              {
                name: "Connection setup",
                desc: "Copy Server URL and API token to another device (excludes your E2EE password).",
                render: (setting) => {
                  setting.addButton((btn) => {
                    btn.setButtonText("Copy setup").onClick(() => {
                      void this.copySetupCode();
                    });
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText("Import setup").onClick(() => {
                      new ImportSetupModal(this.app, (raw) => this.importSetupCode(raw)).open();
                    });
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText("Setup wizard").onClick(() => {
                      this.plugin.openOnboardingWizard();
                    });
                  });
                }
              },
              {
                name: "Maintenance",
                desc: "Check remote file hashes/decryption or re-download everything from the server.",
                render: (setting) => {
                  setting.addButton((btn) => {
                    btn.setButtonText("Verify integrity").onClick(() => {
                      void this.plugin.runIntegrityCheck();
                    });
                    this.verifyBtn = btn.buttonEl;
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText("Restore from server").onClick(() => {
                      void this.plugin.runRestoreFromServer();
                    });
                    this.restoreBtn = btn.buttonEl;
                  });
                  setting.addButton((btn) => {
                    btn.setButtonText("Conflict copies").onClick(() => {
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
                }
              },
              {
                name: "Recent sync activity",
                desc: "Latest sync outcomes for this session.",
                render: (setting) => {
                  const box = setting.settingEl.createDiv({ cls: "e2ee-sync-log" });
                  const renderLog = () => {
                    box.empty();
                    const entries = this.plugin.getSyncLog();
                    if (entries.length === 0) {
                      box.createDiv({ text: "No sync activity recorded yet.", cls: "e2ee-sync-log-row" });
                      return;
                    }
                    for (const entry of entries) {
                      box.createDiv({
                        text: `[${entry.time}] ${entry.status}: ${entry.summary}`,
                        cls: "e2ee-sync-log-row"
                      });
                    }
                  };
                  renderLog();
                  const unsub = this.plugin.onStatusChange(renderLog);
                  return unsub;
                }
              }
            ]
          }
        ]
      }
    ];
  }
  async copySetupCode() {
    await this.pendingSave;
    const url = this.plugin.settings.serverUrl.trim();
    const token = this.plugin.effectiveApiToken;
    if (!url || !token) {
      new import_obsidian4.Notice("E2EE Sync: enter Server URL and API token first.", 5e3);
      return;
    }
    const urlProblem = validateServerUrl(url);
    if (urlProblem) {
      new import_obsidian4.Notice(`E2EE Sync: ${urlProblem}`, 6e3);
      return;
    }
    try {
      const code = encodeConnectionProfile({ serverUrl: url, apiToken: token });
      await navigator.clipboard.writeText(code).catch(() => {
      });
      new SetupQrModal(this.app, code).open();
    } catch (error) {
      new import_obsidian4.Notice(`E2EE Sync: could not generate setup code \u2014 ${errorMessage(error)}`, 6e3);
    }
  }
  async importSetupCode(raw) {
    const profile = decodeConnectionProfile(raw);
    this.plugin.settings.serverUrl = profile.serverUrl;
    this.plugin.settings.apiToken = profile.apiToken;
    await this.plugin.saveSettings();
    this.update();
    this.refreshActionButtons();
    new import_obsidian4.Notice("E2EE Sync: connection setup imported. Enter your E2EE password if needed.", 4500);
  }
  renderSecretInput(setting, opts) {
    let inputEl = null;
    setting.addText((text) => {
      inputEl = text.inputEl;
      inputEl.type = "password";
      inputEl.setAttribute("autocapitalize", "off");
      inputEl.setAttribute("autocorrect", "off");
      inputEl.setAttribute("autocomplete", "off");
      inputEl.spellcheck = false;
      text.setPlaceholder(opts.placeholder).setValue(opts.value);
      inputEl.addEventListener("change", () => {
        this.enqueueSave(() => this.setControlValue(opts.key, text.getValue()));
      });
    });
    setting.addExtraButton((btn) => {
      btn.setIcon("eye").setTooltip("Show value").onClick(() => {
        if (!inputEl) return;
        const hidden = inputEl.type === "password";
        inputEl.type = hidden ? "text" : "password";
        btn.setIcon(hidden ? "eye-off" : "eye");
        btn.setTooltip(hidden ? "Hide value" : "Show value");
      });
    });
  }
  refreshActionButtons() {
    const s = this.plugin.settings;
    const hasUrl = Boolean(s.serverUrl.trim());
    const urlProblem = hasUrl ? validateServerUrl(s.serverUrl) : null;
    const hasToken = Boolean(this.plugin.effectiveApiToken);
    const hasPassword = Boolean(this.plugin.effectivePassword);
    if (this.testConnBtn) {
      this.testConnBtn.classList.toggle("e2ee-btn-loading", this.isTestingConnection);
      if (this.isTestingConnection) {
        this.testConnBtn.disabled = true;
        this.testConnBtn.textContent = "Testing\u2026";
        this.testConnBtn.setAttribute("aria-label", "Testing server connection\u2026");
      } else if (!hasUrl || !hasToken || Boolean(urlProblem)) {
        const hint = urlProblem != null ? urlProblem : "Enter Server URL and API token first.";
        this.testConnBtn.disabled = true;
        this.testConnBtn.textContent = "Test connection";
        this.testConnBtn.setAttribute("aria-label", hint);
        this.testConnBtn.title = hint;
      } else {
        this.testConnBtn.disabled = false;
        this.testConnBtn.textContent = "Test connection";
        this.testConnBtn.setAttribute("aria-label", "Verify server reachability, API token, and password.");
        this.testConnBtn.title = "";
      }
    }
    if (this.syncNowBtn) {
      const syncing = this.plugin.isSyncing;
      this.syncNowBtn.classList.toggle("e2ee-btn-loading", syncing);
      if (syncing) {
        this.syncNowBtn.disabled = true;
        this.syncNowBtn.textContent = "Syncing\u2026";
        this.syncNowBtn.setAttribute("aria-label", "Sync already in progress.");
      } else if (!hasUrl || !hasToken || !hasPassword || Boolean(urlProblem)) {
        const hint = urlProblem != null ? urlProblem : "Configure Server URL, API token, and E2EE password first.";
        this.syncNowBtn.disabled = true;
        this.syncNowBtn.textContent = "Sync now";
        this.syncNowBtn.setAttribute("aria-label", hint);
        this.syncNowBtn.title = hint;
      } else {
        this.syncNowBtn.disabled = false;
        this.syncNowBtn.textContent = "Sync now";
        this.syncNowBtn.setAttribute("aria-label", "Run a full synchronization cycle immediately.");
        this.syncNowBtn.title = "";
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
  getControlValue(key) {
    const dot = key.indexOf(".");
    if (dot > 0) {
      const [group, field] = [key.slice(0, dot), key.slice(dot + 1)];
      const nested = this.plugin.settings[group];
      return nested == null ? void 0 : nested[field];
    }
    return this.plugin.settings[key];
  }
  async setControlValue(key, value) {
    const plugin = this.plugin;
    const dot = key.indexOf(".");
    if (dot > 0) {
      const [group, field] = [key.slice(0, dot), key.slice(dot + 1)];
      const nested = plugin.settings[group];
      if (nested) {
        nested[field] = value;
        await plugin.saveSettings();
        if (key === "configSync.enabled") {
          this.update();
        }
      }
      return;
    }
    if (key === "encryptionPassword") {
      const password = typeof value === "string" ? value : "";
      const oldPassword = plugin.effectivePassword;
      if (plugin.settings.rememberEncryptionPassword) {
        plugin.settings.encryptionPassword = password;
      } else {
        plugin.sessionPassword = password;
        plugin.settings.encryptionPassword = "";
      }
      await plugin.onEncryptionPasswordChanged(oldPassword);
      this.refreshActionButtons();
      return;
    }
    if (key === "rememberEncryptionPassword") {
      const remember = Boolean(value);
      if (remember) {
        plugin.settings.encryptionPassword = plugin.sessionPassword;
      } else {
        plugin.sessionPassword = plugin.settings.encryptionPassword;
        plugin.settings.encryptionPassword = "";
      }
      plugin.settings.rememberEncryptionPassword = remember;
      await plugin.saveSettings();
      this.refreshActionButtons();
      return;
    }
    if (key === "apiToken") {
      plugin.settings.apiToken = (typeof value === "string" ? value : "").trim();
      await plugin.saveSettings();
      this.refreshActionButtons();
      return;
    }
    plugin.settings[key] = value;
    await plugin.saveSettings();
    if (key === "autoSyncMinutes") {
      this.plugin.setAutoSync(Number(value) || 0);
    }
    this.refreshActionButtons();
  }
  async runConnectionTest() {
    await this.pendingSave;
    if (this.isTestingConnection) return;
    const s = this.plugin.settings;
    const apiToken = this.plugin.effectiveApiToken;
    if (!s.serverUrl.trim() || !apiToken) {
      new import_obsidian4.Notice("E2EE Sync: enter the server URL and API token first.", 6e3);
      return;
    }
    const urlProblem = validateServerUrl(s.serverUrl);
    if (urlProblem) {
      new import_obsidian4.Notice(`E2EE Sync: ${urlProblem}`, 6e3);
      return;
    }
    this.isTestingConnection = true;
    this.refreshActionButtons();
    const notice = new import_obsidian4.Notice("E2EE Sync: testing connection\u2026", 0);
    const startedAt = Date.now();
    try {
      const api = new SyncApi(s.serverUrl, apiToken);
      const result = await api.testConnection();
      const salt = await saltFromVaultId(result.vaultId);
      await deriveKey("probe", salt, 1e3);
      const elapsedMs = Date.now() - startedAt;
      const password = this.plugin.effectivePassword;
      if (password) {
        const km = await deriveKeyMaterial(password, salt);
        const localKeyId = toHex(km.keyId);
        if (result.serverKeyIds.length > 0 && !result.serverKeyIds.includes(localKeyId)) {
          const serverHints = result.serverKeyIds.map((k) => k.slice(0, 8)).join(", ");
          notice.setMessage(
            `E2EE Sync: server online (${elapsedMs} ms), but E2EE password does NOT match this vault (local key ${localKeyId.slice(0, 8)}, server ${serverHints}).`
          );
          window.setTimeout(() => notice.hide(), 7e3);
          return;
        }
        const pwNote = result.serverKeyIds.length > 0 ? ", E2EE password verified" : "";
        notice.setMessage(
          `E2EE Sync: server online (${elapsedMs} ms) \u2014 ${result.fileCount} file(s) on server${pwNote}.`
        );
      } else {
        notice.setMessage(
          `E2EE Sync: server online (${elapsedMs} ms) \u2014 ${result.fileCount} file(s) on server (vault ${result.vaultId.slice(0, 8)}\u2026).`
        );
      }
      window.setTimeout(() => notice.hide(), 4e3);
    } catch (error) {
      notice.setMessage(`E2EE Sync: connection test failed \u2014 ${errorMessage(error)}`);
      window.setTimeout(() => notice.hide(), 7e3);
    } finally {
      this.isTestingConnection = false;
      this.refreshActionButtons();
    }
  }
};

// src/onboarding.ts
var import_obsidian5 = require("obsidian");
function shouldShowFirstRunWizard(settings) {
  return !settings.onboardingCompleted && !settings.serverUrl.trim() && !settings.apiToken.trim();
}
function validateWizardStep1(serverUrl, apiToken) {
  const trimmedUrl = serverUrl.trim();
  const trimmedToken = apiToken.trim();
  if (!trimmedUrl) return "Enter your sync server URL.";
  const urlProblem = validateServerUrl(trimmedUrl);
  if (urlProblem) return urlProblem;
  if (!trimmedToken) return "Enter your API token.";
  return null;
}
function validateWizardStep2(password, confirmPassword) {
  if (!password) return "Enter an E2EE encryption password.";
  if (password !== confirmPassword) return "Passwords do not match.";
  return null;
}
var OnboardingWizardModal = class extends import_obsidian5.Modal {
  constructor(app, initial, onComplete, onSkip) {
    super(app);
    this.onComplete = onComplete;
    this.onSkip = onSkip;
    this.step = 1;
    this.isTesting = false;
    this.connectionStatus = null;
    this.serverInfo = null;
    this.passwordStatus = null;
    this.serverUrl = initial.serverUrl;
    this.apiToken = initial.apiToken;
    this.password = initial.encryptionPassword;
    this.confirmPassword = initial.encryptionPassword;
    this.rememberPassword = initial.rememberEncryptionPassword;
  }
  onOpen() {
    this.renderStep();
  }
  renderStep() {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText(`E2EE Sync setup \u2014 Step ${this.step} of 3`);
    if (this.step === 1) {
      this.renderStep1(contentEl);
    } else if (this.step === 2) {
      this.renderStep2(contentEl);
    } else {
      this.renderStep3(contentEl);
    }
  }
  renderStep1(root) {
    root.createEl("p", {
      text: "Connect to your self-hosted sync server. You can paste a setup code from another device or enter the details manually.",
      cls: "setting-item-description"
    });
    let setupCode = "";
    new import_obsidian5.Setting(root).setName("Setup code (optional)").setDesc("Paste an e2ee-sync-v1:... string copied from another device.").addText((text) => {
      text.setPlaceholder("e2ee-sync-v1:...").onChange((v) => {
        setupCode = v;
      });
    }).addButton((btn) => {
      btn.setButtonText("Apply").onClick(() => {
        try {
          const profile = decodeConnectionProfile(setupCode);
          this.serverUrl = profile.serverUrl;
          this.apiToken = profile.apiToken;
          this.connectionStatus = null;
          this.serverInfo = null;
          new import_obsidian5.Notice("E2EE Sync: setup code applied.", 3e3);
          this.renderStep();
        } catch (error) {
          new import_obsidian5.Notice(`E2EE Sync: ${errorMessage(error)}`, 5e3);
        }
      });
    });
    new import_obsidian5.Setting(root).setName("Server URL").setDesc("Base URL of your sync server (HTTPS recommended).").addText((text) => {
      text.setPlaceholder("https://sync.example.com").setValue(this.serverUrl);
      text.inputEl.setAttribute("autocapitalize", "off");
      text.inputEl.setAttribute("autocorrect", "off");
      text.inputEl.spellcheck = false;
      text.onChange((v) => {
        this.serverUrl = v.trim();
        this.connectionStatus = null;
        this.serverInfo = null;
      });
    });
    const tokenSetting = new import_obsidian5.Setting(root).setName("API token").setDesc("Bearer token configured on your server (AUTH_TOKEN / AUTH_TOKENS / VAULT_TOKENS).");
    this.addMaskedInput(tokenSetting, "Paste API token", this.apiToken, (v) => {
      this.apiToken = v.trim();
      this.connectionStatus = null;
      this.serverInfo = null;
    });
    const testSetting = new import_obsidian5.Setting(root).setName("Verify connection").setDesc("Checks server reachability, authentication, and existing vault state.");
    testSetting.addButton((btn) => {
      btn.setButtonText(this.isTesting ? "Testing\u2026" : "Test connection");
      if (this.isTesting) btn.setDisabled(true);
      btn.onClick(() => void this.runStep1Test());
    });
    if (this.connectionStatus) {
      root.createEl("p", {
        text: this.connectionStatus.text,
        cls: this.connectionStatus.ok ? "e2ee-wizard-status-ok" : "e2ee-wizard-status-err"
      });
    }
    const nav = new import_obsidian5.Setting(root);
    nav.addButton((btn) => {
      btn.setButtonText("Skip for now").onClick(() => {
        void Promise.resolve(this.onSkip()).finally(() => this.close());
      });
    });
    nav.addButton((btn) => {
      btn.setButtonText("Next \u2192").setCta().onClick(() => {
        const err = validateWizardStep1(this.serverUrl, this.apiToken);
        if (err) {
          new import_obsidian5.Notice(`E2EE Sync: ${err}`, 5e3);
          return;
        }
        this.step = 2;
        this.renderStep();
      });
    });
  }
  async runStep1Test() {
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
        text: `Server online (${ms} ms) \u2014 ${info.fileCount} file(s) on server (vault ${info.vaultId.slice(0, 8)}\u2026).`
      };
    } catch (error) {
      this.serverInfo = null;
      this.connectionStatus = {
        ok: false,
        text: `Connection failed: ${errorMessage(error)}`
      };
    } finally {
      this.isTesting = false;
      this.renderStep();
    }
  }
  renderStep2(root) {
    const hasExistingKeys = Boolean(this.serverInfo && this.serverInfo.serverKeyIds.length > 0);
    root.createEl("p", {
      text: hasExistingKeys ? "This server already contains encrypted files. Enter the exact E2EE password used on your other devices." : "Choose a strong E2EE password. It encrypts your vault locally and never leaves this device.",
      cls: "setting-item-description"
    });
    const pwSetting = new import_obsidian5.Setting(root).setName("E2EE password");
    this.addMaskedInput(pwSetting, "Enter encryption password", this.password, (v) => {
      this.password = v;
      this.passwordStatus = null;
    });
    const confirmSetting = new import_obsidian5.Setting(root).setName("Confirm password");
    this.addMaskedInput(confirmSetting, "Re-enter encryption password", this.confirmPassword, (v) => {
      this.confirmPassword = v;
      this.passwordStatus = null;
    });
    new import_obsidian5.Setting(root).setName("Remember password on this device").setDesc("When off, the password is kept in memory only and prompted once per Obsidian session.").addToggle((toggle) => {
      toggle.setValue(this.rememberPassword).onChange((v) => {
        this.rememberPassword = v;
      });
    });
    if (hasExistingKeys) {
      new import_obsidian5.Setting(root).setName("Verify password against server").setDesc("Checks whether this password matches the encrypted files already on the server.").addButton((btn) => {
        btn.setButtonText("Verify password").onClick(() => void this.verifyStep2Password());
      });
    }
    if (this.passwordStatus) {
      root.createEl("p", {
        text: this.passwordStatus.text,
        cls: this.passwordStatus.ok ? "e2ee-wizard-status-ok" : "e2ee-wizard-status-err"
      });
    }
    const nav = new import_obsidian5.Setting(root);
    nav.addButton((btn) => {
      btn.setButtonText("\u2190 Back").onClick(() => {
        this.step = 1;
        this.renderStep();
      });
    });
    nav.addButton((btn) => {
      btn.setButtonText("Next \u2192").setCta().onClick(() => {
        const err = validateWizardStep2(this.password, this.confirmPassword);
        if (err) {
          new import_obsidian5.Notice(`E2EE Sync: ${err}`, 5e3);
          return;
        }
        this.step = 3;
        this.renderStep();
      });
    });
  }
  async verifyStep2Password() {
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
          text: `Password verified (key ${localKeyId.slice(0, 8)} matches server).`
        };
      } else {
        const hints = this.serverInfo.serverKeyIds.map((k) => k.slice(0, 8)).join(", ");
        this.passwordStatus = {
          ok: false,
          text: `Password mismatch: local key ${localKeyId.slice(0, 8)}, server ${hints}.`
        };
      }
    } catch (error) {
      this.passwordStatus = { ok: false, text: errorMessage(error) };
    }
    this.renderStep();
  }
  renderStep3(root) {
    root.createEl("p", {
      text: "Ready to save your configuration and start syncing.",
      cls: "setting-item-description"
    });
    const summary = root.createDiv({ cls: "e2ee-wizard-summary" });
    summary.createDiv({ text: `Server: ${this.serverUrl}` });
    summary.createDiv({
      text: `Password storage: ${this.rememberPassword ? "saved in plugin data" : "session-only (memory)"}`
    });
    if (this.serverInfo) {
      summary.createDiv({
        text: `Remote vault: ${this.serverInfo.fileCount} file(s) on server`
      });
    }
    const finish = (action) => {
      const result = {
        serverUrl: this.serverUrl.trim(),
        apiToken: this.apiToken.trim(),
        encryptionPassword: this.password,
        rememberEncryptionPassword: this.rememberPassword,
        action
      };
      void Promise.resolve(this.onComplete(result)).finally(() => this.close());
    };
    const actions = new import_obsidian5.Setting(root);
    actions.addButton((btn) => {
      btn.setButtonText("\u2190 Back").onClick(() => {
        this.step = 2;
        this.renderStep();
      });
    });
    actions.addButton((btn) => {
      btn.setButtonText("Save only").onClick(() => finish("save-only"));
    });
    if (this.serverInfo && this.serverInfo.fileCount > 0) {
      actions.addButton((btn) => {
        btn.setButtonText("Restore from server").onClick(() => finish("restore"));
      });
    }
    actions.addButton((btn) => {
      btn.setButtonText("Save & Sync now").setCta().onClick(() => finish("sync"));
    });
  }
  addMaskedInput(setting, placeholder, value, onChange) {
    let inputEl = null;
    setting.addText((text) => {
      inputEl = text.inputEl;
      inputEl.type = "password";
      inputEl.setAttribute("autocapitalize", "off");
      inputEl.setAttribute("autocorrect", "off");
      inputEl.setAttribute("autocomplete", "off");
      inputEl.spellcheck = false;
      text.setPlaceholder(placeholder).setValue(value);
      text.onChange(onChange);
    });
    setting.addExtraButton((btn) => {
      btn.setIcon("eye").setTooltip("Show value").onClick(() => {
        if (!inputEl) return;
        const hidden = inputEl.type === "password";
        inputEl.type = hidden ? "text" : "password";
        btn.setIcon(hidden ? "eye-off" : "eye");
        btn.setTooltip(hidden ? "Hide value" : "Show value");
      });
    });
  }
};

// src/types.ts
var DEFAULT_CONFIG_SYNC = {
  enabled: false,
  appearance: true,
  app: true,
  hotkeys: true,
  snippets: true,
  themes: true,
  pluginCode: true,
  pluginData: false,
  workspace: false
};
var DEFAULT_SETTINGS = {
  serverUrl: "",
  apiToken: "",
  encryptionPassword: "",
  autoSyncMinutes: 5,
  rememberEncryptionPassword: true,
  enableMarkdownAutoMerge: false,
  ignorePatterns: "",
  configSync: DEFAULT_CONFIG_SYNC,
  wifiOnly: false,
  onboardingCompleted: false
};

// src/main.ts
var STARTUP_SYNC_DELAY_MS = 4e3;
function confirmDialog(app, title, body, confirmText) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    new class extends import_obsidian6.Modal {
      constructor() {
        super(app);
      }
      onOpen() {
        this.titleEl.setText(title);
        this.contentEl.createEl("p", { text: body });
        const row = this.contentEl.createDiv({ cls: "modal-button-container" });
        const cancel = row.createEl("button", { text: "Cancel" });
        const confirm = row.createEl("button", { text: confirmText, cls: "mod-cta" });
        cancel.onclick = () => {
          settle(false);
          this.close();
        };
        confirm.onclick = () => {
          settle(true);
          this.close();
        };
      }
      onClose() {
        settle(false);
        super.onClose();
      }
    }().open();
  });
}
function createPasswordField(parentEl, placeholder) {
  const wrap = parentEl.createDiv({ cls: "e2ee-password-row" });
  const input = wrap.createEl("input", { type: "password" });
  input.placeholder = placeholder;
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("autocorrect", "off");
  input.setAttribute("autocomplete", "off");
  input.spellcheck = false;
  const toggle = wrap.createEl("button", {
    text: "Show",
    attr: { type: "button", "aria-label": "Show password" }
  });
  toggle.onclick = () => {
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    toggle.textContent = hidden ? "Hide" : "Show";
    toggle.setAttribute("aria-label", hidden ? "Hide password" : "Show password");
  };
  return input;
}
var PasswordPromptModal = class extends import_obsidian6.Modal {
  constructor(app, onSubmit) {
    super(app);
    this.onSubmit = onSubmit;
    this.settled = false;
  }
  settle(value) {
    if (!this.settled) {
      this.settled = true;
      this.onSubmit(value);
    }
  }
  onOpen() {
    this.titleEl.setText("E2EE Sync: E2EE password required");
    this.contentEl.createEl("p", {
      text: "This device is configured to keep the E2EE password in memory only. Enter it to unlock sync for this session \u2014 it will not be written to disk."
    });
    const input = createPasswordField(this.contentEl, "E2EE password");
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    const cancel = row.createEl("button", { text: "Not now" });
    const unlock = row.createEl("button", { text: "Unlock sync", cls: "mod-cta" });
    const submit = () => {
      this.settle(input.value || null);
      this.close();
    };
    cancel.onclick = () => {
      this.settle(null);
      this.close();
    };
    unlock.onclick = submit;
    input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") submit();
    });
    window.setTimeout(() => input.focus(), 50);
  }
  onClose() {
    this.settle(null);
    super.onClose();
  }
};
var IntegrityReportModal = class extends import_obsidian6.Modal {
  constructor(app, hashMismatch, decryptFailed, otherFailures, onAction) {
    super(app);
    this.hashMismatch = hashMismatch;
    this.decryptFailed = decryptFailed;
    this.otherFailures = otherFailures;
    this.onAction = onAction;
  }
  onOpen() {
    this.titleEl.setText("E2EE Sync: integrity problems found");
    const list = (title, items) => {
      if (items.length === 0) return;
      this.contentEl.createEl("h4", { text: `${title} (${items.length})` });
      const ul = this.contentEl.createEl("ul");
      for (const item of items.slice(0, 20)) ul.createEl("li", { text: item });
      if (items.length > 20) ul.createEl("li", { text: `\u2026 and ${items.length - 20} more` });
    };
    list("Stored bytes do not match the server index (rollback or corruption)", this.hashMismatch);
    list("Cannot be decrypted with this device\u2019s key (wrong password or foreign key)", this.decryptFailed);
    list("Other failures", this.otherFailures);
    this.contentEl.createEl("p", {
      text: "Repair re-uploads the intact local copy of every affected file (version history advances by one). Files without a healthy local copy are skipped."
    });
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    const close = row.createEl("button", { text: "Close" });
    const repair = row.createEl("button", { text: "Repair from local copies", cls: "mod-warning" });
    const done = (value) => {
      this.close();
      void this.onAction(value);
    };
    close.onclick = () => done(false);
    repair.onclick = () => done(true);
  }
};
var ConflictModal = class extends import_obsidian6.Modal {
  constructor(app, path, info, onSubmit) {
    super(app);
    this.path = path;
    this.info = info;
    this.onSubmit = onSubmit;
  }
  onOpen() {
    let settled = false;
    const settle = (value) => {
      if (!settled) {
        settled = true;
        this.onSubmit(value);
      }
    };
    this.titleEl.setText("E2EE Sync: conflict");
    this.contentEl.createEl("p", {
      text: `This device and the server both changed "${this.path}". Choose which version to keep \u2014 the other one will not survive this choice.`
    });
    if (this.info) {
      const fmtTime = (ms) => ms ? new Date(ms).toLocaleString() : "unknown";
      const fmtSize = (b) => b !== void 0 ? `${b} B` : "?";
      this.contentEl.createEl("p", {
        text: `Local: ${fmtSize(this.info.localSize)} (${fmtTime(this.info.localMtime)}) \xB7 Server: ${fmtSize(this.info.remoteSize)} (${fmtTime(this.info.remoteMtime)})`,
        cls: "setting-item-description"
      });
      if (this.info.diffLines && this.info.diffLines.length > 0) {
        const box = this.contentEl.createDiv({ cls: "e2ee-diff-box" });
        for (const line of this.info.diffLines) {
          const prefix = line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  ";
          box.createDiv({
            text: prefix + line.text,
            cls: `e2ee-diff-line e2ee-diff-${line.kind}`
          });
        }
      }
    }
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    const button = (text, cls, choice, confirm = false) => {
      const b = row.createEl("button", { text, cls: confirm ? "mod-cta" : cls });
      b.onclick = () => {
        settle(choice);
        this.close();
      };
      return b;
    };
    button("Keep mine", "", "mine");
    button("Keep remote", "", "remote");
    button("Keep both", "", "both", true);
    button("Skip", "", "skip");
    this.contentEl.createEl("p", {
      text: '"Keep mine" uploads your version (the server copy is replaced). "Keep remote" discards your local edits. "Keep both" saves your version as a _conflict_ copy. "Skip" decides nothing and asks again on the next sync.',
      cls: "setting-item-description"
    });
  }
  onClose() {
    this.onSubmit(null);
    super.onClose();
  }
};
var VersionHistoryModal = class extends import_obsidian6.Modal {
  constructor(app, filePath, versions, onRestore) {
    super(app);
    this.filePath = filePath;
    this.versions = versions;
    this.onRestore = onRestore;
    this.restoring = false;
  }
  onOpen() {
    this.titleEl.setText(`E2EE Sync: version history \u2014 ${this.filePath}`);
    if (this.versions.length === 0) {
      this.contentEl.createEl("p", {
        text: "No archived versions found on the server for this file."
      });
      return;
    }
    this.contentEl.createEl("p", {
      text: "Restoring replaces the current local and server copy with the selected snapshot (the current file is archived first).",
      cls: "setting-item-description"
    });
    const list = this.contentEl.createDiv({ cls: "e2ee-version-list" });
    for (const v of this.versions) {
      const row = list.createDiv({ cls: "e2ee-version-row" });
      const when = new Date(v.archivedAt || v.mtime).toLocaleString();
      row.createDiv({ text: `${when} \xB7 ${v.size} B (v${v.ver || 0})` });
      const btn = row.createEl("button", { text: "Restore" });
      btn.onclick = async () => {
        if (this.restoring) return;
        this.restoring = true;
        btn.disabled = true;
        btn.textContent = "Restoring\u2026";
        try {
          await this.onRestore(v.id);
          this.close();
        } catch (e) {
          this.restoring = false;
          btn.disabled = false;
          btn.textContent = "Restore";
        }
      };
    }
  }
};
var ConflictCopiesModal = class extends import_obsidian6.Modal {
  constructor(app, items, onDelete) {
    super(app);
    this.items = items;
    this.onDelete = onDelete;
  }
  onOpen() {
    this.titleEl.setText("E2EE Sync: conflict copies");
    if (this.items.length === 0) {
      this.contentEl.createEl("p", { text: "No conflict copies found in this vault." });
      return;
    }
    this.contentEl.createEl("p", {
      text: `Found ${this.items.length} conflict copy file(s). Open them to compare or delete unneeded copies.`,
      cls: "setting-item-description"
    });
    const list = this.contentEl.createDiv({ cls: "e2ee-version-list" });
    for (const item of this.items) {
      const row = list.createDiv({ cls: "e2ee-version-row" });
      const info = row.createDiv();
      info.createDiv({ text: item.file.path });
      info.createDiv({
        text: `Original: ${item.originalPath} \xB7 ${item.file.stat.size} B`,
        cls: "setting-item-description"
      });
      const actions = row.createDiv({ cls: "e2ee-row-actions" });
      const openBtn = actions.createEl("button", { text: "Open" });
      openBtn.onclick = () => {
        void this.app.workspace.getLeaf(true).openFile(item.file);
        this.close();
      };
      const delBtn = actions.createEl("button", { text: "Delete", cls: "mod-warning" });
      delBtn.onclick = async () => {
        delBtn.disabled = true;
        delBtn.textContent = "Deleting\u2026";
        await this.onDelete([item.file]);
        row.remove();
      };
    }
    const footer = this.contentEl.createDiv({ cls: "modal-button-container" });
    const closeBtn = footer.createEl("button", { text: "Close" });
    const deleteAllBtn = footer.createEl("button", { text: "Delete all", cls: "mod-warning" });
    closeBtn.onclick = () => this.close();
    deleteAllBtn.onclick = async () => {
      const ok = await confirmDialog(
        this.app,
        "Delete all conflict copies?",
        `Move ${this.items.length} conflict copy file(s) to trash?`,
        "Delete all"
      );
      if (!ok) return;
      deleteAllBtn.disabled = true;
      await this.onDelete(this.items.map((i) => i.file));
      this.close();
    };
  }
};
var E2eeSyncPlugin = class extends import_obsidian6.Plugin {
  constructor() {
    super(...arguments);
    this.settings = { ...DEFAULT_SETTINGS };
    this.journal = {};
    /** IMP-6: separate journal section for the config/ server namespace. */
    this.configJournal = {};
    this.syncCursor = null;
    this.cachedRemoteFiles = null;
    /** Live password when rememberEncryptionPassword is false (never persisted). */
    this.sessionPassword = "";
    this.statusBarEl = null;
    this.ribbonEl = null;
    this.autoSyncTimer = null;
    this.oneShotTimers = /* @__PURE__ */ new Set();
    this.lastErrorNotice = "";
    this.lastErrorSummary = null;
    this.lastSyncedAt = null;
    this.currentStatus = "idle";
    this.activeNotice = null;
    this.statusListeners = /* @__PURE__ */ new Set();
    this.syncLog = [];
  }
  getSyncLog() {
    return this.syncLog;
  }
  pushSyncLog(status, summary) {
    const time = this.formatTime(/* @__PURE__ */ new Date());
    this.syncLog.unshift({ time, status, summary });
    if (this.syncLog.length > 20) this.syncLog.length = 20;
  }
  get isSyncing() {
    var _a2;
    return ((_a2 = this.engine) == null ? void 0 : _a2.isBusy) || this.currentStatus === "syncing";
  }
  onStatusChange(listener) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }
  /** Resolve secret reference through Obsidian's SecretStorage, or return plain value if not stored. */
  resolveSecret(val) {
    var _a2, _b;
    if (!val) return "";
    return (_b = (_a2 = this.app.secretStorage) == null ? void 0 : _a2.getSecret(val)) != null ? _b : val;
  }
  get effectiveApiToken() {
    return this.resolveSecret(this.settings.apiToken).trim();
  }
  /** The password in force right now: persisted value or the session value. */
  get effectivePassword() {
    const raw = this.settings.rememberEncryptionPassword ? this.settings.encryptionPassword : this.sessionPassword;
    return this.resolveSecret(raw);
  }
  async onload() {
    var _a2, _b, _c, _d, _e, _f, _g, _h;
    const data = (_a2 = await this.loadData()) != null ? _a2 : {};
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(_b = data.settings) != null ? _b : {},
      // Nested group defaults survive partial persisted configSync objects.
      configSync: { ...DEFAULT_CONFIG_SYNC, ...(_d = (_c = data.settings) == null ? void 0 : _c.configSync) != null ? _d : {} }
    };
    this.journal = (_e = data.journal) != null ? _e : {};
    this.configJournal = (_f = data.configJournal) != null ? _f : {};
    this.syncCursor = typeof data.syncCursor === "number" ? data.syncCursor : null;
    this.cachedRemoteFiles = (_g = data.cachedRemoteFiles) != null ? _g : null;
    for (const key of Object.keys(this.journal)) {
      const canonical = canonicalPath(key);
      const record = this.journal[key];
      delete this.journal[key];
      if (record) {
        (_h = record.remoteVersion) != null ? _h : record.remoteVersion = 0;
        if (!this.journal[canonical]) this.journal[canonical] = record;
      }
    }
    this.engine = new SyncEngine({
      app: this.app,
      getSettings: () => ({
        ...this.settings,
        apiToken: this.effectiveApiToken,
        encryptionPassword: this.effectivePassword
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
      notify: (message, timeout) => new import_obsidian6.Notice(message, timeout != null ? timeout : 6e3),
      confirmMassDeletion: (deletedCount, localCount, pullCount) => {
        const moveHint = pullCount && pullCount > 0 ? ` (along with ${pullCount} file(s) to download \u2014 this often happens when a folder was moved or renamed on another device)` : "";
        return confirmDialog(
          this.app,
          "E2EE Sync: mass deletion detected",
          `The server reports ${deletedCount} of your ${localCount} files as deleted${moveHint}. This can mean another device cleaned or reorganized the vault \u2014 or that the server (or API token) was compromised. "Keep my local files" cancels these deletions; the kept files are re-uploaded on the next sync, so nothing is lost either way.`,
          "Delete as instructed"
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
      resolveConflict: (path, info) => new Promise((resolve) => {
        new ConflictModal(this.app, path, info, resolve).open();
      }),
      setProgress: (progress) => this.showProgress(progress)
    });
    this.addSettingTab(new E2eeSyncSettingTab(this.app, this));
    this.ribbonEl = this.addRibbonIcon("refresh-cw", "E2EE Sync: sync now", () => {
      this.requestManualSync();
    });
    this.statusBarEl = this.addStatusBarItem();
    this.addCommand({
      id: "force-full-sync",
      name: "Sync now",
      callback: () => this.requestManualSync()
    });
    this.addCommand({
      id: "enter-session-password",
      name: "Enter the E2EE password for this session",
      checkCallback: (checking) => {
        if (this.settings.rememberEncryptionPassword || this.sessionPassword) return false;
        if (!checking) this.promptForSessionPassword(true);
        return true;
      }
    });
    this.addCommand({
      id: "verify-vault-integrity",
      name: "Verify vault integrity",
      callback: () => this.runIntegrityCheck()
    });
    this.addCommand({
      id: "restore-from-server",
      name: "Restore from server",
      callback: () => void this.runRestoreFromServer()
    });
    this.addCommand({
      id: "restore-note-version",
      name: "Restore previous version of active note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) void this.runRestoreNoteVersion(file);
        return true;
      }
    });
    this.addCommand({
      id: "manage-conflict-copies",
      name: "Manage conflict copies",
      callback: () => this.openConflictCopiesManager()
    });
    this.addCommand({
      id: "open-setup-wizard",
      name: "Open setup wizard",
      callback: () => this.openOnboardingWizard()
    });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, abstractFile) => {
        if (!(abstractFile instanceof import_obsidian6.TFile) && !(abstractFile instanceof import_obsidian6.TFolder)) return;
        const cfgPrefix = `${this.app.vault.configDir}/`;
        if (abstractFile.path === this.app.vault.configDir || abstractFile.path.startsWith(cfgPrefix)) return;
        menu.addItem((item) => {
          item.setTitle("Exclude from E2EE Sync").setIcon("eye-off").onClick(async () => {
            const res = appendIgnorePattern(
              this.settings.ignorePatterns,
              abstractFile.path,
              abstractFile instanceof import_obsidian6.TFolder
            );
            if (!res.added) {
              new import_obsidian6.Notice(`E2EE Sync: "${res.pattern}" is already excluded.`, 3500);
              return;
            }
            this.settings.ignorePatterns = res.next;
            await this.saveSettings();
            new import_obsidian6.Notice(`E2EE Sync: excluded "${res.pattern}" from sync.`, 4e3);
          });
        });
      })
    );
    this.app.workspace.onLayoutReady(() => this.onLayoutReady());
    this.updateStatus("idle");
  }
  onunload() {
    var _a2;
    void this.saveData(this.buildPersistedData()).catch(() => {
    });
    (_a2 = this.engine) == null ? void 0 : _a2.dispose();
    if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
    for (const t of this.oneShotTimers) window.clearTimeout(t);
    this.oneShotTimers.clear();
  }
  // ------------------------------------------------------------- settings
  buildPersistedData() {
    const settings = {
      ...this.settings,
      encryptionPassword: this.settings.rememberEncryptionPassword ? this.settings.encryptionPassword : ""
      // session-only mode: the password never reaches data.json
    };
    return {
      settings,
      journal: this.journal,
      configJournal: this.configJournal,
      syncCursor: this.syncCursor,
      cachedRemoteFiles: this.cachedRemoteFiles
    };
  }
  async saveSettings() {
    await this.saveData(this.buildPersistedData());
  }
  /**
   * PROB-1: a password change no longer resets the journal — it streams a
   * coordinated rotation (seed new verifier → re-encrypt every live file with
   * version counters carried over → drop the old verifier). Other devices are
   * prompted for the new password on their next sync. The journal survives.
   */
  async onEncryptionPasswordChanged(oldPassword) {
    const newPassword = this.effectivePassword;
    if (!oldPassword || oldPassword === newPassword || Object.keys(this.journal).length === 0) {
      await this.saveSettings();
      return;
    }
    const confirmed = await confirmDialog(
      this.app,
      "E2EE Sync: rotate the vault encryption key?",
      "Every file on the server will be downloaded, re-encrypted with the new password and re-uploaded (version history is preserved). Run this on the most up-to-date device first; other devices will ask for the new password on their next sync. Keep the device awake until the rotation finishes.",
      "Rotate now"
    );
    if (!confirmed) {
      if (this.settings.rememberEncryptionPassword) {
        this.settings.encryptionPassword = oldPassword;
      } else {
        this.sessionPassword = oldPassword;
        this.settings.encryptionPassword = "";
      }
      await this.saveSettings();
      new import_obsidian6.Notice("E2EE Sync: rotation cancelled \u2014 the previous password stays in force.", 8e3);
      return;
    }
    this.updateStatus("syncing", "rotating encryption keys\u2026");
    this.activeNotice = new import_obsidian6.Notice("E2EE Sync: rotating encryption keys\u2026", 0);
    try {
      await this.engine.rotatePassword(oldPassword, newPassword);
      this.updateStatus("synced");
      this.finishActiveNotice("E2EE Sync: encryption key rotation complete.", 4e3);
      this.setAutoSync(this.settings.autoSyncMinutes);
      this.engine.requestSync();
    } catch (error) {
      if (this.settings.rememberEncryptionPassword) {
        this.settings.encryptionPassword = oldPassword;
      } else {
        this.sessionPassword = oldPassword;
        this.settings.encryptionPassword = "";
      }
      await this.saveSettings();
      this.updateStatus("error", errorMessage(error));
      this.finishActiveNotice(`E2EE Sync: rotation failed \u2014 ${errorMessage(error)}`, 8e3);
    }
  }
  /** Engine callback: verifiers of unknown keys exist — the password changed elsewhere. */
  async promptForChangedPassword(reason) {
    const app = this.app;
    const title = reason === "changed" ? "E2EE Sync: the E2EE password was changed on another device" : "E2EE Sync: this E2EE password does not match the vault";
    return new Promise((resolve) => {
      let settled = false;
      const settle = (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      new class extends import_obsidian6.Modal {
        constructor() {
          super(app);
        }
        onOpen() {
          this.titleEl.setText(title);
          this.contentEl.createEl("p", {
            text: "Enter the current E2EE password to unlock sync for this vault. Nothing is uploaded until the password is confirmed against the server verifier."
          });
          const input = createPasswordField(this.contentEl, "Current E2EE password");
          const row = this.contentEl.createDiv({ cls: "modal-button-container" });
          const cancel = row.createEl("button", { text: "Not now" });
          const unlock = row.createEl("button", { text: "Unlock sync", cls: "mod-cta" });
          const submit = () => {
            settle(input.value || null);
            this.close();
          };
          cancel.onclick = () => {
            settle(null);
            this.close();
          };
          unlock.onclick = submit;
          input.addEventListener("keydown", (evt) => {
            if (evt.key === "Enter") submit();
          });
          window.setTimeout(() => input.focus(), 50);
        }
        onClose() {
          settle(null);
          super.onClose();
        }
      }().open();
    });
  }
  // ------------------------------------------------------------- syncing
  requestManualSync() {
    if (!this.settings.serverUrl || !this.effectiveApiToken) {
      new import_obsidian6.Notice("E2EE Sync: set the server URL and API token in the plugin settings first.", 6e3);
      return;
    }
    if (!this.effectivePassword) {
      if (this.settings.rememberEncryptionPassword) {
        new import_obsidian6.Notice("E2EE Sync: set your E2EE password in plugin settings first.", 6e3);
      } else {
        this.promptForSessionPassword(true);
      }
      return;
    }
    if (this.engine.isBusy) {
      new import_obsidian6.Notice("E2EE Sync: sync already in progress.", 3500);
      return;
    }
    this.lastErrorNotice = "";
    const notice = new import_obsidian6.Notice("E2EE Sync: syncing\u2026", 0);
    this.activeNotice = notice;
    void this.runManualSyncWithNotice(notice);
  }
  async runManualSyncWithNotice(notice) {
    var _a2;
    const summary = await this.engine.runFullSync(true);
    if (this.activeNotice !== notice) {
      notice.hide();
      return;
    }
    if (summary) {
      const hasFailures = summary.failures.length > 0;
      this.finishActiveNotice(this.formatSyncSummary(summary), hasFailures ? 7e3 : 3500);
    } else {
      const err = (_a2 = this.lastErrorSummary) != null ? _a2 : "sync failed \u2014 check your settings and connection.";
      this.finishActiveNotice(`E2EE Sync: ${err}`, 7e3);
    }
  }
  formatSyncSummary(summary) {
    const parts = [];
    if (summary.pushed > 0) parts.push(`${summary.pushed} uploaded`);
    if (summary.pulled > 0) parts.push(`${summary.pulled} downloaded`);
    if (summary.moved > 0) parts.push(`${summary.moved} moved`);
    const deleted = summary.deletedLocal + summary.deletedRemote;
    if (deleted > 0) parts.push(`${deleted} deleted`);
    if (summary.merged > 0) parts.push(`${summary.merged} auto-merged`);
    if (summary.conflicts > 0) parts.push(`${summary.conflicts} conflict(s)`);
    if (summary.skipped > 0) parts.push(`${summary.skipped} skipped`);
    if (summary.failures.length > 0) parts.push(`${summary.failures.length} failed`);
    return parts.length === 0 ? "E2EE Sync: already up to date." : `E2EE Sync: sync complete (${parts.join(", ")}).`;
  }
  finishActiveNotice(message, durationMs) {
    const notice = this.activeNotice;
    this.activeNotice = null;
    if (!notice) {
      new import_obsidian6.Notice(message, durationMs);
      return;
    }
    notice.setMessage(message);
    const timer = window.setTimeout(() => {
      this.oneShotTimers.delete(timer);
      notice.hide();
    }, durationMs);
    this.oneShotTimers.add(timer);
  }
  clearActiveNotice() {
    if (this.activeNotice) {
      this.activeNotice.hide();
      this.activeNotice = null;
    }
  }
  /** PROB-10: verify every remote entry (hash + decryptability), offer repair. */
  async runIntegrityCheck() {
    var _a2;
    if (!this.settings.serverUrl || !this.effectiveApiToken || !this.effectivePassword) {
      new import_obsidian6.Notice("E2EE Sync: configure the plugin before verifying integrity.", 6e3);
      return;
    }
    if (this.engine.isBusy) {
      new import_obsidian6.Notice("E2EE Sync: another sync operation is already in progress.", 3500);
      return;
    }
    this.lastErrorNotice = "";
    this.activeNotice = new import_obsidian6.Notice("E2EE Sync: verifying vault integrity\u2026", 0);
    this.updateStatus("syncing", "verifying vault integrity\u2026");
    const report = await this.engine.verifyIntegrity();
    if (!report) {
      const err = (_a2 = this.lastErrorSummary) != null ? _a2 : "integrity verification failed \u2014 check connection and settings.";
      this.updateStatus("error", err);
      this.finishActiveNotice(`E2EE Sync: ${err}`, 7e3);
      return;
    }
    const issues = [...report.hashMismatch, ...report.decryptFailed];
    if (issues.length === 0 && report.failures.length === 0) {
      this.updateStatus("synced");
      this.finishActiveNotice(
        `E2EE Sync: integrity verified (${report.checked} file(s) checked, no issues).`,
        4e3
      );
      return;
    }
    const problemCount = issues.length + report.failures.length;
    this.updateStatus("error", `${problemCount} integrity problem(s)`);
    this.finishActiveNotice(`E2EE Sync: found ${problemCount} integrity problem(s).`, 6e3);
    new IntegrityReportModal(
      this.app,
      report.hashMismatch,
      report.decryptFailed,
      report.failures.map((f) => `${f.path} \u2014 ${f.error}`),
      (repair) => {
        if (!repair) return;
        if (this.engine.isBusy) {
          new import_obsidian6.Notice("E2EE Sync: another sync operation is already in progress.", 3500);
          return;
        }
        this.activeNotice = new import_obsidian6.Notice("E2EE Sync: repairing damaged files\u2026", 0);
        this.updateStatus("syncing", "repairing\u2026");
        void (async () => {
          try {
            const { repaired, skipped } = await this.engine.repairPaths(issues);
            this.updateStatus(
              repaired.length > 0 && skipped.length === 0 ? "synced" : "error",
              skipped.length > 0 ? `${skipped.length} repair(s) skipped` : void 0
            );
            this.finishActiveNotice(
              `E2EE Sync: repaired ${repaired.length} file(s) from local copies` + (skipped.length > 0 ? `; ${skipped.length} skipped (no intact local copy: ${skipped.slice(0, 3).join(", ")}\u2026)` : "."),
              skipped.length > 0 ? 8e3 : 4e3
            );
          } catch (error) {
            const msg = errorMessage(error);
            this.updateStatus("error", msg);
            this.finishActiveNotice(`E2EE Sync: repair failed \u2014 ${msg}`, 7e3);
          }
        })();
      }
    ).open();
  }
  /** Ask for the password when session-only mode has nothing in memory. */
  promptForSessionPassword(interactive = false) {
    if (this.settings.rememberEncryptionPassword) {
      if (interactive) {
        new import_obsidian6.Notice("E2EE Sync: password persistence is enabled in settings.", 4e3);
      }
      return;
    }
    if (this.sessionPassword) {
      if (interactive) {
        new import_obsidian6.Notice("E2EE Sync: session password is already unlocked.", 4e3);
      }
      return;
    }
    new PasswordPromptModal(this.app, (password) => {
      if (!password) {
        this.updateStatus("error", "E2EE password not entered (session-only mode)");
        if (interactive) {
          new import_obsidian6.Notice("E2EE Sync: unlock cancelled \u2014 enter password to sync.", 4e3);
        }
        void this.checkPendingRemoteChangesWhileLocked();
        return;
      }
      this.sessionPassword = password;
      new import_obsidian6.Notice("E2EE Sync: session unlocked \u2014 starting sync\u2026", 3500);
      this.setAutoSync(this.settings.autoSyncMinutes);
      this.engine.requestSync();
    }).open();
  }
  /**
   * IMP-4: explicit fresh-clone path — wipe this device's journal and pull
   * every live file. The engine reports the dry-run count into the dialog.
   */
  async runRestoreFromServer() {
    var _a2;
    if (!this.settings.serverUrl || !this.effectiveApiToken || !this.effectivePassword) {
      new import_obsidian6.Notice("E2EE Sync: configure the plugin before restoring.", 6e3);
      return;
    }
    if (this.engine.isBusy) {
      new import_obsidian6.Notice("E2EE Sync: another sync operation is already in progress.", 3500);
      return;
    }
    this.lastErrorNotice = "";
    this.activeNotice = new import_obsidian6.Notice("E2EE Sync: fetching server index\u2026", 0);
    this.updateStatus("syncing", "preparing restore\u2026");
    let cancelled = false;
    const result = await this.engine.restoreFromServer(async (liveCount) => {
      this.clearActiveNotice();
      const ok = await confirmDialog(
        this.app,
        "E2EE Sync: restore from server?",
        `The server holds ${liveCount} file(s). This wipes this device's sync journal and re-downloads everything from scratch. Local files are never deleted \u2014 files that already exist are overwritten with the server copy, and files the server does not have stay where they are. Use this on a new or broken device.`,
        "Restore now"
      );
      if (ok) {
        this.activeNotice = new import_obsidian6.Notice(`E2EE Sync: restoring ${liveCount} file(s)\u2026`, 0);
      } else {
        cancelled = true;
      }
      return ok;
    });
    if (!result) {
      if (cancelled) {
        this.finishActiveNotice("E2EE Sync: restore cancelled.", 3500);
      } else {
        const err = (_a2 = this.lastErrorSummary) != null ? _a2 : "restore failed \u2014 check connection and settings.";
        this.finishActiveNotice(`E2EE Sync: ${err}`, 7e3);
      }
      return;
    }
    this.finishActiveNotice(
      `E2EE Sync: restore finished \u2014 ${result.pulled} file(s) downloaded` + (result.failures > 0 ? `, ${result.failures} failed.` : "."),
      result.failures > 0 ? 7e3 : 4e3
    );
  }
  /** Fetch archived server snapshots for a note and open the picker modal. */
  async runRestoreNoteVersion(file) {
    if (!this.isConfigured()) {
      new import_obsidian6.Notice("E2EE Sync: configure Server URL, API token, and E2EE password first.", 6e3);
      return;
    }
    if (this.engine.isBusy) {
      new import_obsidian6.Notice("E2EE Sync: another sync operation is already in progress.", 3500);
      return;
    }
    const notice = new import_obsidian6.Notice(`E2EE Sync: loading version history for ${file.name}\u2026`, 0);
    try {
      const versions = await this.engine.listRemoteVersions(file.path);
      notice.hide();
      new VersionHistoryModal(this.app, file.path, versions, async (versionId) => {
        const restoreNotice = new import_obsidian6.Notice(`E2EE Sync: restoring ${file.name}\u2026`, 0);
        try {
          await this.engine.restoreRemoteVersion(file.path, versionId);
          restoreNotice.setMessage(`E2EE Sync: restored "${file.path}".`);
          window.setTimeout(() => restoreNotice.hide(), 4e3);
        } catch (error) {
          restoreNotice.setMessage(`E2EE Sync: restore failed \u2014 ${errorMessage(error)}`);
          window.setTimeout(() => restoreNotice.hide(), 7e3);
          throw error;
        }
      }).open();
    } catch (error) {
      notice.setMessage(`E2EE Sync: could not load versions \u2014 ${errorMessage(error)}`);
      window.setTimeout(() => notice.hide(), 7e3);
    }
  }
  /** Find and manage *_conflict_* copies in the vault. */
  openConflictCopiesManager() {
    const matches = findConflictCopies(this.app.vault.getFiles());
    new ConflictCopiesModal(this.app, matches, async (files) => {
      let deleted = 0;
      for (const f of files) {
        try {
          await this.app.fileManager.trashFile(f);
          deleted++;
        } catch (e) {
        }
      }
      new import_obsidian6.Notice(`E2EE Sync: moved ${deleted} conflict copy file(s) to trash.`, 4e3);
    }).open();
  }
  /** (Re)install the periodic sync timer; minutes <= 0 disables it. */
  setAutoSync(minutes) {
    if (this.autoSyncTimer !== null) {
      window.clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    const m = Math.min(Math.max(Math.floor(minutes), 0), 1440);
    if (m <= 0 || !this.isConfigured()) return;
    this.autoSyncTimer = window.setInterval(() => {
      if (!this.isAutoSyncAllowedNow()) return;
      this.engine.requestSync();
    }, m * 6e4);
  }
  /**
   * IMP-8 gate for non-manual syncs (periodic timer, startup sync). Manual
   * syncs bypass it — the user asked explicitly. When the platform exposes
   * no connection type the gate never blocks (documented, not guessed).
   */
  isAutoSyncAllowedNow() {
    const allowed = isAutoSyncAllowed(this.settings.wifiOnly, currentConnectionInfo());
    if (!allowed) {
      this.updateStatus("offline", "auto-sync skipped \u2014 metered connection (Wi-Fi only is on)");
    }
    return allowed;
  }
  openOnboardingWizard() {
    new OnboardingWizardModal(
      this.app,
      {
        serverUrl: this.settings.serverUrl,
        apiToken: this.effectiveApiToken,
        encryptionPassword: this.effectivePassword,
        rememberEncryptionPassword: this.settings.rememberEncryptionPassword
      },
      async (result) => {
        this.settings.serverUrl = result.serverUrl;
        this.settings.apiToken = result.apiToken;
        this.settings.rememberEncryptionPassword = result.rememberEncryptionPassword;
        if (result.rememberEncryptionPassword) {
          this.settings.encryptionPassword = result.encryptionPassword;
          this.sessionPassword = "";
        } else {
          this.settings.encryptionPassword = "";
          this.sessionPassword = result.encryptionPassword;
        }
        this.settings.onboardingCompleted = true;
        await this.saveSettings();
        this.setAutoSync(this.settings.autoSyncMinutes);
        if (result.action === "sync") {
          this.requestManualSync();
        } else if (result.action === "restore") {
          await this.runRestoreFromServer();
        } else {
          new import_obsidian6.Notice("E2EE Sync: setup saved.", 3500);
        }
      },
      async () => {
        this.settings.onboardingCompleted = true;
        await this.saveSettings();
        new import_obsidian6.Notice("E2EE Sync: you can open the setup wizard anytime from Settings or the Command Palette.", 4e3);
      }
    ).open();
  }
  isConfigured() {
    const s = this.settings;
    return Boolean(s.serverUrl && this.effectiveApiToken && this.effectivePassword);
  }
  onLayoutReady() {
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof import_obsidian6.TFile) this.engine.onLocalCreated(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof import_obsidian6.TFile) this.engine.onLocalModified(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof import_obsidian6.TFile) this.engine.onLocalDeleted(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof import_obsidian6.TFile) this.engine.onLocalRenamed(oldPath, file.path);
      })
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
  async checkPendingRemoteChangesWhileLocked() {
    var _a2;
    if (this.effectivePassword || !this.settings.serverUrl || !this.effectiveApiToken) return;
    try {
      const api = new SyncApi(this.settings.serverUrl, this.effectiveApiToken);
      const { index } = await api.getIndex();
      if (this.effectivePassword) return;
      const pending = countPendingRemoteChanges((_a2 = index.files) != null ? _a2 : {}, this.journal, this.configJournal);
      const msg = pending > 0 ? `locked \u2014 ${pending} remote update(s) waiting (click to unlock)` : "locked \u2014 up to date (click to unlock)";
      this.updateStatus("idle", msg);
    } catch (e) {
    }
  }
  showProgress(progress) {
    const text = formatProgress(progress);
    if (this.statusBarEl) this.statusBarEl.setText(`E2EE Sync: ${text}`);
    if (this.ribbonEl) this.ribbonEl.setAttribute("aria-label", `E2EE Sync: ${text}`);
    if (this.activeNotice) this.activeNotice.setMessage(`E2EE Sync: ${text}`);
  }
  formatTime(date) {
    return date.toTimeString().slice(0, 5);
  }
  updateStatus(status, message) {
    this.currentStatus = status;
    const icons = {
      idle: "refresh-cw",
      syncing: "refresh-cw",
      synced: "check",
      error: "alert-triangle",
      offline: "cloud-off"
    };
    if (status === "synced") {
      this.lastSyncedAt = /* @__PURE__ */ new Date();
      this.lastErrorSummary = null;
      this.lastErrorNotice = "";
      this.pushSyncLog(status, message != null ? message : "Synced");
    } else if ((status === "error" || status === "offline") && message) {
      this.lastErrorSummary = message;
      this.pushSyncLog(status, message);
    }
    const syncedTime = this.lastSyncedAt ? this.formatTime(this.lastSyncedAt) : null;
    const labels = {
      idle: "idle",
      syncing: "syncing\u2026",
      synced: syncedTime ? `synced ${syncedTime}` : "synced",
      error: "error",
      offline: "offline"
    };
    const tooltip = message ? `E2EE Sync: ${message}` : status === "synced" && syncedTime ? `E2EE Sync: last synced at ${syncedTime}` : this.lastErrorSummary && status !== "syncing" ? `E2EE Sync: ${labels[status]} (last error: ${this.lastErrorSummary})` : `E2EE Sync: ${labels[status]}`;
    if (this.ribbonEl) {
      (0, import_obsidian6.setIcon)(this.ribbonEl, icons[status]);
      this.ribbonEl.className = `clickable-icon ribbon-clickable e2ee-ribbon-${status}`;
      this.ribbonEl.setAttribute("aria-label", tooltip);
      this.ribbonEl.setAttribute("title", tooltip);
    }
    if (this.statusBarEl) {
      this.statusBarEl.setText(`E2EE Sync: ${labels[status]}`);
      this.statusBarEl.className = `status-bar-item e2ee-${status}`;
      this.statusBarEl.setAttribute("aria-label", tooltip);
      this.statusBarEl.setAttribute("title", tooltip);
    }
    if ((status === "error" || status === "offline") && message && !this.activeNotice && message !== this.lastErrorNotice) {
      this.lastErrorNotice = message;
      new import_obsidian6.Notice(`E2EE Sync: ${message}`, 7e3);
    }
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
};
