/**
 * Decode a UTF-8 event stream. An event is dispatched only at a blank line.
 * The byte limit includes field names, comments and normalized line terminators.
 */
export async function* parseSSE(body, { signal, maxEventBytes = 2 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1) {
    throw new RangeError('maxEventBytes must be a positive safe integer');
  }
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let firstLine = true;
  let skipLF = false;
  let parts = [];
  let lineBytes = 0;
  let frameBytes = 0;
  let event = '';
  let data = [];
  let id;
  let retry;
  let complete = false;
  let cancellation;
  const cancel = () => {
    cancellation ??= reader.cancel().catch(() => {});
    return cancellation;
  };
  const onAbort = () => { void cancel(); };
  const checkAbort = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  };
  const count = (n) => {
    frameBytes += n;
    if (frameBytes > maxEventBytes) throw new RangeError('SSE event exceeds maxEventBytes');
  };
  const finishLine = () => {
    let line;
    if (parts.length === 1) {
      line = decoder.decode(parts[0]);
    } else {
      const bytes = new Uint8Array(lineBytes);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      line = decoder.decode(bytes);
    }
    parts = [];
    lineBytes = 0;
    if (firstLine) {
      firstLine = false;
      if (line.startsWith('\uFEFF')) line = line.slice(1);
    }
    if (line === '') {
      const result = data.length ? { event: event || 'message', data: data.join('\n') } : null;
      if (result && id !== undefined) result.id = id;
      if (result && retry !== undefined) result.retry = retry;
      event = '';
      data = [];
      retry = undefined;
      frameBytes = 0;
      return result;
    }
    if (line[0] === ':') return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value[0] === ' ') value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id' && !value.includes('\0')) id = value;
    else if (field === 'retry' && /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value))) retry = Number(value);
    return null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    checkAbort();
    while (true) {
      const { value, done } = await reader.read();
      checkAbort();
      if (done) {
        complete = true;
        return;
      }
      let start = 0;
      for (let i = 0; i < value.length; i++) {
        const byte = value[i];
        if (skipLF) {
          skipLF = false;
          if (byte === 10) {
            start = i + 1;
            continue;
          }
        }
        if (byte !== 10 && byte !== 13) continue;
        if (i > start) {
          const part = value.subarray(start, i);
          count(part.length);
          parts.push(part);
          lineBytes += part.length;
        }
        count(1);
        const result = finishLine();
        skipLF = byte === 13;
        start = i + 1;
        if (result) {
          yield result;
          checkAbort();
        }
      }
      if (start < value.length) {
        const part = value.subarray(start);
        count(part.length);
        parts.push(part);
        lineBytes += part.length;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!complete) void cancel();
    reader.releaseLock();
  }
}
