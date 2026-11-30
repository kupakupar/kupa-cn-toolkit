/**
 * Kupa CN Toolkit — Bounded Dual-Mode JSON-RPC Stdio Transport (`mcp/stdio-transport.mjs`).
 *
 * - Supports both NDJSON and Content-Length framing with strict header, frame, and buffer caps.
 * - Preserves per-message framing across async responses and prevents framing desync across
 *   fragmented multi-header frames, mixed LF/CRLF buffers, and oversized rejected payloads.
 * - Emits standard JSON-RPC 2.0 `-32700` Parse Error responses on malformed JSON payloads.
 */

const MAX_STDIO_HEADER_BYTES = 8 * 1024;
const MAX_STDIO_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 20 * 1024 * 1024;
const RFC822_HEADER_LINE_RE = /^[A-Za-z0-9-]+\s*:/;
const HEADER_PREFIX_RE = /^[A-Za-z0-9-]*$/;

export function createStdioTransport({
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  onMessage,
  onEnd = null,
} = {}) {
  let defaultFraming = 'ndjson';
  const recvChunks = [];
  let recvBytes = 0;
  let discardRemainingBytes = 0;

  function writeMessage(obj, framing = defaultFraming) {
    const json = JSON.stringify(obj);
    if (framing === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }

  function writeParseError(detail = 'Parse error: 无效的 JSON 请求体', framing = defaultFraming) {
    writeMessage(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: detail },
      },
      framing
    );
  }

  function compactChunks() {
    if (recvChunks.length === 0) return Buffer.alloc(0);
    if (recvChunks.length === 1) return recvChunks[0];
    const merged = Buffer.concat(recvChunks, recvBytes);
    recvChunks.length = 0;
    recvChunks.push(merged);
    return merged;
  }

  function setRemainingBuffer(buf) {
    recvChunks.length = 0;
    recvBytes = buf.length;
    if (buf.length > 0) recvChunks.push(buf);
  }

  function findEarliestHeaderTerminator(buf) {
    const crlfEnd = buf.indexOf('\r\n\r\n');
    const lfEnd = buf.indexOf('\n\n');
    if (crlfEnd >= 0 && (lfEnd < 0 || crlfEnd <= lfEnd)) {
      return { sepIdx: crlfEnd, sepLen: 4 };
    }
    if (lfEnd >= 0) {
      return { sepIdx: lfEnd, sepLen: 2 };
    }
    return { sepIdx: -1, sepLen: 0 };
  }

  function drainBuffer() {
    if (recvBytes > MAX_STDIO_BUFFER_BYTES && discardRemainingBytes === 0) {
      setRemainingBuffer(Buffer.alloc(0));
      stderr.write('kupa-fast-tools: stdio buffer exceeded limit, resetting\n');
      writeParseError('Parse error: 请求缓冲区超出大小上限', defaultFraming);
      return;
    }

    let buf = compactChunks();
    while (buf.length > 0) {
      // 丢弃此前被拒超大 Content-Length 帧的剩余体字节，彻底防止载荷泄漏到下一帧解析
      if (discardRemainingBytes > 0) {
        if (buf.length <= discardRemainingBytes) {
          discardRemainingBytes -= buf.length;
          buf = Buffer.alloc(0);
          break;
        }
        buf = buf.subarray(discardRemainingBytes);
        discardRemainingBytes = 0;
      }

      let offset = 0;
      while (
        offset < buf.length &&
        (buf[offset] === 0x20 || buf[offset] === 0x09 || buf[offset] === 0x0d || buf[offset] === 0x0a)
      ) {
        offset++;
      }
      if (offset > 0) buf = buf.subarray(offset);
      if (buf.length === 0) break;

      if (buf[0] === 0x7b) {
        const nlIdx = buf.indexOf(0x0a);
        if (nlIdx < 0) {
          if (buf.length > MAX_STDIO_FRAME_BYTES) {
            buf = Buffer.alloc(0);
            stderr.write('kupa-fast-tools: NDJSON line exceeded limit\n');
            writeParseError('Parse error: 单行 NDJSON 超出体积上限', 'ndjson');
          }
          break;
        }
        const line = buf.subarray(0, nlIdx).toString('utf8').trim();
        buf = buf.subarray(nlIdx + 1);
        if (!line) continue;
        defaultFraming = 'ndjson';
        try {
          const parsed = JSON.parse(line);
          void onMessage?.(parsed, 'ndjson');
        } catch {
          writeParseError('Parse error: 无效的 JSON 请求体', 'ndjson');
        }
        continue;
      }

      const { sepIdx, sepLen } = findEarliestHeaderTerminator(buf);
      if (sepIdx < 0) {
        const loneNl = buf.indexOf(0x0a);
        if (loneNl >= 0) {
          // 检验当前已收齐的所有完整行是否均为 RFC822 头部行（例如 Content-Type 在 Content-Length 前分片到达）
          const lastNl = buf.lastIndexOf(0x0a);
          const completeLines = buf
            .subarray(0, lastNl)
            .toString('utf8')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const trailingPartial = buf.subarray(lastNl + 1).toString('utf8').trim();
          const allHeaders =
            completeLines.length > 0 &&
            completeLines.every((l) => RFC822_HEADER_LINE_RE.test(l)) &&
            (!trailingPartial ||
              RFC822_HEADER_LINE_RE.test(trailingPartial) ||
              HEADER_PREFIX_RE.test(trailingPartial));
          if (allHeaders) {
            if (buf.length > MAX_STDIO_HEADER_BYTES) {
              buf = Buffer.alloc(0);
              stderr.write('kupa-fast-tools: header exceeded limit\n');
              defaultFraming = 'content-length';
              writeParseError('Parse error: 请求头超出体积上限', 'content-length');
            }
            break;
          }
          // 明确不是有效头部行的垃圾文本：消费首行并按当前会话帧格式回报 -32700，不篡改既有 content-length 会话
          buf = buf.subarray(loneNl + 1);
          writeParseError('Parse error: 无效的 JSON 请求体', defaultFraming);
          continue;
        }
        if (buf.length > MAX_STDIO_HEADER_BYTES) {
          buf = Buffer.alloc(0);
          stderr.write('kupa-fast-tools: header exceeded limit\n');
          writeParseError('Parse error: 请求头超出体积上限', defaultFraming);
        }
        break;
      }

      if (sepIdx > MAX_STDIO_HEADER_BYTES) {
        buf = buf.subarray(sepIdx + sepLen);
        defaultFraming = 'content-length';
        writeParseError('Parse error: 请求头超出体积上限', 'content-length');
        continue;
      }

      const headerText = buf.subarray(0, sepIdx).toString('utf8');
      const lenMatch = headerText.match(/^content-length\s*:\s*(\d+)\s*$/im);
      if (!lenMatch) {
        buf = buf.subarray(sepIdx + sepLen);
        defaultFraming = 'content-length';
        writeParseError('Parse error: 缺少有效 Content-Length 头部', 'content-length');
        continue;
      }
      const contentLen = Number.parseInt(lenMatch[1], 10);
      if (!Number.isInteger(contentLen) || contentLen < 0 || contentLen > MAX_STDIO_FRAME_BYTES) {
        buf = buf.subarray(sepIdx + sepLen);
        defaultFraming = 'content-length';
        writeParseError('Parse error: Content-Length 超出合法范围', 'content-length');
        if (Number.isInteger(contentLen) && contentLen > MAX_STDIO_FRAME_BYTES) {
          // 跳过被拒超大帧体字节，彻底避免 body 内容泄漏进入下一轮解析
          discardRemainingBytes = contentLen;
          continue;
        }
        // 非法长度无法确定边界，清空当前缓冲防止帧失步
        buf = Buffer.alloc(0);
        break;
      }
      if (buf.length < sepIdx + sepLen + contentLen) break;

      const bodyText = buf.subarray(sepIdx + sepLen, sepIdx + sepLen + contentLen).toString('utf8');
      buf = buf.subarray(sepIdx + sepLen + contentLen);
      defaultFraming = 'content-length';
      try {
        const parsed = JSON.parse(bodyText);
        void onMessage?.(parsed, 'content-length');
      } catch {
        writeParseError('Parse error: 无效的 JSON 请求体', 'content-length');
      }
    }

    setRemainingBuffer(buf);
  }

  function pushChunk(chunk) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    recvChunks.push(b);
    recvBytes += b.length;
    drainBuffer();
  }

  function start() {
    input.on('data', pushChunk);
    input.on('end', () => {
      if (typeof onEnd === 'function') onEnd();
    });
    if (typeof input.resume === 'function') input.resume();
  }

  return {
    writeMessage,
    pushChunk,
    start,
  };
}
