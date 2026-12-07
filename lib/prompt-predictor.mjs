/**
 * Kupa CN Toolkit — Next-Prompt Prediction Engine (`lib/prompt-predictor.mjs`).
 *
 * Route A architecture:
 * - Zero undocumented Language Server RPCs and zero fetch/WebSocket interception.
 * - Powered by a persistent official `agy --input-format stream-json --output-format stream-json`
 *   background worker running in `os.tmpdir()` (zero workspace or desktop sidebar pollution,
 *   prompt-cache accelerated across turns, auto-rotated every 40 turns).
 * - Disabled by default (opt-in); toggling off immediately shuts down the worker process.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const {
  isModelNotFoundMessage,
  resolveValidatedAgyModel,
} = require('./agy-cli.cjs');

const execFileAsync = promisify(execFile);

const MAX_TURNS_PER_WORKER = 40;
const WARMUP_TIMEOUT_MS = 45_000;
const TURN_TIMEOUT_MS = 28_000;
const STOP_KILL_TIMEOUT_MS = 3_500;
const RESTART_GRACE_MS = 180;
const MAX_QUEUE_SIZE = 4;
const CACHE_MAX_ENTRIES = 120;
const MODELS_CACHE_TTL_MS = 5 * 60_000;
const MODELS_FETCH_TIMEOUT_MS = 12_000;
const ERROR_BACKOFF_THRESHOLD = 3;
const ERROR_BACKOFF_MS = 60_000;

export const PROMPT_PREDICT_MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;

const AUTO_MODEL_PREFERENCE = Object.freeze([
  'gemini-3.8-flash-low',
  'gemini-4-neon-low',
  'gemini-4-hydrogen-low',
  'claude-sonnet-5-5-low',
  'gemini-4-carbon-low',
  'gpt-oss-120b-medium',
]);

export const DEFAULT_AGY_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', effort: 'low' }),
  Object.freeze({ id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', effort: 'low' }),
  Object.freeze({ id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)', effort: 'low' }),
  Object.freeze({ id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)', effort: 'low' }),
]);

/**
 * Canonical secret redaction table — kept in exact parity with `lib/cdp-prompt-predict.js`
 * (verified by `tools/check-architecture.mjs`).
 */
export const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /(['"](?:api[_-]?key|aws_secret_access_key|secret(?:[_-]?key)?|token|password|passwd|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|authorization|csrf[_-]?token)['"]\s*:\s*['"])([^'"\r\n]{4,})(['"])/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /([a-z][a-z0-9+.-]{1,15}:\/\/[^:\s/@"'`]{1,64}:)([^@\s/"'`]{4,})(@)/gi,
  /((?:api[_-]?key|aws_secret_access_key|secret(?:[_-]?key)?|token|password|passwd|csrf[_-]?token|access[_-]?token)\s*[:=]\s*["']?)[^\s"'`,;]{6,}/gi,
];

const PEM_END_LINE_RE = /^-----END [A-Z0-9 ]*PRIVATE KEY-----$/;
const PEM_B64_LINE_RE = /^[A-Za-z0-9+/=]{16,}$/;

export function redactSecrets(raw) {
  let out = String(raw || '');
  if (!out) return '';
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (...args) => {
      if (
        args.length >= 6 &&
        typeof args[1] === 'string' &&
        typeof args[3] === 'string' &&
        (args[3] === '"' || args[3] === "'" || args[3] === '@')
      ) {
        return `${args[1]}[REDACTED]${args[3]}`;
      }
      if (args.length >= 4 && typeof args[1] === 'string' && /[:=]/.test(args[1])) {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  if (out.includes('-----END ')) {
    const lines = out.split(/\r?\n/);
    const filtered = [];
    for (const line of lines) {
      if (PEM_END_LINE_RE.test(line.trim())) {
        while (filtered.length > 0 && PEM_B64_LINE_RE.test(filtered[filtered.length - 1].trim())) {
          filtered.pop();
        }
        filtered.push('[REDACTED]');
      } else {
        filtered.push(line);
      }
    }
    out = filtered.join('\n');
  }
  return out;
}

const NONE_SENTINEL_RE = /^(?:none|null|n\/a|无|暂无|无需|没有建议|没有下一步|空)$/i;
const ASSISTANT_VOICE_RE =
  /^(?:好的[，,。!！]?|当然[，,。!！]?|没问题[，,。!！]?|我建议|你可以|您可以|接下来你可以|下一步可以|建议你|让我来|我将|已为你|sure[!,.]?|of course|i can |i will |here(?:'s| is) |you can |would you like)/i;
const LABEL_PREFIX_RE = /^(?:建议(?:输入|提示词)?|下一步(?:建议|提示词)?|预测(?:结果)?|下一句(?:提示词)?|next\s*prompt|suggestion)\s*[:：]\s*/i;

export function sanitizeSuggestion(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*\r?\n?/, '').replace(/\r?\n?```$/, '').trim();
  const firstNonEmpty = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstNonEmpty) return '';
  text = firstNonEmpty
    .replace(LABEL_PREFIX_RE, '')
    .replace(/^[-*•\d.)\]]+\s*/, '')
    .replace(/^[「『"“'‘`]+|[」』"”'’`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length < 2) return '';
  if (NONE_SENTINEL_RE.test(text)) return '';
  if (ASSISTANT_VOICE_RE.test(text)) return '';
  // Reject multi-sentence walls of text or overly long suggestions
  if (text.length > 64) return '';
  if (/[。！？!?]\s*\S/.test(text) && text.length > 36) return '';
  return text;
}

export function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : 'low';
}

export function isValidPredictModelId(val) {
  if (val === 'auto') return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  return PROMPT_PREDICT_MODEL_ID_RE.test(trimmed);
}

export function parseAgyModelsOutput(rawOutput) {
  const cleaned = String(rawOutput || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/);
  const seen = new Set();
  const models = [];
  for (const rawLine of cleaned) {
    const line = rawLine.split('\r').pop().trim();
    if (!line) continue;
    let id = '';
    let label = '';
    if (line.includes('\t')) {
      const [left, ...rest] = line.split('\t');
      id = left.trim();
      label = rest.join(' ').trim();
    } else {
      const m = line.match(/^([a-zA-Z0-9._:/-]+)\s{2,}(.+)$/);
      if (!m) continue;
      id = m[1].trim();
      label = m[2].trim();
    }
    if (!id || id.startsWith('-') || !PROMPT_PREDICT_MODEL_ID_RE.test(id)) continue;
    if (/orchestrator|image|tts|video|embedding/i.test(`${id} ${label}`)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: label || id,
      effort: deriveEffortFromModelId(id),
    });
  }
  return models;
}

export function pickAutoPredictModel(models) {
  const list = Array.isArray(models) && models.length > 0 ? models : DEFAULT_AGY_MODELS;
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const preferred of AUTO_MODEL_PREFERENCE) {
    if (byId.has(preferred)) return preferred;
  }
  const firstLow = list.find((m) => m.effort === 'low' || /-low$/i.test(m.id));
  if (firstLow) return firstLow.id;
  return list[0]?.id || 'gemini-4-neon-low';
}

export function resolveAgyCliBinary({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  existsSyncFn = fs.existsSync,
  spawnSyncFn = spawnSync,
} = {}) {
  const isWin = platform === 'win32';
  const localAppData = env.LOCALAPPDATA || (isWin ? path.join(homedir, 'AppData', 'Local') : '');
  const candidates = [
    env.AGY_BIN,
    env.MM_AGY_EXE,
    ...(isWin
      ? [
          path.join(localAppData, 'magpie-agy-cli', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd'),
          path.join(localAppData, 'antigravity-cli', 'agy.exe'),
          path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
          path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'),
        ]
      : [
          path.join(homedir, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy',
        ]),
  ].filter(Boolean);

  for (const cand of candidates) {
    try {
      if (existsSyncFn(cand)) return cand;
    } catch {
      // ignore invalid path
    }
  }

  try {
    const probe = spawnSyncFn(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    });
    if (probe && probe.status === 0) {
      const found = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && existsSyncFn(s));
      if (found) return found;
    }
  } catch {
    // ignore probe error
  }
  return '';
}

export const PROMPT_SUGGEST_SYSTEM_INSTRUCTION = [
  '你是 Antigravity 聊天输入框的「下一句提示词预测器」，完全无状态且严禁调用任何工具。',
  '每次输入都会包含一个独立的 <dialogue_snapshot> 块，彼此之间毫无关联，请勿串联先前轮次的上下文。',
  '请根据快照中 AI 刚刚完成的回复和用户最近的指令，站在用户第一人称视角，预测用户最可能紧接着输入的下一句极简自然指令。',
  '严格要求：',
  '1. 只输出 1 行纯文本指令（4~28 个字，中文对话用简体中文，英文对话用英文），绝不要加引号、序号、前缀、解释或 Markdown。',
  '2. 绝对不要用助手口吻（禁止输出“好的”“你可以”“我建议”等）。',
  '3. 若快照中 AI 刚明确提出了下一步选择/确认（如询问是否提交、运行测试、继续修复），优先预测最自然的一句肯定或具体执行指令。',
  '4. 若当前对话已经完全收尾且没有明显后续动作，仅输出：NONE',
].join('\n');

export function buildDialogueSnapshotPrompt({
  lastUser = '',
  lastAssistant = '',
  changedSummary = '',
  recentUserPrompts = [],
} = {}) {
  const safeUser = redactSecrets(String(lastUser || '')).trim().slice(-500);
  const safeAssistant = redactSecrets(String(lastAssistant || '')).trim().slice(-1500);
  const safeChanged = redactSecrets(String(changedSummary || '')).trim().slice(0, 180);
  const history = Array.isArray(recentUserPrompts)
    ? recentUserPrompts
        .map((x) => redactSecrets(String(x || '')).replace(/\s+/g, ' ').trim().slice(0, 80))
        .filter(Boolean)
        .slice(-2)
    : [];

  const parts = ['<dialogue_snapshot>'];
  if (history.length > 0) {
    parts.push(`[Earlier user prompts]\n${history.map((h) => `- ${h}`).join('\n')}`);
  }
  if (safeUser) {
    parts.push(`[Last user prompt]\n${safeUser}`);
  }
  if (safeChanged) {
    parts.push(`[Changed files]\n${safeChanged}`);
  }
  parts.push(`[Last assistant reply]\n${safeAssistant}`);
  parts.push('</dialogue_snapshot>');
  parts.push('仅输出预测的用户下一句极简指令（或 NONE）：');
  return parts.join('\n\n');
}

export function createPromptPredictorEngine({
  getConfig = () => ({}),
  resolveBin = resolveAgyCliBinary,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  platform = process.platform,
  env = process.env,
  tmpDir = os.tmpdir(),
  turnTimeoutMs = TURN_TIMEOUT_MS,
  warmupTimeoutMs = WARMUP_TIMEOUT_MS,
  stopKillTimeoutMs = STOP_KILL_TIMEOUT_MS,
  restartGraceMs = RESTART_GRACE_MS,
  maxTurnsPerWorker = MAX_TURNS_PER_WORKER,
  maxQueueSize = MAX_QUEUE_SIZE,
  onStatusChange = null,
} = {}) {
  let agyBinCache = undefined;
  let proc = null;
  let activeModel = '';
  let ready = false;
  let warmed = false;
  let turns = 0;
  let starting = false;
  let pendingStart = false;
  let restartTimer = null;
  let pending = null;
  let modelsCache = null;
  let modelsCacheAt = 0;
  let modelsInFlight = null;
  let lastError = '';
  let consecutiveErrors = 0;
  let backoffUntil = 0;

  const stoppingProcs = new Set();
  const stoppingKillTimers = new Map();
  const queue = [];
  const cache = new Map(); // turnKey -> suggestion (string; '' means NONE)

  function emitStatus() {
    if (typeof onStatusChange === 'function') {
      try {
        onStatusChange(getStatus());
      } catch {
        // ignore listener failure
      }
    }
  }

  function isEnabled() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    return Boolean(cfg && cfg.enablePromptPredict === true);
  }

  function getConfiguredModelId() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const raw = typeof cfg?.promptPredictModel === 'string' ? cfg.promptPredictModel.trim() : 'auto';
    return isValidPredictModelId(raw) ? raw : 'auto';
  }

  function getAgyBin({ refresh = false } = {}) {
    if (!refresh && agyBinCache !== undefined) return agyBinCache;
    agyBinCache = String(resolveBin({ platform, env }) || '').trim();
    return agyBinCache;
  }

  function buildChildEnv() {
    const isWin = platform === 'win32';
    if (isWin) return { ...env };
    const extra = `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
    return { ...env, PATH: `${extra}${env.PATH || ''}` };
  }

  function setCache(key, value) {
    if (!key) return;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    while (cache.size > CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  function clearStoppingChild(child) {
    if (!child) return;
    stoppingProcs.delete(child);
    const kt = stoppingKillTimers.get(child);
    if (kt) {
      clearTimeout(kt);
      stoppingKillTimers.delete(child);
    }
    destroyChildStreams(child);
  }

  function flushQueueUncompleted() {
    while (queue.length > 0) {
      const item = queue.shift();
      item.resolve({ completed: false, suggestion: '', error: lastError || '' });
    }
  }

  function maybeScheduleAfterStopping() {
    if (stoppingProcs.size > 0 || !pendingStart) return;
    pendingStart = false;
    if (isEnabled()) {
      scheduleStart(restartGraceMs);
    } else {
      flushQueueUncompleted();
    }
  }

  function retireChild(child, { wantRestart = false } = {}) {
    if (!child) return;
    if (wantRestart) pendingStart = true;
    if (child.exitCode !== null) {
      destroyChildStreams(child);
      maybeScheduleAfterStopping();
      return;
    }
    stoppingProcs.add(child);
    child.once('exit', () => {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    });
    if (!stoppingKillTimers.has(child)) {
      const kt = setTimeout(() => {
        stoppingKillTimers.delete(child);
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
        destroyChildStreams(child);
      }, stopKillTimeoutMs);
      kt.unref?.();
      stoppingKillTimers.set(child, kt);
    }
    try { child.stdin?.end?.(); } catch {}
    let termThrew = false;
    try {
      child.kill('SIGTERM');
    } catch {
      termThrew = true;
    }
    if (termThrew) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    }
  }

  function stop({ wantRestart = false, preserveQueue = false } = {}) {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingStart = Boolean(wantRestart);
    const old = proc;
    proc = null;
    ready = false;
    warmed = false;
    turns = 0;
    if (pending) {
      const cur = pending;
      pending = null;
      clearTimeout(cur.timer);
      if (!cur.settled) {
        cur.settled = true;
        cur.resolve({ completed: false, suggestion: '', error: '' });
      }
    }
    if (!preserveQueue) {
      flushQueueUncompleted();
    }
    if (old) {
      retireChild(old, { wantRestart });
    } else if (wantRestart && stoppingProcs.size === 0 && isEnabled()) {
      pendingStart = false;
      scheduleStart(restartGraceMs);
    }
    emitStatus();
  }

  function scheduleStart(delayMs) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (isEnabled()) {
        void ensureStarted().then((ok) => {
          if (!ok) flushQueueUncompleted();
        });
      } else {
        flushQueueUncompleted();
      }
    }, delayMs);
    restartTimer.unref?.();
  }

  function restart({ preserveQueue = false } = {}) {
    const enabled = isEnabled();
    stop({ wantRestart: enabled, preserveQueue: Boolean(preserveQueue && enabled) });
  }

  async function listModels({ force = false } = {}) {
    const now = Date.now();
    const bin = getAgyBin({ refresh: force });
    if (!bin) {
      return {
        available: false,
        fetched: false,
        bin: '',
        models: [],
        recommendedModel: '',
      };
    }
    if (!force && modelsCache && now - modelsCacheAt < MODELS_CACHE_TTL_MS) {
      return {
        available: true,
        fetched: true,
        cached: true,
        bin,
        models: modelsCache,
        recommendedModel: pickAutoPredictModel(modelsCache),
      };
    }
    if (modelsInFlight) return modelsInFlight;

    modelsInFlight = (async () => {
      try {
        const useShell = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
        const { stdout } = await execFileImpl(bin, ['models'], {
          cwd: tmpDir,
          timeout: MODELS_FETCH_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          shell: useShell,
          windowsHide: true,
          env: buildChildEnv(),
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          modelsCache = parsed;
          modelsCacheAt = Date.now();
          return {
            available: true,
            fetched: true,
            cached: false,
            bin,
            models: parsed,
            recommendedModel: pickAutoPredictModel(parsed),
          };
        }
      } catch {
        // 绝不伪造不存在的静态模型列表；仅复用最近一次实测有效的在线缓存
      }
      const fallback = Array.isArray(modelsCache) && modelsCache.length > 0 ? modelsCache : [];
      return {
        available: true,
        fetched: false,
        bin,
        models: fallback,
        recommendedModel: fallback.length > 0 ? pickAutoPredictModel(fallback) : '',
      };
    })();

    try {
      return await modelsInFlight;
    } finally {
      modelsInFlight = null;
    }
  }

  async function resolveEffectiveModel() {
    const configured = getConfiguredModelId();
    const listed = await listModels({ force: false });
    if (!listed.available || !Array.isArray(listed.models) || listed.models.length === 0) {
      return '';
    }
    const validated = resolveValidatedAgyModel(configured, listed.models);
    return validated.ok ? validated.modelId : '';
  }

  function sendWarmup(owner) {
    if (pending || warmed || proc !== owner) return;
    const warmupPrompt = `${PROMPT_SUGGEST_SYSTEM_INSTRUCTION}\n\n收到以上规则后请仅回复：OK`;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        lastError = '预热超时，正在重连 agy CLI';
        restart({ preserveQueue: true });
      }
    }, warmupTimeoutMs);
    timer.unref?.();

    pending = {
      owner,
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      timer,
    };

    try {
      owner.stdin.write(`${JSON.stringify({ event: 'user', message: { content: warmupPrompt } })}\n`);
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) restart({ preserveQueue: true });
    }
  }

  function drain() {
    if (pending || !warmed || queue.length === 0) return;
    while (queue.length > 0 && queue[0].turnKey && cache.has(queue[0].turnKey)) {
      const hit = queue.shift();
      hit.resolve({ completed: true, suggestion: cache.get(hit.turnKey), fromCache: true });
    }
    if (queue.length === 0) return;
    if (!proc || proc.killed || proc.exitCode !== null) {
      void ensureStarted();
      return;
    }
    const owner = proc;
    const item = queue.shift();
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.resolve === item.resolve) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          item.resolve({ completed: false, suggestion: '', error: '预测超时' });
        }
        lastError = '单轮预测超时';
        consecutiveErrors += 1;
        restart({ preserveQueue: true });
      }
    }, turnTimeoutMs);
    timer.unref?.();

    pending = {
      owner,
      isWarmup: false,
      settled: false,
      turnKey: item.turnKey,
      chunks: [],
      resolve: item.resolve,
      timer,
    };

    try {
      owner.stdin.write(`${JSON.stringify({ event: 'user', message: { content: item.promptText } })}\n`);
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) {
        pending.settled = true;
        pending = null;
      }
      item.resolve({ completed: false, suggestion: '', error: '写入 agy CLI 失败' });
      if (proc === owner) restart({ preserveQueue: true });
    }
  }

  async function ensureStarted() {
    if (!isEnabled()) return false;
    if (Date.now() < backoffUntil) return false;
    const bin = getAgyBin();
    if (!bin) {
      lastError = '未检测到官方 agy CLI';
      emitStatus();
      return false;
    }
    if (stoppingProcs.size > 0) {
      pendingStart = true;
      return true;
    }
    if (starting) return true;

    starting = true;
    let targetModel = '';
    try {
      targetModel = await resolveEffectiveModel();
    } catch {
      targetModel = '';
    }
    if (!targetModel) {
      starting = false;
      lastError = '未能从官方 agy CLI 获取可用模型列表，请确认 CLI 已登录';
      flushQueueUncompleted();
      emitStatus();
      return false;
    }
    if (!isEnabled()) {
      starting = false;
      return false;
    }
    if (proc && !proc.killed && proc.exitCode === null) {
      starting = false;
      if (activeModel === targetModel) return true;
      cache.clear();
      restart({ preserveQueue: true });
      return true;
    }

    activeModel = targetModel;
    ready = false;
    warmed = false;
    turns = 0;

    let child;
    try {
      const useShell = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
      const effortFlag = deriveEffortFromModelId(targetModel);
      child = spawnImpl(
        bin,
        [
          '--model',
          targetModel,
          '--effort',
          effortFlag,
          '--disable-slash-commands',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
        ],
        {
          cwd: tmpDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: useShell,
          windowsHide: true,
          env: buildChildEnv(),
        }
      );
    } catch (err) {
      starting = false;
      lastError = err?.message || '启动 agy CLI 失败';
      flushQueueUncompleted();
      emitStatus();
      return false;
    }

    proc = child;
    starting = false;
    let stdoutBuf = '';
    let stderrTail = '';

    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-600);
      });
    }

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        if (proc !== child) return;
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() || '';
        for (const rawLine of lines) {
          if (proc !== child) return;
          const line = rawLine.trim();
          if (!line) continue;
          let evt;
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          if (evt.event === 'init') {
            ready = true;
            lastError = '';
            emitStatus();
            sendWarmup(child);
          } else if (evt.event === 'step_update') {
            const su = evt.step_update;
            if (su && su.step_type === 'agent_response' && pending && pending.owner === child) {
              if (su.text_delta) pending.chunks.push(String(su.text_delta));
              if (!pending.isWarmup && su.state === 'DONE' && !pending.settled && pending.chunks.length > 0) {
                pending.settled = true;
                const clean = sanitizeSuggestion(pending.chunks.join('').trim());
                if (pending.turnKey) setCache(pending.turnKey, clean);
                consecutiveErrors = 0;
                lastError = '';
                pending.resolve({ completed: true, suggestion: clean, model: activeModel });
              }
            }
          } else if (evt.event === 'result') {
            const cur = pending && pending.owner === child ? pending : null;
            const resObj = evt.result && typeof evt.result === 'object' ? evt.result : {};
            const isErr = Boolean(
              evt.is_error ||
                resObj.is_error ||
                String(resObj.status || '').toUpperCase() === 'ERROR' ||
                (resObj.error && !resObj.response)
            );
            const errText = isErr ? String(resObj.error || stderrTail || 'agy CLI 返回错误').trim().slice(0, 180) : '';

            if (cur) {
              pending = null;
              clearTimeout(cur.timer);
              if (!cur.settled) {
                cur.settled = true;
                if (isErr) {
                  lastError = errText;
                  if (isModelNotFoundMessage(errText)) {
                    modelsCache = null;
                    modelsCacheAt = 0;
                  }
                  consecutiveErrors += 1;
                  if (consecutiveErrors >= ERROR_BACKOFF_THRESHOLD) {
                    backoffUntil = Date.now() + ERROR_BACKOFF_MS;
                  }
                  cur.resolve({ completed: false, suggestion: '', error: errText });
                } else {
                  const rawText = String(resObj.response || cur.chunks.join('') || '').trim();
                  const clean = sanitizeSuggestion(rawText);
                  if (cur.turnKey) setCache(cur.turnKey, clean);
                  consecutiveErrors = 0;
                  lastError = '';
                  cur.resolve({ completed: true, suggestion: clean, model: activeModel });
                }
              }
            }

            if (isErr && !warmed) {
              lastError = errText || '预热失败';
              consecutiveErrors += 1;
              if (consecutiveErrors >= ERROR_BACKOFF_THRESHOLD) {
                backoffUntil = Date.now() + ERROR_BACKOFF_MS;
              }
              emitStatus();
              stop({ wantRestart: false, preserveQueue: false });
              return;
            }

            if (!warmed) {
              warmed = true;
              consecutiveErrors = 0;
              lastError = '';
              emitStatus();
            } else if (!isErr) {
              turns += 1;
            }

            if (turns >= maxTurnsPerWorker) {
              restart({ preserveQueue: true });
              return;
            }
            drain();
          }
        }
      });
    }

    child.on('error', (err) => {
      if (proc !== child) return;
      lastError = err?.message || 'agy 进程启动失败';
      stop({ wantRestart: false, preserveQueue: false });
    });

    child.on('exit', (code) => {
      destroyChildStreams(child);
      if (proc !== child) return;
      ready = false;
      warmed = false;
      proc = null;
      if (pending && pending.owner === child) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          cur.resolve({ completed: false, suggestion: '', error: stderrTail.trim() || `agy exited (${code})` });
        }
      }
      if (code && code !== 0) {
        lastError = stderrTail.trim().slice(0, 160) || `agy 进程异常退出 (${code})`;
        consecutiveErrors += 1;
        if (consecutiveErrors >= ERROR_BACKOFF_THRESHOLD) {
          backoffUntil = Date.now() + ERROR_BACKOFF_MS;
        }
      }
      emitStatus();
      if (queue.length > 0 && isEnabled() && Date.now() >= backoffUntil) {
        scheduleStart(800);
      } else if (queue.length > 0) {
        flushQueueUncompleted();
      }
    });

    emitStatus();
    return true;
  }

  function syncState({ resetBackoff = false } = {}) {
    if (resetBackoff) {
      backoffUntil = 0;
      consecutiveErrors = 0;
      lastError = '';
    }
    if (!isEnabled()) {
      stop({ wantRestart: false, preserveQueue: false });
      return;
    }
    // If model changed while running, restart worker cleanly
    const configured = getConfiguredModelId();
    if (proc && configured !== 'auto' && activeModel && configured !== activeModel) {
      cache.clear();
      restart({ preserveQueue: false });
      return;
    }
    void ensureStarted();
  }

  async function predictNextPrompt(input = {}) {
    if (!isEnabled()) {
      return { suggestion: '', completed: false, disabled: true };
    }
    const lastAssistant = String(input?.lastAssistant || '').trim();
    if (lastAssistant.length < 6) {
      return { suggestion: '', completed: true, skipped: 'short_reply' };
    }
    const turnKey = String(input?.turnKey || input?.turnFp || '').trim();
    if (turnKey && cache.has(turnKey)) {
      return {
        suggestion: cache.get(turnKey),
        completed: true,
        cached: true,
        model: activeModel,
      };
    }

    const bin = getAgyBin();
    if (!bin) {
      lastError = '未检测到官方 agy CLI';
      return { suggestion: '', completed: false, unavailable: true, error: lastError };
    }

    if (Date.now() < backoffUntil) {
      return { suggestion: '', completed: false, backedOff: true, error: lastError };
    }

    const promptText = buildDialogueSnapshotPrompt(input);
    const outcome = await new Promise((resolve) => {
      // Deduplicate identical turnKey already waiting in queue
      if (turnKey) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].turnKey === turnKey) {
            const dup = queue.splice(i, 1)[0];
            dup.resolve({ completed: false, suggestion: '', superseded: true });
          }
        }
      }
      while (queue.length >= maxQueueSize) {
        const dropped = queue.shift();
        dropped.resolve({ completed: false, suggestion: '', superseded: true });
      }
      queue.push({ turnKey, promptText, resolve });
      void ensureStarted().then((ok) => {
        if (!ok) {
          flushQueueUncompleted();
          return;
        }
        drain();
      });
    });

    return {
      suggestion: typeof outcome?.suggestion === 'string' ? outcome.suggestion : '',
      completed: Boolean(outcome?.completed),
      cached: Boolean(outcome?.fromCache),
      model: outcome?.model || activeModel,
      ...(outcome?.error ? { error: outcome.error } : {}),
    };
  }

  function getStatus() {
    const bin = getAgyBin();
    const running = Boolean(proc && !proc.killed && proc.exitCode === null);
    return {
      enabled: isEnabled(),
      available: Boolean(bin),
      binPath: bin,
      running,
      starting: Boolean(starting || restartTimer),
      ready,
      warmed,
      turns,
      activeModel,
      configuredModel: getConfiguredModelId(),
      cacheSize: cache.size,
      backedOff: Date.now() < backoffUntil,
      lastError,
    };
  }

  return {
    syncState,
    predictNextPrompt,
    listModels,
    stop: () => stop({ wantRestart: false, preserveQueue: false }),
    getStatus,
    clearCache: () => cache.clear(),
  };
}
