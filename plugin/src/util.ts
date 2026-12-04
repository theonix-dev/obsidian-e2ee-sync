/** Small platform-safe helpers (no Node.js APIs — must run on mobile). */

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// ------------------------------------------------------------ progress (IMP-3)

/** Structural shape of the engine's progress reports (see SyncEngine). */
export interface ProgressLike {
  /** Ops finished in this cycle. */
  done: number;
  /** Ops planned for this cycle. */
  total: number;
  /** What kind of op `currentPath` is right now. */
  phase: string;
  currentPath: string;
  /** Present while a chunked (large-file) transfer is in flight. */
  chunk?: { index: number; count: number };
}

const PHASE_VERBS: Record<string, string> = {
  push: 'uploading',
  pull: 'downloading',
  conflict: 'resolving',
  delete: 'deleting',
  forget: 'cleaning',
};

/**
 * Status-bar/ribbon text for a running sync: "12/87 — uploading notes/x.md",
 * with a per-file percentage while chunked transfers are in flight.
 */
export function formatProgress(p: ProgressLike): string {
  const verb = PHASE_VERBS[p.phase] ?? 'syncing';
  const base = `${p.done}/${p.total} — ${verb} ${p.currentPath}`;
  if (p.chunk && p.chunk.count > 1) {
    const pct = Math.min(100, Math.max(0, Math.round((p.chunk.index / p.chunk.count) * 100)));
    return `${base} (${pct}%)`;
  }
  return base;
}

function isLocalHost(hostname: string): boolean {
  // Loopback only: mDNS ".local" names can be spoofed on hostile networks.
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Validate the server URL. Returns null when acceptable, otherwise a
 * human-readable problem description.
 *
 * HTTPS is required for remote hosts: without TLS the API bearer token and the
 * (already encrypted) file payloads would travel in cleartext. Plain HTTP is
 * tolerated for loopback / LAN testing.
 */
export function validateServerUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'This is not a valid URL (did you include https:// ?).';
  }
  if (parsed.protocol !== 'https:' && !isLocalHost(parsed.hostname)) {
    return 'The URL is not HTTPS — your API token would travel in cleartext. Use HTTPS except for local testing.';
  }
  if (parsed.username || parsed.password) {
    return 'The URL must not contain credentials.';
  }
  return null;
}

// ------------------------------------------------ connection profile (onboarding)

const PROFILE_PREFIX = 'e2ee-sync-v1:';

export interface ConnectionProfile {
  serverUrl: string;
  apiToken: string;
}

/** Encode server URL and API token into a portable setup string (never includes E2EE password). */
export function encodeConnectionProfile(profile: ConnectionProfile): string {
  const payload = JSON.stringify({
    v: 1,
    serverUrl: profile.serverUrl.trim(),
    apiToken: profile.apiToken.trim(),
  });
  const bytes = new TextEncoder().encode(payload);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return PROFILE_PREFIX + btoa(bin);
}

/** Decode and validate a setup string; throws Error with a human-readable message on invalid input. */
export function decodeConnectionProfile(raw: string): ConnectionProfile {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PROFILE_PREFIX)) {
    throw new Error('Invalid setup code — expected an "e2ee-sync-v1:..." string.');
  }
  let parsed: { v?: number; serverUrl?: unknown; apiToken?: unknown };
  try {
    const bin = atob(trimmed.slice(PROFILE_PREFIX.length));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as typeof parsed;
  } catch {
    throw new Error('Could not decode setup code — check that the full string was pasted.');
  }
  const serverUrl = typeof parsed.serverUrl === 'string' ? parsed.serverUrl.trim() : '';
  const apiToken = typeof parsed.apiToken === 'string' ? parsed.apiToken.trim() : '';
  if (!serverUrl || !apiToken) {
    throw new Error('Setup code is missing Server URL or API token.');
  }
  const urlProblem = validateServerUrl(serverUrl);
  if (urlProblem) throw new Error(urlProblem);
  return { serverUrl, apiToken };
}

// ------------------------------------------------ compact line diff (conflict UI)

export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  text: string;
}

/**
 * Compact line-by-line diff (local = ours/add, remote = theirs/del) capped for
 * modal rendering. Falls back to a head/tail summary if files are very large.
 */
export function computeLineDiff(remoteText: string, localText: string, maxLines = 60): DiffLine[] {
  const a = remoteText.replace(/\r\n/g, '\n').split('\n');
  const b = localText.replace(/\r\n/g, '\n').split('\n');
  if (a.length * b.length > 200_000) {
    return [
      { kind: 'del', text: `[remote: ${a.length} lines]` },
      { kind: 'add', text: `[local: ${b.length} lines]` },
    ];
  }
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const w = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j]
        ? dp[(i + 1) * w + (j + 1)] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
    }
  }
  const raw: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ kind: 'ctx', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
      raw.push({ kind: 'del', text: a[i] });
      i++;
    } else {
      raw.push({ kind: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) raw.push({ kind: 'del', text: a[i++] });
  while (j < m) raw.push({ kind: 'add', text: b[j++] });

  // Keep only changed lines plus 1 line of surrounding context.
  const keep = new Uint8Array(raw.length);
  for (let k = 0; k < raw.length; k++) {
    if (raw[k].kind !== 'ctx') {
      if (k > 0) keep[k - 1] = 1;
      keep[k] = 1;
      if (k + 1 < raw.length) keep[k + 1] = 1;
    }
  }
  const compact = raw.filter((_, idx) => keep[idx] === 1);
  if (compact.length <= maxLines) return compact;
  return [...compact.slice(0, maxLines), { kind: 'ctx', text: `… (${compact.length - maxLines} more diff lines)` }];
}

// ------------------------------------------------ ignore & conflict helpers

/** Append a file or folder path to newline-separated ignorePatterns without duplicates. */
export function appendIgnorePattern(
  existing: string,
  targetPath: string,
  isFolder: boolean,
): { next: string; added: boolean; pattern: string } {
  const clean = targetPath.replace(/^\/+|\/+$/g, '');
  const pattern = isFolder ? `${clean}/` : clean;
  const lines = existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.includes(pattern)) {
    return { next: existing, added: false, pattern };
  }
  const base = existing.replace(/\s+$/, '');
  return {
    next: base ? `${base}\n${pattern}` : pattern,
    added: true,
    pattern,
  };
}

const CONFLICT_MARKER_RE = /^(.*)_conflict_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:_\d+)?(\.[^./]+)?$/;

/** Identify conflict copies created by E2EE Sync (`*_conflict_YYYY-MM-DD_HH-mm-ss*`). */
export function findConflictCopies<T extends { path: string }>(
  files: readonly T[],
): Array<{ file: T; originalPath: string }> {
  const out: Array<{ file: T; originalPath: string }> = [];
  for (const file of files) {
    const slash = file.path.lastIndexOf('/');
    const dir = slash >= 0 ? file.path.slice(0, slash + 1) : '';
    const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
    const m = CONFLICT_MARKER_RE.exec(name);
    if (m) {
      out.push({ file, originalPath: `${dir}${m[1]}${m[2] ?? ''}` });
    }
  }
  return out;
}
