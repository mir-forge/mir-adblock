/**
 * Data-directory resolution for the main process.
 *
 * Everything the plugin persists on disk lives under
 * `<MIR userData>/plugin-data/mir-adblock` (override: `MIR_ADBLOCK_DATA_DIR`):
 *
 *   engine.bin          serialized @ghostery/adblocker engine (binary)
 *   engine-meta.json    engine metadata + per-source ETag/Last-Modified/fetchedAt
 *   sources/<id>.txt    raw filter-list text of each source (last successful download)
 *
 * Small user-facing state (enabled switch, whitelist, stats) lives in MIR's plugin
 * `ctx.store` instead — see `AdblockStore`.
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function expandHome(targetPath, home = homedir()) {
  const raw = String(targetPath ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return raw;
}

/**
 * @param {{ env?: Record<string, string|undefined>, userData?: string, home?: string }} [options]
 */
export function resolveAdblockDataDir({ env = process.env, userData = '', home = homedir() } = {}) {
  const explicit = String(env?.MIR_ADBLOCK_DATA_DIR ?? '').trim();
  if (explicit && !explicit.includes('${')) {
    const expanded = expandHome(explicit, home);
    if (expanded) return resolve(expanded);
  }
  if (userData) return join(userData, 'plugin-data', 'mir-adblock');
  return join(home, '.mir', 'plugin-data', 'mir-adblock');
}
