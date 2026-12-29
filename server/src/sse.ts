export interface SseEventFrame {
  event: string;
  id: string;
  data: string;
}

export function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function* iterSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEventFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pendingChunks: string[] = [];
  let curEvent = 'message';
  let curId = '';
  let curData: string[] = [];

  const takeFrame = (): SseEventFrame | null => {
    if (curData.length === 0) {
      curEvent = 'message';
      curId = '';
      return null;
    }
    const frame: SseEventFrame = {
      event: curEvent,
      id: curId,
      data: curData.join('\n'),
    };
    curEvent = 'message';
    curId = '';
    curData = [];
    return frame;
  };

  const processLine = (rawLine: string): SseEventFrame | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      return takeFrame();
    }
    if (line.startsWith(':')) {
      return null;
    }
    if (line.startsWith('event:')) {
      curEvent = line.slice(6).trim();
    } else if (line.startsWith('id:')) {
      curId = line.slice(3).trim();
    } else if (line.startsWith('data:')) {
      curData.push(line.slice(5).trimStart());
    }
    return null;
  };

  const drainChunkLines = (chunk: string, out: SseEventFrame[]): void => {
    if (!chunk) return;
    let start = 0;
    let nl = chunk.indexOf('\n', start);
    if (nl === -1) {
      pendingChunks.push(chunk);
      return;
    }
    while (nl !== -1) {
      const seg = chunk.slice(start, nl);
      let rawLine: string;
      if (pendingChunks.length > 0) {
        if (seg) pendingChunks.push(seg);
        rawLine = pendingChunks.join('');
        pendingChunks = [];
      } else {
        rawLine = seg;
      }
      const frame = processLine(rawLine);
      if (frame) out.push(frame);
      start = nl + 1;
      nl = chunk.indexOf('\n', start);
    }
    if (start < chunk.length) {
      pendingChunks.push(chunk.slice(start));
    }
  };

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (!chunk) continue;
      const frames: SseEventFrame[] = [];
      drainChunkLines(chunk, frames);
      for (const frame of frames) {
        yield frame;
      }
    }
    if (!signal?.aborted) {
      const tailFrames: SseEventFrame[] = [];
      drainChunkLines(decoder.decode(), tailFrames);
      for (const frame of tailFrames) {
        yield frame;
      }
      if (pendingChunks.length > 0) {
        const rawLine = pendingChunks.join('');
        pendingChunks = [];
        const frame = processLine(rawLine);
        if (frame) yield frame;
      }
      const trailing = takeFrame();
      if (trailing) yield trailing;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel error on closed stream
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}
