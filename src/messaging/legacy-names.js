// Names used by installs made before the project was renamed to OpenCrew.
//
// Everything that still has to recognise an older install reads its old name
// from this module, so the compatibility surface stays in one place. Nothing
// new is ever written under these names. See docs/opencrew-rename-upgrade.md.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export const LEGACY_PLUGIN_ID = 'opencode-session-link';
export const LEGACY_DATA_DIR_NAME = 'session-link';
// Global the pre-rename plugin creates when it loads; used to detect both copies
// being registered in the same host.
export const LEGACY_POLLERS_GLOBAL = '__sessionLinkPollers';
export const LEGACY_LOG_NAMES = Object.freeze(['session-link.log', 'session-link.log.1']);

export const DATA_DIR_NAME = 'opencrew';
export const LOG_NAMES = Object.freeze(['opencrew.log', 'opencrew.log.1']);

// Current environment variable -> the name older installs used for it.
export const LEGACY_ENV_NAMES = Object.freeze({
  OPENCREW_DATA_DIR: 'SESSION_LINK_DATA_DIR',
  OPENCREW_MANAGER_MODEL: 'SESSION_CREW_MANAGER_MODEL',
  OPENCREW_ALT_MODEL: 'SESSION_CREW_ALT_MODEL',
});

/**
 * Read an OpenCrew environment variable, falling back to its pre-rename name.
 * Returns undefined only when neither is set, so callers that test for
 * "is any override set" keep their meaning for older configurations.
 */
export function readEnv(name, env = process.env) {
  if (env[name] !== undefined) return env[name];
  const legacy = LEGACY_ENV_NAMES[name];
  return legacy === undefined ? undefined : env[legacy];
}

/**
 * Pick the default mailbox directory name below `parent`
 * (~/.local/share/opencode). A fresh install uses `opencrew`. An upgraded
 * install whose mailbox still lives in the pre-rename `session-link` folder
 * keeps using it in place, so workers, assignments and permits carry over
 * without copying a live database. Once an `opencrew` folder exists it wins.
 */
export function defaultDataDirName(parent) {
  const isDir = name => {
    try { return lstatSync(join(parent, name), { throwIfNoEntry: false })?.isDirectory() === true; }
    catch { return false; }
  };
  if (isDir(DATA_DIR_NAME)) return DATA_DIR_NAME;
  if (isDir(LEGACY_DATA_DIR_NAME)) return LEGACY_DATA_DIR_NAME;
  return DATA_DIR_NAME;
}

/** The default mailbox directory for `home`, honouring an upgraded install. */
export function defaultDataDir(home) {
  const parent = join(home, '.local', 'share', 'opencode');
  return join(parent, defaultDataDirName(parent));
}

// Frozen wire format: OpenCode stores this prefix on every delivered message
// and de-duplicates retries by the full id. Changing it would re-deliver mail
// that was in flight during an upgrade. It is never shown in the UI.
export const NATIVE_MESSAGE_ID_PREFIX = 'msg_session_link_';
