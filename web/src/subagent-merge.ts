import { SubagentPendingPermission, SubagentRunRecord, SubagentRunStatus } from './types';

export interface SubagentDeltaPayload {
  id: string;
  seq?: number;
  status?: SubagentRunStatus;
  outputOffset?: unknown;
  outputDelta?: unknown;
  thoughtOffset?: unknown;
  thoughtDelta?: unknown;
  outputLength?: number;
  thoughtLength?: number;
  toolCalls?: Array<{ name: string; status: string }>;
  toolCallCount?: number;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  pendingPermission?: SubagentPendingPermission | null;
  error?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
}

export function mergeChunkAtOffset(current: string, offset: unknown, delta: unknown): string {
  const chunk = typeof delta === 'string' ? delta : '';
  if (!chunk) return current;
  if (typeof offset === 'number' && offset >= 0 && offset <= current.length) {
    if (offset + chunk.length <= current.length) return current;
    return current.slice(0, offset) + chunk;
  }
  return current + chunk;
}

function normalizeFullRecord(rec: SubagentRunRecord): SubagentRunRecord {
  if (rec.summaryOnly) return rec;
  return {
    ...rec,
    summaryOnly: undefined,
    outputLength: rec.outputLength ?? rec.output.length,
    thoughtLength: rec.thoughtLength ?? rec.thought.length,
    toolCallCount: rec.toolCallCount ?? rec.toolCalls.length,
  };
}

function mergeHydrationBehindSeq(
  existing: SubagentRunRecord,
  incoming: SubagentRunRecord,
  prevSeq: number,
): SubagentRunRecord {
  const nextOutLen = Math.max(
    existing.outputLength ?? 0,
    incoming.outputLength ?? incoming.output.length,
  );
  const nextThoughtLen = Math.max(
    existing.thoughtLength ?? 0,
    incoming.thoughtLength ?? incoming.thought.length,
  );
  const bodyStillBehind =
    incoming.output.length < nextOutLen || incoming.thought.length < nextThoughtLen;

  return {
    ...incoming,
    status: existing.status,
    broadcastSeq: existing.broadcastSeq ?? prevSeq,
    pendingPermission: existing.pendingPermission,
    error: existing.error,
    startedAt: existing.startedAt ?? incoming.startedAt,
    finishedAt: existing.finishedAt ?? incoming.finishedAt,
    durationMs: existing.durationMs ?? incoming.durationMs,
    usage: existing.usage ?? incoming.usage,
    output: incoming.output,
    thought: incoming.thought,
    toolCalls: existing.toolCalls.length > 0 ? existing.toolCalls : incoming.toolCalls,
    outputLength: nextOutLen,
    thoughtLength: nextThoughtLen,
    toolCallCount: Math.max(
      existing.toolCallCount ?? 0,
      incoming.toolCallCount ?? incoming.toolCalls.length,
    ),
    summaryOnly: bodyStillBehind ? true : undefined,
  };
}

/**
 * Pure reducer: merge a snapshot list against `prevRuns` using immutable `broadcastSeq`.
 * Safe for React.StrictMode double-invocation (zero external mutation or side effects).
 */
export function applySubagentSnapshot(
  prevRuns: SubagentRunRecord[],
  incomingRuns: SubagentRunRecord[],
  maxRuns = 100,
): SubagentRunRecord[] {
  const prevById = new Map<string, SubagentRunRecord>();
  for (const r of prevRuns) prevById.set(r.id, r);

  const nextRuns: SubagentRunRecord[] = [];
  for (const incoming of incomingRuns.slice(0, maxRuns)) {
    if (!incoming?.id) continue;
    const existing = prevById.get(incoming.id);
    const incomingSeq = typeof incoming.broadcastSeq === 'number' ? incoming.broadcastSeq : undefined;
    const prevSeq = typeof existing?.broadcastSeq === 'number' ? existing.broadcastSeq : undefined;

    if (existing && incomingSeq !== undefined && prevSeq !== undefined && incomingSeq < prevSeq) {
      if (existing.summaryOnly && !incoming.summaryOnly) {
        nextRuns.push(mergeHydrationBehindSeq(existing, incoming, prevSeq));
      } else {
        nextRuns.push(existing);
      }
      continue;
    }

    if (
      incoming.summaryOnly &&
      existing &&
      !existing.summaryOnly &&
      (incomingSeq === undefined || prevSeq === undefined || incomingSeq === prevSeq)
    ) {
      nextRuns.push(existing);
      continue;
    }

    // Newer summaryOnly snapshot on an already-hydrated card: preserve existing content
    // to prevent blank flash while keeping summaryOnly=true so consumers re-hydrate.
    if (incoming.summaryOnly && existing && !existing.summaryOnly) {
      nextRuns.push({
        ...incoming,
        output: existing.output,
        thought: existing.thought,
        toolCalls: existing.toolCalls,
        summaryOnly: true,
      });
      continue;
    }

    nextRuns.push(normalizeFullRecord(incoming));
  }

  return nextRuns;
}

/**
 * Pure reducer: merge a single subagent record (SSE `subagent` or REST `GET /api/subagents/:id`)
 * using immutable `broadcastSeq`. Safe for React.StrictMode double-invocation.
 */
export function applySubagentRecord(
  prevRuns: SubagentRunRecord[],
  incoming: SubagentRunRecord,
  maxRuns = 100,
): SubagentRunRecord[] {
  if (!incoming?.id) return prevRuns;
  const idx = prevRuns.findIndex((r) => r.id === incoming.id);
  const existing = idx >= 0 ? prevRuns[idx] : undefined;
  const incomingSeq = typeof incoming.broadcastSeq === 'number' ? incoming.broadcastSeq : undefined;
  const prevSeq = typeof existing?.broadcastSeq === 'number' ? existing.broadcastSeq : undefined;

  if (existing && incomingSeq !== undefined && prevSeq !== undefined && incomingSeq < prevSeq) {
    if (existing.summaryOnly && !incoming.summaryOnly) {
      const next = [...prevRuns];
      next[idx] = mergeHydrationBehindSeq(existing, incoming, prevSeq);
      return next;
    }
    return prevRuns;
  }

  if (
    incoming.summaryOnly &&
    existing &&
    !existing.summaryOnly &&
    (incomingSeq === undefined || prevSeq === undefined || incomingSeq === prevSeq)
  ) {
    return prevRuns;
  }

  if (incoming.summaryOnly && existing && !existing.summaryOnly) {
    const next = [...prevRuns];
    next[idx] = {
      ...incoming,
      output: existing.output,
      thought: existing.thought,
      toolCalls: existing.toolCalls,
      summaryOnly: true,
    };
    return next;
  }

  const normalized = normalizeFullRecord(incoming);
  if (idx >= 0) {
    const next = [...prevRuns];
    next[idx] = normalized;
    return next;
  }
  return [normalized, ...prevRuns].slice(0, maxRuns);
}

/**
 * Pure reducer: merge an incremental `subagent_delta` frame using immutable `cur.broadcastSeq`.
 * Safe for React.StrictMode double-invocation (zero external mutation or side effects).
 */
export function applySubagentDelta(
  prevRuns: SubagentRunRecord[],
  parsed: SubagentDeltaPayload,
): SubagentRunRecord[] {
  if (!parsed?.id) return prevRuns;
  const idx = prevRuns.findIndex((r) => r.id === parsed.id);
  if (idx < 0) return prevRuns;

  const cur = prevRuns[idx];
  const incomingSeq = typeof parsed.seq === 'number' ? parsed.seq : undefined;
  const prevSeq = typeof cur.broadcastSeq === 'number' ? cur.broadcastSeq : undefined;

  if (incomingSeq !== undefined && prevSeq !== undefined && incomingSeq <= prevSeq) {
    return prevRuns;
  }

  const next = [...prevRuns];
  const nextToolCalls = Array.isArray(parsed.toolCalls) ? parsed.toolCalls : cur.toolCalls;

  if (cur.summaryOnly) {
    const inferredOutLen =
      typeof parsed.outputLength === 'number'
        ? parsed.outputLength
        : Math.max(
            cur.outputLength ?? 0,
            (typeof parsed.outputOffset === 'number' ? parsed.outputOffset : 0) +
              (typeof parsed.outputDelta === 'string' ? parsed.outputDelta.length : 0),
          );
    const inferredThoughtLen =
      typeof parsed.thoughtLength === 'number'
        ? parsed.thoughtLength
        : Math.max(
            cur.thoughtLength ?? 0,
            (typeof parsed.thoughtOffset === 'number' ? parsed.thoughtOffset : 0) +
              (typeof parsed.thoughtDelta === 'string' ? parsed.thoughtDelta.length : 0),
          );
    const inferredToolCount =
      typeof parsed.toolCallCount === 'number'
        ? parsed.toolCallCount
        : Array.isArray(parsed.toolCalls)
          ? parsed.toolCalls.length
          : cur.toolCallCount;

    next[idx] = {
      ...cur,
      broadcastSeq: incomingSeq ?? cur.broadcastSeq,
      status: parsed.status ?? cur.status,
      outputLength: inferredOutLen,
      thoughtLength: inferredThoughtLen,
      toolCalls: nextToolCalls,
      toolCallCount: inferredToolCount,
      usage: parsed.usage !== undefined ? parsed.usage : cur.usage,
      pendingPermission:
        parsed.pendingPermission !== undefined ? parsed.pendingPermission : cur.pendingPermission,
      error: parsed.error !== undefined ? parsed.error : cur.error,
      startedAt: parsed.startedAt !== undefined ? parsed.startedAt : cur.startedAt,
      finishedAt: parsed.finishedAt !== undefined ? parsed.finishedAt : cur.finishedAt,
      durationMs: parsed.durationMs !== undefined ? parsed.durationMs : cur.durationMs,
    };
    return next;
  }

  const hasOutGap =
    typeof parsed.outputOffset === 'number' &&
    typeof parsed.outputDelta === 'string' &&
    parsed.outputDelta.length > 0 &&
    parsed.outputOffset > cur.output.length;
  const hasThoughtGap =
    typeof parsed.thoughtOffset === 'number' &&
    typeof parsed.thoughtDelta === 'string' &&
    parsed.thoughtDelta.length > 0 &&
    parsed.thoughtOffset > cur.thought.length;

  const nextOutput = mergeChunkAtOffset(cur.output, parsed.outputOffset, parsed.outputDelta);
  const nextThought = mergeChunkAtOffset(cur.thought, parsed.thoughtOffset, parsed.thoughtDelta);
  const nextOutLen = Math.max(
    nextOutput.length,
    typeof parsed.outputLength === 'number' ? parsed.outputLength : 0,
  );
  const nextThoughtLen = Math.max(
    nextThought.length,
    typeof parsed.thoughtLength === 'number' ? parsed.thoughtLength : 0,
  );

  next[idx] = {
    ...cur,
    broadcastSeq: incomingSeq ?? cur.broadcastSeq,
    status: parsed.status ?? cur.status,
    output: nextOutput,
    thought: nextThought,
    outputLength: nextOutLen,
    thoughtLength: nextThoughtLen,
    toolCalls: nextToolCalls,
    toolCallCount: nextToolCalls.length,
    summaryOnly: hasOutGap || hasThoughtGap ? true : undefined,
    usage: parsed.usage !== undefined ? parsed.usage : cur.usage,
    pendingPermission:
      parsed.pendingPermission !== undefined ? parsed.pendingPermission : cur.pendingPermission,
    error: parsed.error !== undefined ? parsed.error : cur.error,
    startedAt: parsed.startedAt !== undefined ? parsed.startedAt : cur.startedAt,
    finishedAt: parsed.finishedAt !== undefined ? parsed.finishedAt : cur.finishedAt,
    durationMs: parsed.durationMs !== undefined ? parsed.durationMs : cur.durationMs,
  };
  return next;
}
