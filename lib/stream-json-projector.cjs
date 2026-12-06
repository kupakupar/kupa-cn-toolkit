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
const INVALID_PRIM = Symbol('invalidPrim');

const STAGE_VALUE = 1;
const STAGE_VALUE_OR_END = 2;
const STAGE_KEY = 3;
const STAGE_KEY_OR_END = 4;
const STAGE_COLON = 5;
const STAGE_COMMA_OR_END = 6;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPrimCharCode(c) {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    c === 45 ||
    c === 43 ||
    c === 46
  );
}

function isPrimStartCode(c) {
  return (c >= 48 && c <= 57) || c === 45 || c === 116 || c === 102 || c === 110;
}

function hexDigitValue(c) {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function isValidJsonNumberRange(s, start, end) {
  let i = start;
  if (i >= end) return false;
  if (s.charCodeAt(i) === 45) {
    i++;
    if (i >= end) return false;
  }
  const first = s.charCodeAt(i);
  if (first === 48) {
    i++;
  } else if (first >= 49 && first <= 57) {
    i++;
    while (i < end) {
      const c = s.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  } else {
    return false;
  }
  if (i < end && s.charCodeAt(i) === 46) {
    i++;
    if (i >= end) return false;
    const d = s.charCodeAt(i);
    if (d < 48 || d > 57) return false;
    i++;
    while (i < end) {
      const c = s.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  }
  if (i < end) {
    const e = s.charCodeAt(i);
    if (e === 101 || e === 69) {
      i++;
      if (i < end) {
        const sign = s.charCodeAt(i);
        if (sign === 43 || sign === 45) i++;
      }
      if (i >= end) return false;
      const d = s.charCodeAt(i);
      if (d < 48 || d > 57) return false;
      i++;
      while (i < end) {
        const c = s.charCodeAt(i);
        if (c < 48 || c > 57) break;
        i++;
      }
    }
  }
  return i === end;
}

function parseOrValidatePrimitiveRange(s, start, end, keep) {
  const len = end - start;
  if (len <= 0 || len > 1024) return INVALID_PRIM;
  const c0 = s.charCodeAt(start);
  if (c0 === 116) {
    if (
      len === 4 &&
      s.charCodeAt(start + 1) === 114 &&
      s.charCodeAt(start + 2) === 117 &&
      s.charCodeAt(start + 3) === 101
    ) {
      return keep ? true : DROP;
    }
    return INVALID_PRIM;
  }
  if (c0 === 102) {
    if (
      len === 5 &&
      s.charCodeAt(start + 1) === 97 &&
      s.charCodeAt(start + 2) === 108 &&
      s.charCodeAt(start + 3) === 115 &&
      s.charCodeAt(start + 4) === 101
    ) {
      return keep ? false : DROP;
    }
    return INVALID_PRIM;
  }
  if (c0 === 110) {
    if (
      len === 4 &&
      s.charCodeAt(start + 1) === 117 &&
      s.charCodeAt(start + 2) === 108 &&
      s.charCodeAt(start + 3) === 108
    ) {
      return keep ? null : DROP;
    }
    return INVALID_PRIM;
  }
  if (!isValidJsonNumberRange(s, start, end)) return INVALID_PRIM;
  return keep ? Number(s.slice(start, end)) : DROP;
}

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

  // 复用栈帧对象与单槽 token 状态，避免大 JSON 丢弃子树产生海量短命堆对象
  const framePool = [];
  let depth = 0;
  let tkKind = 0; // 0 = idle, 1 = str, 2 = prim
  let tkIsKey = false;
  let tkKeep = false;
  let tkBuf = '';
  let tkTruncated = false;
  let tkEsc = 0; // 0 = normal, 1 = after \, 2..5 = \uXXXX hex digits
  let tkHexVal = 0;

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

  const isSummaryMapSchema = (schema) =>
    Boolean(schema && typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, SUMMARY_ENTRY));

  const resolveSlotSchema = () => {
    if (depth === 0) return rootSchema;
    const top = framePool[depth - 1];
    const schema = top.schema;
    if (!schema) return undefined;
    if (top.isSummaryMap) {
      return top.field && UUID_RE.test(top.field) ? schema[SUMMARY_ENTRY] : undefined;
    }
    const lookupKey = top.isArray ? '*' : top.field;
    return typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, lookupKey)
      ? schema[lookupKey]
      : undefined;
  };

  const canReadValue = () => {
    if (depth === 0) return !completed;
    const stage = framePool[depth - 1].stage;
    return stage === STAGE_VALUE || stage === STAGE_VALUE_OR_END;
  };

  const commitValue = (val) => {
    if (depth === 0) {
      if (completed) raise();
      rootValue = val;
      completed = true;
      return;
    }
    const top = framePool[depth - 1];
    if (top.stage !== STAGE_VALUE && top.stage !== STAGE_VALUE_OR_END) raise();
    if (val !== DROP && top.target) {
      addCost(32 + (top.isSummaryMap && top.field ? top.field.length * 2 : 0));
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
    top.stage = STAGE_COMMA_OR_END;
    top.field = null;
  };

  const appendStringSlice = (chunk, start, end) => {
    if (!tkKeep || tkTruncated) return;
    const cap = tkIsKey ? keyCap : valCap;
    const segLen = end - start;
    const remain = cap - tkBuf.length;
    if (segLen > remain) {
      tkBuf = tkIsKey ? '' : tkBuf + chunk.slice(start, start + remain);
      tkTruncated = true;
    } else if (tkBuf.length === 0) {
      tkBuf = chunk.slice(start, end);
    } else {
      tkBuf += chunk.slice(start, end);
    }
  };

  const appendStringChar = (ch) => {
    if (!tkKeep || tkTruncated) return;
    const cap = tkIsKey ? keyCap : valCap;
    if (tkBuf.length >= cap) {
      if (tkIsKey) tkBuf = '';
      tkTruncated = true;
      return;
    }
    tkBuf += ch;
  };

  const closeString = () => {
    tkKind = 0;
    if (tkIsKey) {
      const top = framePool[depth - 1];
      if (tkKeep && !tkTruncated) {
        top.field = top.isSummaryMap && UUID_RE.test(tkBuf) ? tkBuf.toLowerCase() : tkBuf;
      } else {
        top.field = null;
      }
      tkBuf = '';
      top.stage = STAGE_COLON;
      return;
    }
    let out = DROP;
    if (tkKeep) {
      out = tkBuf;
      addCost(out.length * 2);
    }
    tkBuf = '';
    commitValue(out);
  };

  const closePrimitive = () => {
    const buf = tkBuf;
    const keep = tkKeep;
    tkKind = 0;
    tkBuf = '';
    const parsed = parseOrValidatePrimitiveRange(buf, 0, buf.length, keep);
    if (parsed === INVALID_PRIM) raise();
    commitValue(parsed);
  };

  const onDelimiterCode = (c) => {
    const top = depth > 0 ? framePool[depth - 1] : null;
    if (c === 123 || c === 91) {
      if (!canReadValue() || depth >= maxDepth) raise();
      const isArray = c === 91;
      const raw = resolveSlotSchema();
      const schema = !isArray && raw === DURATION ? DURATION_OBJECT_SCHEMA : raw;
      const isSummaryMap = !isArray && isSummaryMapSchema(schema);
      const keep = typeof schema === 'object' && schema !== null && (!isArray || !isSummaryMapSchema(schema));
      const target = keep ? (isArray ? [] : {}) : null;
      if (target) addCost(64);
      let frame = framePool[depth];
      if (!frame) {
        frame = { schema: undefined, isArray: false, isSummaryMap: false, target: null, field: null, stage: 0 };
        framePool[depth] = frame;
      }
      frame.schema = schema;
      frame.isArray = isArray;
      frame.isSummaryMap = isSummaryMap;
      frame.target = target;
      frame.field = null;
      frame.stage = isArray ? STAGE_VALUE_OR_END : STAGE_KEY_OR_END;
      depth++;
      return;
    }
    if (c === 125 || c === 93) {
      const emptyStage = top && (top.isArray ? STAGE_VALUE_OR_END : STAGE_KEY_OR_END);
      if (!top || top.isArray !== (c === 93) || (top.stage !== STAGE_COMMA_OR_END && top.stage !== emptyStage)) {
        raise();
      }
      const outTarget = top.target;
      top.schema = undefined;
      top.target = null;
      top.field = null;
      depth--;
      commitValue(outTarget || DROP);
      return;
    }
    if (c === 58) {
      if (!top || top.isArray || top.stage !== STAGE_COLON) raise();
      top.stage = STAGE_VALUE;
      return;
    }
    if (c === 44) {
      if (!top || top.stage !== STAGE_COMMA_OR_END) raise();
      top.stage = top.isArray ? STAGE_VALUE : STAGE_KEY;
      return;
    }
    raise();
  };

  return {
    write(chunk) {
      const len = chunk.length;
      let pos = 0;
      while (pos < len) {
        if (tkKind === 1) {
          if (tkEsc === 1) {
            const c = chunk.charCodeAt(pos++);
            if (c === 117) {
              tkEsc = 2;
              tkHexVal = 0;
              continue;
            }
            let mapped;
            switch (c) {
              case 34: mapped = '"'; break;
              case 92: mapped = '\\'; break;
              case 47: mapped = '/'; break;
              case 98: mapped = '\b'; break;
              case 102: mapped = '\f'; break;
              case 110: mapped = '\n'; break;
              case 114: mapped = '\r'; break;
              case 116: mapped = '\t'; break;
              default: raise();
            }
            if (tkKeep && !tkTruncated) appendStringChar(mapped);
            tkEsc = 0;
            continue;
          }
          if (tkEsc >= 2) {
            const hv = hexDigitValue(chunk.charCodeAt(pos++));
            if (hv < 0) raise();
            if (tkKeep && !tkTruncated) tkHexVal = (tkHexVal << 4) | hv;
            if (tkEsc === 5) {
              if (tkKeep && !tkTruncated) appendStringChar(String.fromCharCode(tkHexVal));
              tkEsc = 0;
            } else {
              tkEsc++;
            }
            continue;
          }
          const segStart = pos;
          while (pos < len) {
            const c = chunk.charCodeAt(pos);
            if (c === 34 || c === 92 || c < 32) break;
            pos++;
          }
          if (tkKeep && !tkTruncated && pos > segStart) {
            appendStringSlice(chunk, segStart, pos);
          }
          if (pos >= len) continue;
          const ctrl = chunk.charCodeAt(pos++);
          if (ctrl === 34) closeString();
          else if (ctrl === 92) tkEsc = 1;
          else raise();
          continue;
        }
        if (tkKind === 2) {
          const start = pos;
          while (pos < len && isPrimCharCode(chunk.charCodeAt(pos))) pos++;
          if (pos > start) {
            tkBuf += chunk.slice(start, pos);
            if (tkBuf.length > 1024) raise();
          }
          if (pos < len) closePrimitive();
          continue;
        }
        const c = chunk.charCodeAt(pos++);
        if (c === 32 || c === 10 || c === 13 || c === 9) continue;
        if (c === 34) {
          const top = depth > 0 ? framePool[depth - 1] : null;
          const isKey = Boolean(top && !top.isArray && (top.stage === STAGE_KEY || top.stage === STAGE_KEY_OR_END));
          if (!isKey && !canReadValue()) raise();
          tkKind = 1;
          tkIsKey = isKey;
          if (isKey) {
            // 丢弃子树中 top.schema 为 undefined，键名无需切片或缓冲
            tkKeep = Boolean(top.schema);
          } else {
            const slotSchema = resolveSlotSchema();
            tkKeep = slotSchema === SCALAR || slotSchema === DURATION;
          }
          tkBuf = '';
          tkTruncated = false;
          tkEsc = 0;
          tkHexVal = 0;
          continue;
        }
        if (c === 123 || c === 125 || c === 91 || c === 93 || c === 58 || c === 44) {
          onDelimiterCode(c);
          continue;
        }
        if (!canReadValue() || !isPrimStartCode(c)) raise();
        const start = pos - 1;
        while (pos < len && isPrimCharCode(chunk.charCodeAt(pos))) pos++;
        const slotSchema = resolveSlotSchema();
        const keep = slotSchema === SCALAR || slotSchema === DURATION;
        if (pos < len) {
          const parsed = parseOrValidatePrimitiveRange(chunk, start, pos, keep);
          if (parsed === INVALID_PRIM) raise();
          commitValue(parsed);
        } else {
          if (pos - start > 1024) raise();
          tkKind = 2;
          tkKeep = keep;
          tkBuf = chunk.slice(start, pos);
        }
      }
    },
    finish() {
      if (tkKind === 2) closePrimitive();
      if (tkKind !== 0 || depth !== 0 || !completed || !rootValue || typeof rootValue !== 'object') {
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
