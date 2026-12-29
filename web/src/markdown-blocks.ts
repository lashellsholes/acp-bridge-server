export type MarkdownSegment =
  | { kind: 'prose'; text: string }
  | { kind: 'code'; lang: string; code: string; closed: boolean };

interface FenceInfo {
  char: '`' | '~';
  len: number;
  lang: string;
}

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function matchOpeningFence(line: string): FenceInfo | null {
  const m = OPEN_FENCE_RE.exec(line);
  if (!m) return null;
  const marker = m[1];
  const char = marker[0] as '`' | '~';
  const info = m[2];
  // CommonMark §4.5: backtick fence info strings cannot contain backticks
  if (char === '`' && info.includes('`')) return null;
  return { char, len: marker.length, lang: info.trim() };
}

function isClosingFence(line: string, char: '`' | '~', minLen: number): boolean {
  let i = 0;
  const len = line.length;
  // CommonMark §4.5: up to 3 leading spaces
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i += 1;
  const start = i;
  const code = char.charCodeAt(0);
  while (i < len && line.charCodeAt(i) === code) i += 1;
  if (i - start < minLen) return false;
  // Only optional trailing spaces or tabs
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
    i += 1;
  }
  return true;
}

/**
 * Split streaming Markdown text in O(N) into invariant completed top-level blocks
 * (`stableBlocks`) and the active trailing block (`activeTail`), tracking
 * CommonMark backtick/tilde code fences so open fences are never split mid-block.
 */
export function splitStableMarkdownBlocks(text: string): {
  stableBlocks: string[];
  activeTail: string;
} {
  if (!text) return { stableBlocks: [], activeTail: '' };

  const stableBlocks: string[] = [];
  const len = text.length;
  let pos = 0;
  let blockStart = -1;
  let blockEnd = 0;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : len;
    const nextPos = nl >= 0 ? nl + 1 : len;
    const contentEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = text.slice(pos, contentEnd);

    if (fenceChar !== null) {
      blockEnd = contentEnd;
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
    } else if (nl >= 0 && line.trim() === '') {
      if (blockStart >= 0) {
        stableBlocks.push(text.slice(blockStart, blockEnd));
        blockStart = -1;
      }
    } else {
      const open = matchOpeningFence(line);
      if (open) {
        fenceChar = open.char;
        fenceLen = open.len;
      }
      if (blockStart < 0 && line.trim() !== '') {
        blockStart = pos;
      }
      if (blockStart >= 0) {
        blockEnd = contentEnd;
      }
    }

    pos = nextPos;
  }

  return {
    stableBlocks,
    activeTail: blockStart >= 0 ? text.slice(blockStart) : '',
  };
}

/**
 * Segment a Markdown block in O(N) into prose and fenced code blocks (supporting
 * backtick/tilde fences, >=3-char nested fences, and unclosed streaming fences).
 */
export function splitMarkdownBlockSegments(text: string): MarkdownSegment[] {
  if (!text) return [];

  const segments: MarkdownSegment[] = [];
  const proseLines: string[] = [];
  let openFence: { char: '`' | '~'; len: number; lang: string; lines: string[] } | null = null;

  const flushProse = () => {
    if (proseLines.length === 0) return;
    segments.push({ kind: 'prose', text: proseLines.join('\n') });
    proseLines.length = 0;
  };

  const len = text.length;
  let pos = 0;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : len;
    const nextPos = nl >= 0 ? nl + 1 : len;
    const contentEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = text.slice(pos, contentEnd);

    if (openFence) {
      if (isClosingFence(line, openFence.char, openFence.len)) {
        segments.push({
          kind: 'code',
          lang: openFence.lang,
          code: openFence.lines.join('\n'),
          closed: true,
        });
        openFence = null;
      } else {
        openFence.lines.push(line);
      }
    } else {
      const open = matchOpeningFence(line);
      if (open) {
        flushProse();
        openFence = { char: open.char, len: open.len, lang: open.lang, lines: [] };
      } else {
        proseLines.push(line);
      }
    }

    pos = nextPos;
  }

  if (openFence) {
    segments.push({
      kind: 'code',
      lang: openFence.lang,
      code: openFence.lines.join('\n'),
      closed: false,
    });
  } else {
    flushProse();
  }

  return segments;
}
