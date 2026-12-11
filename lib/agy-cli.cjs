'use strict';

/**
 * Kupa CN Toolkit — Official `agy` CLI Discovery, Live Model Validation & Stream-JSON Worker.
 *
 * - Strictly validates requested model IDs against real `agy models` output (NEVER fabricates
 *   or passes non-existent hardcoded model IDs when the live model list is unavailable).
 * - Uses official `agy --input-format stream-json --output-format stream-json` in `os.tmpdir()`.
 * - Lazy-started on first request and auto-retired after idle timeout to minimize footprint.
 */

const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const AGY_MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;
const MODELS_CACHE_TTL_MS = 5 * 60_000;
const MODELS_FETCH_TIMEOUT_MS = 12_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_TURNS = 60;
const DEFAULT_WARMUP_TIMEOUT_MS = 45_000;
const DEFAULT_TURN_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_KILL_TIMEOUT_MS = 3_500;

// 仅作为真实在线列表中的排序偏好，绝不在无列表时伪造不存在的模型
const AUTO_AGY_MODEL_PREFERENCE = Object.freeze([
  'gemini-3.8-flash-low',
  'gemini-4-neon-low',
  'gemini-4-hydrogen-low',
  'claude-sonnet-5-5-low',
  'gemini-4-carbon-low',
  'gpt-oss-120b-medium',
]);

let cachedLiveModels = null;
let cachedLiveModelsAt = 0;
let cachedLiveModelsBin = '';
let liveModelsInFlight = null;

function isValidAgyModelId(val) {
  if (val === 'auto') return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  return AGY_MODEL_ID_RE.test(trimmed);
}

function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : 'low';
}

function parseAgyModelsOutput(rawOutput) {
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
    if (!id || id.startsWith('-') || !AGY_MODEL_ID_RE.test(id)) continue;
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

function pickPreferredAgyModel(models) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const byId = new Map();
  for (const m of models) {
    if (m && typeof m.id === 'string' && m.id.trim()) {
      byId.set(m.id.trim(), m);
    }
  }
  if (byId.size === 0) return null;
  for (const preferred of AUTO_AGY_MODEL_PREFERENCE) {
    if (byId.has(preferred)) return byId.get(preferred);
  }
  for (const m of byId.values()) {
    if (m.effort === 'low' || /-low$/i.test(m.id)) return m;
  }
  return byId.values().next().value || null;
}

function resolveValidatedAgyModel(requestedModel, liveModels) {
  const list = Array.isArray(liveModels) ? liveModels.filter((m) => m && typeof m.id === 'string' && m.id.trim()) : [];
  if (list.length === 0) {
    return {
      ok: false,
      modelId: '',
      label: '',
      effort: 'low',
      fallbackFrom: '',
      error: '未能从官方 agy CLI 获取可用模型列表，请检查 agy CLI 登录与网络状态',
    };
  }
  const byId = new Map(list.map((m) => [m.id.trim(), m]));
  const req = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (req && req !== 'auto') {
    if (byId.has(req)) {
      const hit = byId.get(req);
      return {
        ok: true,
        modelId: hit.id,
        label: hit.label || hit.id,
        effort: hit.effort || deriveEffortFromModelId(hit.id),
        fallbackFrom: '',
        error: '',
      };
    }
    const picked = pickPreferredAgyModel(list);
    return {
      ok: true,
      modelId: picked.id,
      label: picked.label || picked.id,
      effort: picked.effort || deriveEffortFromModelId(picked.id),
      fallbackFrom: req,
      error: '',
    };
  }
  const picked = pickPreferredAgyModel(list);
  return {
    ok: true,
    modelId: picked.id,
    label: picked.label || picked.id,
    effort: picked.effort || deriveEffortFromModelId(picked.id),
    fallbackFrom: '',
    error: '',
  };
}

function resolveAgyCliBinary({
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
          path.join(localAppData, 'agy', 'bin', 'agy.exe'),
          path.join(localAppData, 'agy', 'agy.exe'),
          path.join(homedir, '.agy', 'bin', 'agy.exe'),
          path.join(localAppData, 'magpie-agy-cli', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd'),
          path.join(localAppData, 'antigravity-cli', 'agy.exe'),
          path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
          path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'),
        ]
      : [
          path.join(homedir, '.agy', 'bin', 'agy'),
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

function buildAgyChildEnv(platform = process.platform, env = process.env) {
  if (platform === 'win32') return { ...env };
  const extra = `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
  return { ...env, PATH: `${extra}${env.PATH || ''}` };
}

function clearLiveAgyModelsCache() {
  cachedLiveModels = null;
  cachedLiveModelsAt = 0;
  cachedLiveModelsBin = '';
  liveModelsInFlight = null;
}

function isModelNotFoundMessage(msg) {
  return /(?:model\s+not\s+found|unknown\s+model|invalid\s+model|does\s+not\s+exist|not\s+available|no\s+such\s+model)/i.test(
    String(msg || '')
  );
}

async function listLiveAgyModels({
  force = false,
  ttlMs = MODELS_CACHE_TTL_MS,
  timeoutMs = MODELS_FETCH_TIMEOUT_MS,
  resolveBin = resolveAgyCliBinary,
  execFileImpl = execFileAsync,
  platform = process.platform,
  env = process.env,
  tmpDir = os.tmpdir(),
} = {}) {
  const isDefaultImpl = resolveBin === resolveAgyCliBinary && execFileImpl === execFileAsync;
  const bin = String(resolveBin({ platform, env }) || '').trim();
  if (!bin) {
    return {
      available: false,
      fetched: false,
      cached: false,
      bin: '',
      models: [],
      recommendedModel: '',
      error: '未检测到官方 agy CLI，请先安装并登录 Antigravity CLI',
    };
  }

  const now = Date.now();
  if (
    isDefaultImpl &&
    !force &&
    cachedLiveModels &&
    cachedLiveModels.length > 0 &&
    cachedLiveModelsBin === bin &&
    now - cachedLiveModelsAt < ttlMs
  ) {
    const rec = pickPreferredAgyModel(cachedLiveModels);
    return {
      available: true,
      fetched: true,
      cached: true,
      bin,
      models: cachedLiveModels.map((m) => ({ ...m })),
      recommendedModel: rec ? rec.id : '',
      error: '',
    };
  }

  if (isDefaultImpl && !force && liveModelsInFlight) {
    return liveModelsInFlight;
  }

  const runFetch = (async () => {
    try {
      const useShell = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
      const { stdout } = await execFileImpl(bin, ['models'], {
        cwd: tmpDir,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        shell: useShell,
        windowsHide: true,
        env: buildAgyChildEnv(platform, env),
      });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        if (isDefaultImpl) {
          cachedLiveModels = parsed;
          cachedLiveModelsAt = Date.now();
          cachedLiveModelsBin = bin;
        }
        const rec = pickPreferredAgyModel(parsed);
        return {
          available: true,
          fetched: true,
          cached: false,
          bin,
          models: parsed.map((m) => ({ ...m })),
          recommendedModel: rec ? rec.id : '',
          error: '',
        };
      }
      return {
        available: true,
        fetched: false,
        cached: false,
        bin,
        models: [],
        recommendedModel: '',
        error: '官方 agy models 未返回可用文本模型，请确认 CLI 已登录',
      };
    } catch (err) {
      if (isDefaultImpl && cachedLiveModels && cachedLiveModels.length > 0 && cachedLiveModelsBin === bin) {
        const rec = pickPreferredAgyModel(cachedLiveModels);
        return {
          available: true,
          fetched: false,
          cached: true,
          bin,
          models: cachedLiveModels.map((m) => ({ ...m })),
          recommendedModel: rec ? rec.id : '',
          error: err && err.message ? err.message : '拉取 agy 模型失败，已回退最近一次实测列表',
        };
      }
      return {
        available: true,
        fetched: false,
        cached: false,
        bin,
        models: [],
        recommendedModel: '',
        error: err && err.message ? `拉取 agy 模型失败: ${err.message}` : '拉取 agy 模型失败',
      };
    }
  })();

  if (isDefaultImpl) {
    liveModelsInFlight = runFetch;
    try {
      return await runFetch;
    } finally {
      liveModelsInFlight = null;
    }
  }
  return runFetch;
}

function createAgyStreamRunner({
  systemPrompt = '',
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxTurns = DEFAULT_MAX_TURNS,
  warmupTimeoutMs = DEFAULT_WARMUP_TIMEOUT_MS,
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  stopKillTimeoutMs = DEFAULT_STOP_KILL_TIMEOUT_MS,
  resolveBin = resolveAgyCliBinary,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  platform = process.platform,
  env = process.env,
  tmpDir = os.tmpdir(),
} = {}) {
  let proc = null;
  let activeModel = '';
  let activeModelLabel = '';
  let warmed = false;
  let turns = 0;
  let lastError = '';
  let idleTimer = null;
  let pending = null; // { owner, isWarmup, settled, chunks, resolve, reject, timer }
  let chain = Promise.resolve();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleStop() {
    clearIdleTimer();
    if (!proc || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!pending && proc) {
        stop();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  function retireChild(child) {
    if (!child) return;
    if (child.exitCode !== null) {
      destroyChildStreams(child);
      return;
    }
    const kt = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
      destroyChildStreams(child);
    }, stopKillTimeoutMs);
    kt.unref?.();
    child.once('exit', () => {
      clearTimeout(kt);
      destroyChildStreams(child);
    });
    try { child.stdin?.end?.(); } catch {}
    try { child.kill('SIGTERM'); } catch {
      clearTimeout(kt);
      destroyChildStreams(child);
    }
  }

  function rejectPending(err) {
    if (!pending) return;
    const cur = pending;
    pending = null;
    clearTimeout(cur.timer);
    if (!cur.settled) {
      cur.settled = true;
      cur.reject(err);
    }
  }

  function stop() {
    clearIdleTimer();
    const old = proc;
    proc = null;
    warmed = false;
    turns = 0;
    activeModel = '';
    activeModelLabel = '';
    rejectPending(new Error('agy 翻译进程已停止'));
    if (old) retireChild(old);
  }

  function ensureWorker(bin, modelId, modelLabel, effort) {
    if (proc && !proc.killed && proc.exitCode === null && activeModel === modelId && warmed) {
      return Promise.resolve();
    }
    if (proc) {
      stop();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const finishOk = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const useShell = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
      let child;
      try {
        child = spawnImpl(
          bin,
          [
            '--model',
            modelId,
            '--effort',
            effort || deriveEffortFromModelId(modelId),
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
            env: buildAgyChildEnv(platform, env),
          }
        );
      } catch (err) {
        lastError = err?.message || '启动官方 agy CLI 失败';
        finishErr(new Error(lastError));
        return;
      }

      proc = child;
      activeModel = modelId;
      activeModelLabel = modelLabel || modelId;
      warmed = false;
      turns = 0;
      let stdoutBuf = '';
      let stderrTail = '';
      let warmupSent = false;

      const initTimer = setTimeout(() => {
        if (proc === child && !warmed) {
          lastError = '官方 agy CLI 启动预热超时';
          stop();
          finishErr(new Error(lastError));
        }
      }, warmupTimeoutMs);
      initTimer.unref?.();

      const sendWarmup = () => {
        if (warmupSent || proc !== child) return;
        warmupSent = true;
        const promptText = systemPrompt
          ? `${systemPrompt}\n\n收到以上规则后请仅回复：OK`
          : '请仅回复：OK';
        pending = {
          owner: child,
          isWarmup: true,
          settled: false,
          chunks: [],
          resolve: () => {
            clearTimeout(initTimer);
            warmed = true;
            lastError = '';
            finishOk();
          },
          reject: (err) => {
            clearTimeout(initTimer);
            finishErr(err);
          },
          timer: initTimer,
        };
        try {
          child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: promptText } })}\n`);
        } catch (err) {
          clearTimeout(initTimer);
          lastError = err?.message || '写入官方 agy CLI 失败';
          stop();
          finishErr(new Error(lastError));
        }
      };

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
              sendWarmup();
            } else if (evt.event === 'step_update') {
              const su = evt.step_update;
              if (su && su.step_type === 'agent_response' && pending && pending.owner === child && su.text_delta) {
                pending.chunks.push(String(su.text_delta));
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
              const errText = isErr
                ? String(resObj.error || stderrTail || '官方 agy CLI 返回异常').trim().slice(0, 220)
                : '';

              if (cur) {
                pending = null;
                clearTimeout(cur.timer);
                if (!cur.settled) {
                  cur.settled = true;
                  if (isErr) {
                    lastError = errText;
                    if (isModelNotFoundMessage(errText)) {
                      clearLiveAgyModelsCache();
                    }
                    cur.reject(new Error(errText));
                  } else {
                    const outText = String(resObj.response || cur.chunks.join('') || '').trim();
                    cur.resolve(outText);
                  }
                }
              }
              if (isErr && !warmed) {
                stop();
              }
            }
          }
        });
      }

      child.on('error', (err) => {
        if (proc !== child) return;
        clearTimeout(initTimer);
        lastError = err?.message || '官方 agy CLI 进程错误';
        stop();
        finishErr(new Error(lastError));
      });

      child.on('exit', (code) => {
        if (proc !== child) return;
        clearTimeout(initTimer);
        const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(0, 160)}` : '';
        lastError = `官方 agy CLI 已退出 (code ${code ?? 'unknown'})${detail}`;
        if (isModelNotFoundMessage(lastError)) {
          clearLiveAgyModelsCache();
        }
        proc = null;
        warmed = false;
        turns = 0;
        activeModel = '';
        activeModelLabel = '';
        const err = new Error(lastError);
        rejectPending(err);
        finishErr(err);
      });
    });
  }

  function runTurn({ prompt, requestedModel = 'auto', timeoutMs = turnTimeoutMs } = {}) {
    const task = async () => {
      clearIdleTimer();
      const listed = await listLiveAgyModels({
        force: false,
        resolveBin,
        execFileImpl,
        platform,
        env,
        tmpDir,
      });
      if (!listed.available || !listed.bin) {
        throw new Error(listed.error || '未检测到官方 agy CLI');
      }
      const validated = resolveValidatedAgyModel(requestedModel, listed.models);
      if (!validated.ok) {
        throw new Error(validated.error);
      }

      await ensureWorker(listed.bin, validated.modelId, validated.label, validated.effort);

      const owner = proc;
      if (!owner || owner.killed || owner.exitCode !== null || !warmed) {
        throw new Error('官方 agy CLI 尚未就绪');
      }

      const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : turnTimeoutMs;

      const text = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending && pending.owner === owner && !pending.settled) {
            pending.settled = true;
            pending = null;
            lastError = '官方 agy CLI 翻译超时';
            stop();
            reject(new Error(lastError));
          }
        }, effectiveTimeout);
        timer.unref?.();

        pending = {
          owner,
          isWarmup: false,
          settled: false,
          chunks: [],
          resolve,
          reject,
          timer,
        };

        try {
          owner.stdin.write(`${JSON.stringify({ event: 'user', message: { content: String(prompt || '') } })}\n`);
        } catch (err) {
          clearTimeout(timer);
          if (pending && pending.owner === owner) pending = null;
          lastError = err?.message || '写入官方 agy CLI 失败';
          stop();
          reject(new Error(lastError));
        }
      });

      turns += 1;
      if (turns >= maxTurns) {
        stop();
      } else {
        scheduleIdleStop();
      }

      return {
        text,
        modelId: validated.modelId,
        modelLabel: validated.label,
        fallbackFrom: validated.fallbackFrom,
      };
    };

    const next = chain.then(task, task);
    chain = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  function getStatus() {
    return {
      running: Boolean(proc && !proc.killed && proc.exitCode === null),
      warmed,
      activeModel,
      activeModelLabel,
      turns,
      lastError,
    };
  }

  return {
    runTurn,
    stop,
    getStatus,
  };
}

module.exports = {
  AGY_MODEL_ID_RE,
  AUTO_AGY_MODEL_PREFERENCE,
  isValidAgyModelId,
  deriveEffortFromModelId,
  parseAgyModelsOutput,
  pickPreferredAgyModel,
  resolveValidatedAgyModel,
  resolveAgyCliBinary,
  buildAgyChildEnv,
  listLiveAgyModels,
  clearLiveAgyModelsCache,
  isModelNotFoundMessage,
  createAgyStreamRunner,
};
