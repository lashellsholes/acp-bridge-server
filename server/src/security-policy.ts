import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_DIR,
  PLUGINS_DIR,
  isPathWithinRoot,
  resolveRealPathWithMissingSuffix,
} from './config.js';

/**
 * Single authoritative security policy for protected control files, sensitive paths,
 * ripgrep exclusions, and ReDoS linear-safety checks.
 *
 * Consumed by permission-guard, coding-tools, and audit-logger so policy lists
 * can never drift across plugins.
 */

export const PROTECTED_CORE_CONTROL_FILES = new Set([
  'token',
  'config.json',
  'plugins.json',
  'session-states.json',
]);

export const SENSITIVE_FILENAMES = new Set([
  '.env',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
]);

// Principle 2: .env AND ALL .env.* (including .env.example, .env.sample, .env.template — ZERO exceptions!)
export const DEFAULT_PROTECTED_PATH_PATTERNS: readonly string[] = [
  '(?:^|/)\\.ssh(?:/|$)',
  '(?:^|/)id_rsa(?:\\.pub)?$',
  '(?:^|/)id_ed25519(?:\\.pub)?$',
  '(?:^|/)\\.config/acp-bridge-server(?:/|$)',
  '(?:^|/)acp-bridge-server/(?:token|config\\.json|plugins\\.json|session-states\\.json|plugins(?:/|$))',
  '(?:^|/)\\.env(?:\\.[^/]+)?$',
];

const DEFAULT_PROTECTED_PATH_REGEXES = DEFAULT_PROTECTED_PATH_PATTERNS.map(
  (pattern) => new RegExp(pattern, 'i'),
);

interface ProtectedConfigState {
  realConfigDir: string;
  realPluginsDir: string;
  realControlFiles: ReadonlySet<string>;
}

let cachedEnvKey: string | null = null;
let cachedState: ProtectedConfigState | null = null;

function getProtectedConfigState(): ProtectedConfigState {
  const envConfig = process.env.ACP_CONFIG_DIR ?? '';
  const envPlugins = process.env.ACP_PLUGINS_DIR ?? '';
  const envConfigPath = process.env.ACP_CONFIG_PATH ?? '';
  const envTokenPath = process.env.ACP_TOKEN_PATH ?? '';
  const envPluginsConfigPath = process.env.ACP_PLUGINS_CONFIG_PATH ?? '';
  const envSessionStatesPath = process.env.ACP_SESSION_STATES_PATH ?? '';
  const envKey = [
    envConfig,
    envPlugins,
    envConfigPath,
    envTokenPath,
    envPluginsConfigPath,
    envSessionStatesPath,
  ].join('\0');
  if (cachedState && cachedEnvKey === envKey) {
    return cachedState;
  }

  const rawConfigDir = envConfig || CONFIG_DIR;
  const rawPluginsDir = envPlugins || (envConfig ? path.join(envConfig, 'plugins') : PLUGINS_DIR);
  const realConfigDir = resolveRealPathWithMissingSuffix(rawConfigDir);
  const realPluginsDir = resolveRealPathWithMissingSuffix(rawPluginsDir);

  const realControlFiles = new Set<string>();
  const addControlFile = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      realControlFiles.add(resolveRealPathWithMissingSuffix(trimmed));
    } catch {
      // ignore unresolvable override safely
    }
  };

  addControlFile(envConfigPath || path.join(rawConfigDir, 'config.json'));
  addControlFile(envTokenPath || path.join(rawConfigDir, 'token'));
  addControlFile(envPluginsConfigPath || path.join(rawConfigDir, 'plugins.json'));
  addControlFile(envSessionStatesPath || path.join(rawConfigDir, 'session-states.json'));

  const resolved: ProtectedConfigState = {
    realConfigDir,
    realPluginsDir,
    realControlFiles,
  };
  cachedEnvKey = envKey;
  cachedState = resolved;
  return resolved;
}

export function getProtectedConfigDirs(): { realConfigDir: string; realPluginsDir: string } {
  const { realConfigDir, realPluginsDir } = getProtectedConfigState();
  return { realConfigDir, realPluginsDir };
}

export function getProtectedControlFilePaths(): ReadonlySet<string> {
  return getProtectedConfigState().realControlFiles;
}

function matchesSensitiveLexicalPath(targetPath: string): boolean {
  const norm = targetPath.replace(/\\/g, '/');
  const base = path.basename(targetPath).toLowerCase();
  if (SENSITIVE_FILENAMES.has(base) || base.startsWith('.env.')) {
    return true;
  }
  return DEFAULT_PROTECTED_PATH_REGEXES.some((re) => re.test(norm));
}

function isProtectedPathInState(targetPath: string, state: ProtectedConfigState): boolean {
  return (
    isPathWithinRoot(targetPath, state.realConfigDir) ||
    isPathWithinRoot(targetPath, state.realPluginsDir) ||
    state.realControlFiles.has(targetPath)
  );
}

export function buildRipgrepSensitiveGlobs(realRoot: string): string[] {
  const normRoot = resolveRealPathWithMissingSuffix(realRoot);
  const { realConfigDir, realPluginsDir, realControlFiles } = getProtectedConfigState();
  // Use case-insensitive --iglob so uppercase variants (ID_RSA, .ENV, etc.) are excluded on Linux (F-28)
  const globs: string[] = [
    '--iglob',
    '!.ssh/**',
    '--iglob',
    '!**/.ssh/**',
    '--iglob',
    '!.env.*',
    '--iglob',
    '!**/.env.*',
    '--iglob',
    '!.config/acp-bridge-server/**',
    '--iglob',
    '!**/.config/acp-bridge-server/**',
    '--iglob',
    '!acp-bridge-server/plugins/**',
    '--iglob',
    '!**/acp-bridge-server/plugins/**',
  ];

  for (const fname of SENSITIVE_FILENAMES) {
    globs.push('--iglob', `!${fname}`, '--iglob', `!**/${fname}`);
  }
  for (const ctrl of PROTECTED_CORE_CONTROL_FILES) {
    globs.push('--iglob', `!acp-bridge-server/${ctrl}`, '--iglob', `!**/acp-bridge-server/${ctrl}`);
  }

  for (const protectedDir of [realConfigDir, realPluginsDir]) {
    if (isPathWithinRoot(protectedDir, normRoot) && protectedDir !== normRoot) {
      const rel = path.relative(normRoot, protectedDir).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) {
        globs.push('--iglob', `!${rel}/**`, '--iglob', `!${rel}`);
      }
    }
  }

  for (const ctrlFile of realControlFiles) {
    if (isPathWithinRoot(ctrlFile, normRoot) && ctrlFile !== normRoot) {
      const rel = path.relative(normRoot, ctrlFile).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) {
        globs.push('--iglob', `!${rel}`);
      }
    }
  }

  return globs;
}

export function isSensitiveSearchPathSync(fullPath: string): boolean {
  if (matchesSensitiveLexicalPath(fullPath)) {
    return true;
  }
  const state = getProtectedConfigState();
  if (isProtectedPathInState(fullPath, state)) {
    return true;
  }
  try {
    const resolved = resolveRealPathWithMissingSuffix(fullPath);
    if (isProtectedPathInState(resolved, state)) {
      return true;
    }
    if (matchesSensitiveLexicalPath(resolved)) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export async function isSensitiveSearchPathAsync(fullPath: string): Promise<boolean> {
  if (matchesSensitiveLexicalPath(fullPath)) {
    return true;
  }
  const state = getProtectedConfigState();
  if (isProtectedPathInState(fullPath, state)) {
    return true;
  }
  try {
    let resolved: string;
    try {
      resolved = await fs.promises.realpath(fullPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        resolved = resolveRealPathWithMissingSuffix(fullPath);
      } else {
        return true;
      }
    }
    if (isProtectedPathInState(resolved, state)) {
      return true;
    }
    if (matchesSensitiveLexicalPath(resolved)) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export function isPotentiallyUnsafeRegex(pattern: string): boolean {
  if (pattern.length > 200) return true;
  // Reject lookarounds, backreferences, quantified groups (including alternations & nested parens),
  // brace quantifiers, and multiple unescaped unbounded quantifiers (e.g. `.*.*!`, `a+a+b`)
  if (
    /\(\?[=!<]/.test(pattern) ||
    /\\[1-9]/.test(pattern) ||
    /\)([+*?]|\{\d)/.test(pattern) ||
    /\{[\d,]+\}/.test(pattern)
  ) {
    return true;
  }
  const stripped = pattern.replace(/\\./g, '').replace(/\[[^\]]*\]/g, '');
  if ((stripped.match(/[+*]/g)?.length ?? 0) > 1) {
    return true;
  }
  if ((stripped.match(/\?/g)?.length ?? 0) > 2) {
    return true;
  }
  if ((stripped.match(/\|/g)?.length ?? 0) > 3 || (stripped.match(/\(/g)?.length ?? 0) > 2) {
    return true;
  }
  return false;
}
