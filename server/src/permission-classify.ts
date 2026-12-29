/**
 * Pure, zero-Node-dependency authoritative ACP permission classifier shared by
 * BOTH `server/` and `web/` (F-01, F-04, F-20).
 *
 * Security invariant (Positive Allowlist, default fail-closed):
 * `isPermissionRequestMutating` defaults to `true` and returns `false` ONLY when:
 *   1. `kind` is strictly `'read' | 'search' | 'think'`, AND
 *   2. if `toolName` is non-empty, its camelCase-normalized snake_case form is in
 *      `SAFE_READONLY_TOOL_NAMES`, AND
 *   3. `rawInput` is `undefined`/`null` OR a plain object whose EVERY defined key
 *      belongs strictly to `SAFE_READONLY_INPUT_KEYS` (with nested `files`/`locations`
 *      items restricted to safe read-only descriptor keys).
 */

export type PermissionOptionClass =
  | 'allow_once'
  | 'allow_always'
  | 'reject_once'
  | 'reject_always'
  | 'cancel'
  | 'unknown';

export interface PermissionOptionLike {
  optionId: string;
  name?: string;
  kind?: string;
}

export function normalizeToolNameToSnake(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[\s./:-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

export const SAFE_READONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'read',
  'view_file',
  'get_file',
  'read_text_file',
  'cat',
  'ls',
  'list_files',
  'list_directory',
  'glob',
  'grep',
  'search',
  'find',
  'find_files',
  'ripgrep',
  'think',
  'plan',
  'reason',
  'read_spill',
]);

export const SAFE_READONLY_INPUT_KEYS: ReadonlySet<string> = new Set([
  'path',
  'file_path',
  'filePath',
  'filename',
  'dir',
  'directory',
  'paths',
  'files',
  'locations',
  'cwd',
  'query',
  'pattern',
  'regex',
  'glob',
  'include',
  'exclude',
  'start_line',
  'end_line',
  'startLine',
  'endLine',
  'offset',
  'limit',
  'max_results',
  'maxResults',
  'max_hits',
  'maxHits',
  'depth',
  'max_depth',
  'maxDepth',
  'recursive',
  'case_sensitive',
  'caseSensitive',
  'context',
  'before',
  'after',
  'encoding',
  'thought',
  'reasoning',
  'summary',
  'line',
  'column',
  'target',
]);

const SAFE_READONLY_FILE_ITEM_KEYS: ReadonlySet<string> = new Set([
  'path',
  'file_path',
  'filePath',
  'filename',
  'line',
  'start_line',
  'end_line',
  'startLine',
  'endLine',
]);

const ITEM_PATH_KEYS = [
  'path',
  'file_path',
  'filePath',
  'filename',
  'destination',
  'dest',
  'dst',
  'to',
  'source',
  'src',
  'from',
  'old_path',
  'oldPath',
  'new_path',
  'newPath',
  'move_path',
  'movePath',
  'dir',
  'directory',
] as const;

const NESTED_PATH_ARRAY_KEYS = [
  'locations',
  'paths',
  'files',
  'edits',
  'operations',
  'changes',
] as const;

const PATCH_PAYLOAD_KEYS = ['patch', 'diff', 'input', 'unified_diff', 'unifiedDiff'] as const;
const GLOB_PATH_KEYS = ['glob', 'include', 'pattern'] as const;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TRAVERSAL_GLOB_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const MAX_GLOB_BRACE_EXPANSIONS = 16;
const SENSITIVE_ENV_SEG_RE = /^(?:\*|\?)?\.env(?:$|\.|[*?[])/i;
const SENSITIVE_SSH_SEG_RE = /^\.ssh(?:$|[*?[])/i;
const SENSITIVE_KEY_SEG_RE = /^(?:id_rsa|id_ed25519)(?:$|\.pub$|[*?[])/i;
const SENSITIVE_CONFIG_SEG_RE = /^acp-bridge-server(?:$|[*?[])/i;
const DIFF_ISO_TS_RE =
  /[ \t]+\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:[ \t]*(?:Z|[+-]\d{2}:?\d{2}))?[ \t]*$/;
const DIFF_CTIME_TS_RE =
  /[ \t]+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[ \t]+[A-Z][a-z]{2}[ \t]+\d{1,2}[ \t]+\d{2}:\d{2}:\d{2}(?:[ \t]+\d{4})?[ \t]*$/;
const GIT_C_ESCAPES: Record<string, number> = {
  '"': 0x22,
  '\\': 0x5c,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

function matchSensitiveGlobSegment(seg: string): string | null {
  if (!seg) return null;
  if (SENSITIVE_ENV_SEG_RE.test(seg)) return '.env';
  if (SENSITIVE_SSH_SEG_RE.test(seg)) return '.ssh';
  if (SENSITIVE_KEY_SEG_RE.test(seg)) {
    return seg.toLowerCase().startsWith('id_ed25519') ? 'id_ed25519' : 'id_rsa';
  }
  if (SENSITIVE_CONFIG_SEG_RE.test(seg)) return '.config/acp-bridge-server';
  return null;
}

function expandGlobBraces(raw: string, recDepth = 0): { expanded: string[]; needsFallback: boolean } {
  if (!raw.includes('{') && !raw.includes('}')) {
    return { expanded: [raw], needsFallback: false };
  }
  if (recDepth >= 4) {
    return { expanded: [raw], needsFallback: true };
  }
  let results = [''];
  let needsFallback = false;
  let i = 0;
  while (i < raw.length) {
    const open = raw.indexOf('{', i);
    if (open === -1) {
      const tail = raw.slice(i);
      if (tail.includes('}')) needsFallback = true;
      for (let r = 0; r < results.length; r++) results[r] += tail;
      break;
    }
    if (open > i) {
      const chunk = raw.slice(i, open);
      if (chunk.includes('}')) needsFallback = true;
      for (let r = 0; r < results.length; r++) results[r] += chunk;
    }
    let depth = 1;
    let j = open + 1;
    const alts: string[] = [];
    let segStart = open + 1;
    while (j < raw.length && depth > 0) {
      const ch = raw[j];
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          alts.push(raw.slice(segStart, j));
          break;
        }
      } else if (ch === ',' && depth === 1) {
        alts.push(raw.slice(segStart, j));
        segStart = j + 1;
      }
      j++;
    }
    if (depth !== 0) {
      needsFallback = true;
      const tail = raw.slice(open);
      for (let r = 0; r < results.length; r++) results[r] += tail;
      break;
    }
    if (alts.length <= 1) {
      needsFallback = true;
      const literal = raw.slice(open, j + 1);
      for (let r = 0; r < results.length; r++) results[r] += literal;
      i = j + 1;
      continue;
    }
    const expandedAlts: string[] = [];
    for (const alt of alts) {
      const sub = expandGlobBraces(alt, recDepth + 1);
      if (sub.needsFallback) needsFallback = true;
      for (const s of sub.expanded) {
        expandedAlts.push(s);
        if (expandedAlts.length >= MAX_GLOB_BRACE_EXPANSIONS) {
          needsFallback = true;
          break;
        }
      }
      if (expandedAlts.length >= MAX_GLOB_BRACE_EXPANSIONS) break;
    }
    const next: string[] = [];
    for (const prefix of results) {
      for (const alt of expandedAlts) {
        next.push(prefix + alt);
        if (next.length >= MAX_GLOB_BRACE_EXPANSIONS) {
          needsFallback = true;
          break;
        }
      }
      if (next.length >= MAX_GLOB_BRACE_EXPANSIONS) break;
    }
    results = next;
    i = j + 1;
  }
  return { expanded: results, needsFallback };
}

function analyzeGlobPattern(val: string): { unsafe: boolean; extracted: string[] } {
  if (CONTROL_CHAR_RE.test(val)) {
    return { unsafe: true, extracted: [val] };
  }
  const trimmed = val.trim();
  if (!trimmed) return { unsafe: false, extracted: [] };

  const extracted: string[] = [];
  const seen = new Set<string>();
  const addExtracted = (p: string) => {
    const clean = p.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    extracted.push(clean);
  };

  let unsafe = false;
  const inspectCandidate = (cand: string, checkLeadingAbs: boolean) => {
    const c = cand.trim();
    if (!c) return;
    const norm = c.replace(/\\/g, '/');
    const isAbs =
      checkLeadingAbs &&
      (c.startsWith('/') || c.startsWith('\\') || c.startsWith('~') || WINDOWS_DRIVE_RE.test(c));
    const hasTrav = TRAVERSAL_GLOB_RE.test(c);
    if (isAbs || hasTrav) {
      unsafe = true;
      addExtracted(WINDOWS_DRIVE_RE.test(c) ? `\x00${norm}` : norm);
    }
    for (const seg of norm.split('/')) {
      const sensitive = matchSensitiveGlobSegment(seg);
      if (sensitive) {
        unsafe = true;
        addExtracted(sensitive);
      }
    }
  };

  const { expanded, needsFallback } = expandGlobBraces(trimmed);
  for (const alt of expanded) {
    inspectCandidate(alt, true);
  }
  if (needsFallback) {
    // Fail closed whenever brace expansion overflows, exceeds max nesting depth, is unclosed, or is single-item
    unsafe = true;
    addExtracted('\x00unsafe-brace-glob');
  }

  return { unsafe, extracted };
}

function hasTraversalOrAbsoluteGlob(val: string): boolean {
  return analyzeGlobPattern(val).unsafe;
}

export function extractToolCallName(tc: unknown): string | undefined {
  if (!tc || typeof tc !== 'object') return undefined;
  const obj = tc as Record<string, unknown>;
  if (typeof obj.name === 'string' && obj.name.trim()) {
    return obj.name.trim();
  }
  if (typeof obj.toolName === 'string' && obj.toolName.trim()) {
    return obj.toolName.trim();
  }
  return undefined;
}

export function extractToolCallLocations(tc: unknown): Array<{ path: string; line?: number }> {
  if (!tc || typeof tc !== 'object') return [];
  const obj = tc as Record<string, unknown>;
  const out: Array<{ path: string; line?: number }> = [];
  const seen = new Set<string>();
  const pushLoc = (rawPath: unknown, rawLine?: unknown) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const key = `${rawPath}\0${typeof rawLine === 'number' ? rawLine : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(typeof rawLine === 'number' ? { path: rawPath, line: rawLine } : { path: rawPath });
  };
  if (Array.isArray(obj.locations)) {
    for (const loc of obj.locations) {
      if (typeof loc === 'string') {
        pushLoc(loc);
      } else if (loc && typeof loc === 'object') {
        const l = loc as Record<string, unknown>;
        pushLoc(l.path ?? l.file_path ?? l.filePath, l.line);
      }
    }
  }
  if (Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (item && typeof item === 'object') {
        const c = item as Record<string, unknown>;
        if (c.type === 'diff' && typeof c.path === 'string') {
          pushLoc(c.path);
        }
      }
    }
  }
  return out;
}

/**
 * Single authoritative classifier for ACP permission options.
 * Checks explicit `kind` first; only falls back to `optionId` when `kind` is absent/unrecognized,
 * checking cancel/reject/deny/disallow BEFORE exact `startsWith('allow')` (never `.includes('allow')`).
 */
export function classifyPermissionOption(opt: PermissionOptionLike): PermissionOptionClass {
  const lowerKind = (opt.kind || '').trim().toLowerCase();
  if (lowerKind) {
    if (lowerKind === 'allow_once') return 'allow_once';
    if (lowerKind === 'allow_always') return 'allow_always';
    if (lowerKind === 'reject_once') return 'reject_once';
    if (lowerKind === 'reject_always') return 'reject_always';
    if (lowerKind.startsWith('allow')) return lowerKind.includes('always') ? 'allow_always' : 'allow_once';
    if (lowerKind.startsWith('reject')) return lowerKind.includes('always') ? 'reject_always' : 'reject_once';
    if (lowerKind.startsWith('cancel')) return 'cancel';
  }

  const lowerId = (opt.optionId || '').trim().toLowerCase();
  if (!lowerId) return 'unknown';
  if (lowerId.includes('cancel')) {
    return 'cancel';
  }
  if (
    lowerId.includes('reject') ||
    lowerId.includes('deny') ||
    lowerId.includes('disallow')
  ) {
    return lowerId.includes('always') ? 'reject_always' : 'reject_once';
  }
  if (lowerId.startsWith('allow')) {
    return lowerId.includes('always') ? 'allow_always' : 'allow_once';
  }
  return 'unknown';
}

export function selectPermissionOption(
  options: readonly PermissionOptionLike[] | undefined,
  outcome: 'allow' | 'reject' | 'cancel',
  opts?: { preferredOptionId?: string; allowAlwaysFallback?: boolean },
): string | undefined {
  if (outcome === 'cancel' || !Array.isArray(options) || options.length === 0) {
    return undefined;
  }

  const matchesPolarity = (cls: PermissionOptionClass): boolean => {
    if (outcome === 'allow') {
      return cls === 'allow_once' || cls === 'allow_always';
    }
    return cls === 'reject_once' || cls === 'reject_always';
  };

  if (opts?.preferredOptionId) {
    const preferred = options.find((o) => o.optionId === opts.preferredOptionId);
    if (preferred && matchesPolarity(classifyPermissionOption(preferred))) {
      return preferred.optionId;
    }
  }

  if (outcome === 'allow') {
    const allowOnce = options.find((o) => classifyPermissionOption(o) === 'allow_once');
    if (allowOnce) return allowOnce.optionId;
    if (opts?.allowAlwaysFallback) {
      const allowAlways = options.find((o) => classifyPermissionOption(o) === 'allow_always');
      if (allowAlways) return allowAlways.optionId;
    }
    return undefined;
  }

  const rejectOnce = options.find((o) => classifyPermissionOption(o) === 'reject_once');
  if (rejectOnce) return rejectOnce.optionId;
  const rejectAlways = options.find((o) => classifyPermissionOption(o) === 'reject_always');
  return rejectAlways?.optionId;
}

export function buildAcpPermissionOutcome(
  options: readonly PermissionOptionLike[] | undefined,
  outcome: 'allow' | 'reject' | 'cancel',
  opts?: { preferredOptionId?: string; allowAlwaysFallback?: boolean },
): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  const optionId = selectPermissionOption(options, outcome, opts);
  return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isSafeReadonlyFileItem(item: unknown): boolean {
  if (item === undefined || item === null) return true;
  if (typeof item === 'string') return true;
  if (!isPlainObject(item)) return false;
  for (const [k, v] of Object.entries(item)) {
    if (v === undefined || v === null) continue;
    if (!SAFE_READONLY_FILE_ITEM_KEYS.has(k)) return false;
    if (typeof v !== 'string' && typeof v !== 'number') return false;
  }
  return true;
}

/**
 * Positive-allowlist check on `rawInput` (fail-closed): returns `true` if `rawInput` is
 * non-plain-object (e.g. raw command string/array) OR carries ANY key outside the closed
 * `SAFE_READONLY_INPUT_KEYS` allowlist OR contains unexpected object payloads inside
 * `files`/`locations`/`paths`.
 */
export function hasCommandOrWritePayload(rawInput: unknown): boolean {
  if (rawInput === undefined || rawInput === null) return false;
  if (!isPlainObject(rawInput)) {
    if (typeof rawInput === 'string') return rawInput.trim().length > 0;
    if (Array.isArray(rawInput)) {
      return rawInput.some((item) =>
        typeof item === 'string' ? item.trim().length > 0 : item !== undefined && item !== null,
      );
    }
    return true;
  }
  for (const [key, val] of Object.entries(rawInput)) {
    if (val === undefined || val === null) continue;
    if (!SAFE_READONLY_INPUT_KEYS.has(key)) {
      return true;
    }
    if (key === 'files' || key === 'locations' || key === 'paths') {
      // Strict shape match: array-typed path keys MUST be arrays in readonly mode (fail-closed on scalar string)
      if (!Array.isArray(val)) return true;
      for (const item of val) {
        if (!isSafeReadonlyFileItem(item)) return true;
      }
      continue;
    }
    if (key === 'include' || key === 'exclude') {
      if (typeof val === 'string') {
        if (hasTraversalOrAbsoluteGlob(val)) return true;
        continue;
      }
      if (Array.isArray(val) && val.every((item) => typeof item === 'string')) {
        if (val.some((item) => hasTraversalOrAbsoluteGlob(item))) return true;
        continue;
      }
      return true;
    }
    if (key === 'pattern' || key === 'glob') {
      if (typeof val !== 'string') return true;
      if (hasTraversalOrAbsoluteGlob(val)) return true;
      continue;
    }
    if (typeof val === 'object') {
      // All remaining safe keys (path, file_path, dir, cwd, query, etc.) MUST be scalar primitives
      return true;
    }
  }
  return false;
}

/**
 * Authoritative positive-allowlist mutating classifier for ACP permission requests (F-04, F-20).
 * Defaults to `true` (fail-closed) and returns `false` ONLY when:
 *   (a) `kind` is strictly `'read' | 'search' | 'think'`, AND
 *   (b) if `toolName` is non-empty, `normalizeToolNameToSnake(toolName)` is in `SAFE_READONLY_TOOL_NAMES`, AND
 *   (c) `rawInput` is `undefined`/`null` OR a plain object strictly matching `SAFE_READONLY_INPUT_KEYS`.
 */
export function isPermissionRequestMutating(
  kind: string | undefined,
  rawInput: unknown,
  toolName?: string,
): boolean {
  const lowerKind = String(kind || '').trim().toLowerCase();
  if (lowerKind !== 'read' && lowerKind !== 'search' && lowerKind !== 'think') {
    return true;
  }
  if (typeof toolName === 'string' && toolName.trim()) {
    const normalized = normalizeToolNameToSnake(toolName);
    if (!SAFE_READONLY_TOOL_NAMES.has(normalized)) {
      return true;
    }
  }
  if (rawInput !== undefined && rawInput !== null) {
    if (!isPlainObject(rawInput)) {
      return true;
    }
    if (hasCommandOrWritePayload(rawInput)) {
      return true;
    }
  }
  return false;
}

function decodeGitCQuotedPrefix(raw: string): { value: string; nextIdx: number } {
  const bytes: number[] = [];
  let i = 1; // skip opening '"'
  while (i < raw.length && raw[i] !== '"') {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const esc = raw[++i];
      if (esc >= '0' && esc <= '7') {
        let oct = esc;
        while (oct.length < 3 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
          oct += raw[++i];
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
      } else if (Object.prototype.hasOwnProperty.call(GIT_C_ESCAPES, esc)) {
        bytes.push(GIT_C_ESCAPES[esc]);
      } else {
        for (const b of UTF8_ENCODER.encode(esc)) bytes.push(b);
      }
    } else {
      const code = ch.charCodeAt(0);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        for (const b of UTF8_ENCODER.encode(ch)) bytes.push(b);
      }
    }
    i++;
  }
  return { value: UTF8_DECODER.decode(new Uint8Array(bytes)), nextIdx: i < raw.length ? i + 1 : i };
}

function cleanDiffHeaderPath(raw: string, stripGitPrefix: boolean): string | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    trimmed = decodeGitCQuotedPrefix(trimmed).value.trim();
  } else {
    trimmed = trimmed.split('\t')[0].replace(DIFF_ISO_TS_RE, '').replace(DIFF_CTIME_TS_RE, '').trim();
  }
  if (!trimmed || trimmed === '/dev/null') return null;
  if (stripGitPrefix && (trimmed.startsWith('a/') || trimmed.startsWith('b/'))) {
    trimmed = trimmed.slice(2);
  }
  if (!trimmed || trimmed === '/dev/null') return null;
  return trimmed;
}

function extractDiffGitPair(rest: string, pushPath: (val: unknown) => void): void {
  const s = rest.trim();
  if (!s) return;
  if (s.includes('"')) {
    let idx = 0;
    for (let n = 0; n < 2 && idx < s.length; n++) {
      while (idx < s.length && (s[idx] === ' ' || s[idx] === '\t')) idx++;
      if (idx >= s.length) break;
      if (s[idx] === '"') {
        const { value, nextIdx } = decodeGitCQuotedPrefix(s.slice(idx));
        let cleaned = value.trim();
        if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) cleaned = cleaned.slice(2);
        if (cleaned && cleaned !== '/dev/null') pushPath(cleaned);
        idx += nextIdx;
      } else {
        let end = idx;
        while (end < s.length && s[end] !== ' ' && s[end] !== '\t') end++;
        const cleaned = cleanDiffHeaderPath(s.slice(idx, end), true);
        if (cleaned) pushPath(cleaned);
        idx = end;
      }
    }
    return;
  }
  const bSep = s.indexOf(' b/');
  if (s.startsWith('a/') && bSep > 0) {
    const p1 = cleanDiffHeaderPath(s.slice(0, bSep), true);
    const p2 = cleanDiffHeaderPath(s.slice(bSep + 1), true);
    if (p1) pushPath(p1);
    if (p2) pushPath(p2);
    return;
  }
  for (const part of s.split(/[ \t]+/).slice(0, 2)) {
    const cleaned = cleanDiffHeaderPath(part, true);
    if (cleaned) pushPath(cleaned);
  }
}

function extractPatchHeaderPaths(rawPatch: string, pushPath: (val: unknown) => void): void {
  // apply_patch headers: *** Update File: / *** Add File: / *** Delete File: / *** Move to:
  for (const m of rawPatch.matchAll(
    /^\*\*\*[ \t]+(?:Update File|Add File|Delete File|Move to):[ \t]*([^\r\n]+)$/gm,
  )) {
    const cleaned = cleanDiffHeaderPath(m[1], false);
    if (cleaned) pushPath(cleaned);
  }
  // unified diff headers: --- a/... and +++ b/... (handles Git C-quoted paths & tab/space timestamps)
  for (const m of rawPatch.matchAll(/^(?:\+\+\+|---)[ \t]+([^\r\n]+)$/gm)) {
    const rawField = m[1].trim();
    const cleaned = cleanDiffHeaderPath(rawField, true);
    if (cleaned) pushPath(cleaned);
    if (!rawField.startsWith('"') && cleaned && /[ \t]/.test(cleaned)) {
      const firstTok = cleanDiffHeaderPath(rawField.split(/[ \t]+/)[0], true);
      if (firstTok) pushPath(firstTok);
    }
  }
  // diff --git a/<p1> b/<p2> (including C-quoted forms)
  for (const m of rawPatch.matchAll(/^diff --git[ \t]+([^\r\n]+)$/gm)) {
    extractDiffGitPair(m[1], pushPath);
  }
  // git rename / copy / Index headers
  for (const m of rawPatch.matchAll(/^(?:(?:rename|copy)[ \t]+(?:from|to)|Index:)[ \t]+([^\r\n]+)$/gm)) {
    const cleaned = cleanDiffHeaderPath(m[1], false);
    if (cleaned) pushPath(cleaned);
  }
}

function extractPathsFromObject(obj: Record<string, unknown>, pushPath: (val: unknown) => void): void {
  const pushScalarOrArray = (val: unknown): void => {
    if (typeof val === 'string') {
      pushPath(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') pushPath(item);
      }
    }
  };
  for (const key of ITEM_PATH_KEYS) {
    pushScalarOrArray(obj[key]);
  }
  if (
    obj.replacement === undefined &&
    obj.old_string === undefined &&
    obj.new_string === undefined
  ) {
    pushScalarOrArray(obj.target);
  }
}

export function extractPermissionPathCandidates(
  rawInput: unknown,
  locations?: Array<{ path: string; line?: number }>,
): string[] {
  const rawArgs =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const out: string[] = [];
  const seen = new Set<string>();
  const pushPath = (val: unknown) => {
    if (typeof val !== 'string' || !val.trim()) return;
    if (seen.has(val)) return;
    seen.add(val);
    out.push(val);
  };

  // Deliberately EXCLUDE 'cwd' so working-directory metadata never counts as a verified target path (F-06).
  extractPathsFromObject(rawArgs, pushPath);

  if (Array.isArray(locations)) {
    for (const loc of locations as unknown[]) {
      if (typeof loc === 'string') {
        pushPath(loc);
      } else if (loc && typeof loc === 'object' && !Array.isArray(loc)) {
        const l = loc as Record<string, unknown>;
        pushPath(l.path);
        pushPath(l.file_path);
        pushPath(l.filePath);
      }
    }
  }

  const extractNestedEntry = (entry: unknown, depth = 0): void => {
    if (depth > 4 || entry === null || entry === undefined) return;
    if (typeof entry === 'string') {
      pushPath(entry);
    } else if (Array.isArray(entry)) {
      for (const sub of entry) extractNestedEntry(sub, depth + 1);
    } else if (isPlainObject(entry)) {
      extractPathsFromObject(entry, pushPath);
      for (const pk of PATCH_PAYLOAD_KEYS) {
        const rawPatch = entry[pk];
        if (typeof rawPatch === 'string' && rawPatch) {
          extractPatchHeaderPaths(rawPatch, pushPath);
        }
      }
    }
  };

  for (const arrKey of NESTED_PATH_ARRAY_KEYS) {
    const arr = rawArgs[arrKey];
    if (typeof arr === 'string' || Array.isArray(arr)) {
      extractNestedEntry(arr);
    } else if (isPlainObject(arr)) {
      for (const [keyPath, val] of Object.entries(arr)) {
        if (keyPath.startsWith('file://')) {
          try {
            pushPath(decodeURIComponent(new URL(keyPath).pathname));
          } catch {
            pushPath(keyPath);
          }
        } else {
          pushPath(keyPath);
        }
        extractNestedEntry(val, 1);
      }
    }
  }

  for (const patchKey of PATCH_PAYLOAD_KEYS) {
    const rawPatch = rawArgs[patchKey];
    if (typeof rawPatch === 'string' && rawPatch) {
      extractPatchHeaderPaths(rawPatch, pushPath);
    }
  }

  for (const globKey of GLOB_PATH_KEYS) {
    const val = rawArgs[globKey];
    if (typeof val === 'string') {
      const { unsafe, extracted } = analyzeGlobPattern(val);
      if (unsafe) {
        for (const p of extracted) pushPath(p);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          const { unsafe, extracted } = analyzeGlobPattern(item);
          if (unsafe) {
            for (const p of extracted) pushPath(p);
          }
        }
      }
    }
  }

  return out;
}
