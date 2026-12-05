/**
 * Pure sync planner, path canonicalization, and security policy helpers.
 *
 * Extracted from syncEngine.ts so the decision table, case-collision guards,
 * allowlists, and rollback policy live in a standalone dependency-free module
 * (only Obsidian's normalizePath is used).
 */

import { normalizePath } from 'obsidian';
import type { IgnoreMatcher } from './ignore';
import type { ConfigSyncSettings, RemoteFileInfo, SyncRecord } from './types';

/**
 * Reserved server-side paths holding password verifiers. Present in the
 * index but never treated as vault content by any client. One verifier per
 * key id (rotation coexistence, PROB-1) plus the legacy 0.2.0 path.
 */
export const VERIFIER_PREFIX = '.e2ee-verifier.';
export const VERIFIER_LEGACY_PATH = '.e2ee-sync-verifier.v1';

export function verifierPathFor(keyIdHex: string): string {
  return VERIFIER_PREFIX + keyIdHex;
}

export function isVerifierPath(p: string): boolean {
  return p === VERIFIER_LEGACY_PATH || p.startsWith(VERIFIER_PREFIX);
}

/** Vault folders that must never round-trip to the server. */
const EXCLUDED_PREFIXES = ['.trash/'];
/** IMP-5: the device-local ignore policy file itself never syncs. */
export const IGNORE_FILE = '.syncignore';
/** OS-generated junk and device-local policy files that never round-trip. */
const EXCLUDED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', IGNORE_FILE]);

/**
 * Single canonical form for journal keys, remote keys, AAD and API
 * transmission: Obsidian's normalizePath (slash/dot cleanup) plus explicit
 * NFC Unicode normalization.
 */
export function canonicalPath(p: string): string {
  return normalizePath(p).normalize('NFC');
}

/**
 * Whether a vault-relative path may sync. `ignores` (IMP-5) carries the
 * user's glob patterns; ignored paths are excluded from every plan and never
 * deleted server-side.
 */
export function isSyncablePath(p: string, configDir: string, ignores?: IgnoreMatcher | null): boolean {
  if (isVerifierPath(p)) return false;
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (EXCLUDED_NAMES.has(name)) return false;
  const prefixes = [`${configDir.replace(/\/+$/, '')}/`, ...EXCLUDED_PREFIXES];
  for (const prefix of prefixes) {
    if (p === prefix.slice(0, -1) || p.startsWith(prefix)) return false;
  }
  if (ignores?.isIgnored(p)) return false;
  return true;
}

/**
 * IMP-6 — allowlist for one path relative to the hidden configuration folder
 * (the one Vault#configDir points to). Only known groups sync at all; the
 * device-local, dangerous-to-propagate entries (plugins/<id>/data.json,
 * workspace.json) are opt-in per checkbox; anything unrecognized (unknown
 * plugin files, random hidden files) never syncs.
 */
export function isConfigSyncablePath(rest: string, allow: ConfigSyncSettings): boolean {
  if (!allow.enabled) return false;
  const segs = rest.split('/').filter((s) => s !== '');
  if (segs.length === 0) return false;
  const top = segs[0];
  if (segs.length === 1) {
    if (top === 'workspace.json') return allow.workspace;
    if (top === 'appearance.json') return allow.appearance;
    if (top === 'app.json') return allow.app;
    if (top === 'hotkeys.json') return allow.hotkeys;
    return false;
  }
  if (top === 'snippets') return allow.snippets;
  if (top === 'themes') return allow.themes;
  if (top === 'plugins') {
    if (segs.length !== 3) return false; // exactly plugins/<id>/<file>
    const file = segs[2];
    if (file === 'data.json') return allow.pluginData;
    if (file === 'main.js' || file === 'manifest.json' || file === 'styles.css') {
      return allow.pluginCode;
    }
    return false;
  }
  return false;
}

export type SyncAction =
  | 'push'
  | 'pull'
  | 'conflict'
  | 'delete-local'
  | 'delete-remote'
  | 'case-rename'
  | 'forget';

/** Minimal structural stand-in for TFile inside the planner. */
export interface FileStatLike {
  path: string;
  stat: { mtime: number };
}

/**
 * Pure decision function — no I/O. Maps {local, record, remote} triples to
 * planned actions per the decision table. Additionally guards case-insensitive
 * filesystems: two local paths differing only by ASCII case plan a keep-both
 * rename for the second.
 */
export function planSync(
  locals: Map<string, FileStatLike>,
  remote: Map<string, { key: string; info: RemoteFileInfo }>,
  journal: Record<string, SyncRecord>,
  configDir: string,
  ignores?: IgnoreMatcher | null,
): Array<{ action: SyncAction; path: string; remoteKey?: string; local?: FileStatLike; remote?: RemoteFileInfo }> {
  const ops: Array<{
    action: SyncAction;
    path: string;
    remoteKey?: string;
    local?: FileStatLike;
    remote?: RemoteFileInfo;
  }> = [];

  const byLower = new Map<string, string[]>();
  for (const p of locals.keys()) {
    const lower = p.toLowerCase();
    const group = byLower.get(lower) ?? [];
    group.push(p);
    byLower.set(lower, group);
  }
  const caseRenamed = new Set<string>();
  for (const [, group] of byLower) {
    if (group.length < 2) continue;
    group.sort();
    for (const p of group.slice(1)) {
      caseRenamed.add(p);
      ops.push({ action: 'case-rename', path: p, local: locals.get(p) });
    }
  }

  const paths = new Set<string>([
    ...locals.keys(),
    ...Object.keys(journal),
    ...remote.keys(),
  ]);

  for (const path of paths) {
    if (!isSyncablePath(path, configDir, ignores)) continue;
    if (caseRenamed.has(path)) continue;

    const local = locals.get(path);
    const record = journal[path];
    const entry = remote.get(path);
    const rem = entry?.info;
    const remoteKey = entry?.key;

    if (rem && !rem.deleted) {
      const remoteChanged = !record || rem.hash !== record.remoteHash;
      if (local) {
        const localChanged = !record || local.stat.mtime > record.localMtime;
        if (localChanged && remoteChanged) {
          if (record) {
            ops.push({ action: 'conflict', path, local, remote: rem, remoteKey });
          } else if (rem.mtime >= local.stat.mtime) {
            ops.push({ action: 'pull', path, local, remote: rem, remoteKey });
          } else {
            ops.push({ action: 'push', path, local });
          }
        } else if (localChanged) {
          ops.push({ action: 'push', path, local });
        } else if (remoteChanged) {
          ops.push({ action: 'pull', path, local, remote: rem, remoteKey });
        }
      } else if (record && !remoteChanged) {
        ops.push({ action: 'delete-remote', path, remote: rem, remoteKey });
      } else {
        ops.push({ action: 'pull', path, remote: rem, remoteKey });
      }
    } else {
      if (!local) {
        if (record) ops.push({ action: 'forget', path });
        continue;
      }
      const localChanged = !record || local.stat.mtime > record.localMtime;
      if (localChanged) {
        ops.push({ action: 'push', path, local });
      } else {
        ops.push({ action: 'delete-local', path, local });
      }
    }
  }
  return ops;
}

/**
 * Case-variant lookup used at write time: a remote path whose ASCII-case
 * variant is occupied by a DIFFERENT local file must never be written under
 * its own name on case-insensitive filesystems.
 */
export function findCaseVariant(path: string, localPaths: Iterable<string>): string | null {
  const lower = path.toLowerCase();
  for (const p of localPaths) {
    if (p !== path && p.toLowerCase() === lower) return p;
  }
  return null;
}

/**
 * PROB-2 decision: does an authenticated packet version violate the journal's
 * history? Returns a human-readable refusal reason, or null when the pull may
 * proceed.
 */
export function rollbackReason(
  recordVersion: number | undefined,
  packetVersion: number,
): string | null {
  if (recordVersion === undefined || recordVersion <= 0) return null;
  if (packetVersion === 0) {
    return (
      `Rollback detected: the file arrived as a pre-v3 packet after version ` +
      `${recordVersion} was already synced — refusing to overwrite local state.`
    );
  }
  if (packetVersion < recordVersion) {
    return (
      `Rollback detected: the file arrived as version ${packetVersion}, but this device ` +
      `already synced version ${recordVersion} — refusing to overwrite local state.`
    );
  }
  return null;
}

/**
 * Lightweight count of remote changes relative to the local journal, without
 * requiring the E2EE password (used in locked session-only mode).
 */
export function countPendingRemoteChanges(
  remoteFiles: Record<string, RemoteFileInfo>,
  journal: Record<string, SyncRecord>,
  configJournal?: Record<string, SyncRecord>,
): number {
  let count = 0;
  for (const [rawPath, info] of Object.entries(remoteFiles)) {
    if (!info) continue;
    const path = canonicalPath(rawPath);
    if (isVerifierPath(path)) continue;
    const rec = path.startsWith('config/')
      ? configJournal?.[path]
      : journal[path];
    if (rec?.ignored) continue;
    if (info.deleted) {
      if (rec) count++;
    } else if (!rec || rec.remoteHash !== info.hash) {
      count++;
    }
  }
  return count;
}
