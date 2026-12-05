'use strict';

/**
 * Kupa CN Toolkit — Canonical Streaming Whitelist JSON Projector.
 *
 * Parses arbitrarily large Language Server RPC JSON responses (e.g. long-conversation
 * `GetCascadeTrajectoryGeneratorMetadata`) in constant memory by projecting only
 * whitelisted schema paths and discarding huge message/code payloads on the fly.
 */

const SCALAR = 'scalar';
const DURATION = Symbol('duration');
const DURATION_OBJECT_SCHEMA = { seconds: SCALAR, nanos: SCALAR };
const DROP = Symbol('drop');
const SUMMARY_ENTRY = Symbol('summaryEntry');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JSON_ESCAPE_CHARS = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const JSON_NUMBER_RE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

function createStreamJsonProjector(rootSchema, options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Number(options.maxBytes)
    : 4 * 1024 * 1024;
  const maxDepth = Number.isFinite(Number(options.maxDepth)) && Number(options.maxDepth) > 0
    ? Number(options.maxDepth)
    : 64;
  const keyCap = Number.isFinite(Number(options.keyCap)) && Number(options.keyCap) > 0
    ? Number(options.keyCap)
    : 1024;
  const valCap = Number.isFinite(Number(options.valCap)) && Number(options.valCap) > 0
    ? Number(options.valCap)
    : 4096;

  const frames = [];
  let activeToken = null;
  let rootValue;
  let completed = false;
  let retainedBytes = 0;

  const raise = (msg) => {
    throw new Error(msg || 'Language server 返回了无效 JSON');
  };

  const addCost = (bytes) => {
    retainedBytes += bytes;
    if (retainedBytes > maxBytes) raise('RPC 响应投影体积超出内存上限');
  };

  const topFrame = () => frames[frames.length - 1];

  const isSummaryMapSchema = (schema) =>
    Boolean(schema && typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, SUMMARY_ENTRY));

  const resolveSlotSchema = () => {
    const top = topFrame();
    if (!top) return rootSchema;
    if (isSummaryMapSchema(top.schema)) {
      return !top.isArray && UUID_RE.test(top.field || '') ? top.schema[SUMMARY_ENTRY] : undefined;
    }
    const lookupKey = top.isArray ? '*' : top.field;
    return top.schema && typeof top.schema === 'object' && Object.prototype.hasOwnProperty.call(top.schema, lookupKey)
      ? top.schema[lookupKey]
      : undefined;
  };

  const canReadValue = () => {
    const top = topFrame();
    return top ? top.stage === 'value' || top.stage === 'valueOrEnd' : !completed;
  };

  const commitValue = (val) => {
    const top = topFrame();
    if (!top) {
      if (completed) raise();
      rootValue = val;
      completed = true;
      return;
    }
    if (top.stage !== 'value' && top.stage !== 'valueOrEnd') raise();
    if (val !== DROP && top.target) {
      addCost(32 + (isSummaryMapSchema(top.schema) && top.field ? top.field.length * 2 : 0));
      if (top.isArray) {
        top.target.push(val);
      } else {
        Object.defineProperty(top.target, top.field, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    top.stage = 'commaOrEnd';
    top.field = null;
  };

  const appendStringChunk = (text) => {
    const tk = activeToken;
    if (!tk.isKey && tk.schema !== SCALAR && tk.schema !== DURATION) return;
    if (tk.truncated) return;
    tk.buf += text;
    const cap = tk.isKey ? keyCap : valCap;
    if (tk.buf.length > cap) {
      tk.buf = tk.isKey ? '' : tk.buf.slice(0, cap);
      tk.truncated = true;
    }
  };

  const closeString = () => {
    const tk = activeToken;
    activeToken = null;
    if (tk.isKey) {
      const top = topFrame();
      top.field = tk.truncated
        ? null
        : isSummaryMapSchema(top.schema) && UUID_RE.test(tk.buf)
          ? tk.buf.toLowerCase()
          : tk.buf;
      top.stage = 'colon';
      return;
    }
    let out = DROP;
    if (tk.schema === SCALAR || tk.schema === DURATION) {
      out = tk.buf;
      addCost(out.length * 2);
    }
    commitValue(out);
  };

  const closePrimitive = () => {
    const tk = activeToken;
    activeToken = null;
    if (!JSON_NUMBER_RE.test(tk.buf)) raise();
    const parsed = JSON.parse(tk.buf);
    commitValue(tk.schema === SCALAR || tk.schema === DURATION ? parsed : DROP);
  };

  const onDelimiter = (ch) => {
    const top = topFrame();
    if (ch === '{' || ch === '[') {
      if (!canReadValue() || frames.length >= maxDepth) raise();
      const isArray = ch === '[';
      const raw = resolveSlotSchema();
      const schema = !isArray && raw === DURATION ? DURATION_OBJECT_SCHEMA : raw;
      const keep = typeof schema === 'object' && schema !== null && (!isArray || !isSummaryMapSchema(schema));
      const target = keep ? (isArray ? [] : {}) : null;
      if (target) addCost(64);
      frames.push({
        schema,
        isArray,
        target,
        field: null,
        stage: isArray ? 'valueOrEnd' : 'keyOrEnd',
      });
      return;
    }
    if (ch === '}' || ch === ']') {
      const emptyStage = top && (top.isArray ? 'valueOrEnd' : 'keyOrEnd');
      if (!top || top.isArray !== (ch === ']') || (top.stage !== 'commaOrEnd' && top.stage !== emptyStage)) {
        raise();
      }
      frames.pop();
      commitValue(top.target || DROP);
      return;
    }
    if (ch === ':') {
      if (!top || top.isArray || top.stage !== 'colon') raise();
      top.stage = 'value';
      return;
    }
    if (ch === ',') {
      if (!top || top.stage !== 'commaOrEnd') raise();
      top.stage = top.isArray ? 'value' : 'key';
      return;
    }
    raise();
  };

  const STR_CTRL_SCAN_RE = /["\\\x00-\x1f]/g;

  return {
    write(chunk) {
      let pos = 0;
      while (pos < chunk.length) {
        const tk = activeToken;
        if (tk && tk.kind === 'str') {
          if (tk.esc === 1) {
            const ch = chunk[pos++];
            if (ch === 'u') {
              tk.esc = 2;
              tk.hex = '';
              continue;
            }
            const mapped = JSON_ESCAPE_CHARS[ch];
            if (mapped === undefined) raise();
            appendStringChunk(mapped);
            tk.esc = 0;
            continue;
          }
          if (tk.esc === 2) {
            const ch = chunk[pos++];
            if (!/[0-9a-f]/i.test(ch)) raise();
            tk.hex += ch;
            if (tk.hex.length === 4) {
              appendStringChunk(String.fromCharCode(parseInt(tk.hex, 16)));
              tk.esc = 0;
            }
            continue;
          }
          STR_CTRL_SCAN_RE.lastIndex = pos;
          const hit = STR_CTRL_SCAN_RE.exec(chunk);
          const segEnd = hit ? hit.index : chunk.length;
          if ((tk.isKey || tk.schema === SCALAR || tk.schema === DURATION) && !tk.truncated && segEnd > pos) {
            appendStringChunk(chunk.slice(pos, segEnd));
          }
          pos = segEnd;
          if (!hit) continue;
          const ctrl = chunk[pos++];
          if (ctrl === '"') closeString();
          else if (ctrl === '\\') tk.esc = 1;
          else raise();
          continue;
        }
        if (tk && tk.kind === 'prim') {
          const start = pos;
          while (pos < chunk.length && /[a-zA-Z0-9+\-.]/.test(chunk[pos])) pos++;
          tk.buf += chunk.slice(start, pos);
          if (tk.buf.length > 1024) raise();
          if (pos < chunk.length) closePrimitive();
          continue;
        }
        const ch = chunk[pos++];
        if (ch === ' ' || ch === '\r' || ch === '\n' || ch === '\t') continue;
        if (ch === '"') {
          const top = topFrame();
          const isKey = Boolean(top && !top.isArray && (top.stage === 'key' || top.stage === 'keyOrEnd'));
          if (!isKey && !canReadValue()) raise();
          activeToken = {
            kind: 'str',
            isKey,
            schema: isKey ? null : resolveSlotSchema(),
            buf: '',
            truncated: false,
            esc: 0,
            hex: '',
          };
          continue;
        }
        if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
          onDelimiter(ch);
          continue;
        }
        if (!canReadValue() || !/[tfn\d-]/.test(ch)) raise();
        activeToken = { kind: 'prim', schema: resolveSlotSchema(), buf: ch };
      }
    },
    finish() {
      if (activeToken && activeToken.kind === 'prim') closePrimitive();
      if (activeToken || frames.length || !completed || !rootValue || typeof rootValue !== 'object') {
        raise();
      }
      return rootValue;
    },
  };
}

module.exports = {
  SCALAR,
  DURATION,
  SUMMARY_ENTRY,
  createStreamJsonProjector,
};
