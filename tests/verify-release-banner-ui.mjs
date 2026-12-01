import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = __H_ROOT;
const ARTIFACT_DIR = __getArtifactDir().dir;

function findBrowserExe() {
  for (const p of [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('未找到可用浏览器');
}

const baseState = {
  pluginVersion: '2.3.0',
  runtimeMode: 'cdp',
  cdp: {
    mode: 'cdp',
    connected: true,
    connecting: false,
    port: 1432,
    attachedCount: 1,
    injectedFeatures: { cn: true, contextMonitor: true, quotaBadge: true, processFold: true, fileReveal: true, topbarWidget: true },
    lastError: '',
  },
  shortcuts: { supported: true, anyConfigured: true, dedicatedConfigured: true, officialConfigured: true },
  desktop: { installed: false, clientVersion: '2.36.0', writable: true },
  cnToolkit: {
    legacyAsarPatched: false,
    hasCnLanguageRule: true,
    hasCleanReplyRule: true,
    hasPwshGuardRule: true,
    clientVersion: '2.37.0',
    bundledCnVersion: '2.37.0',
    state: {
      enableCn: true,
      enableContextMonitor: true,
      enableQuotaBadge: true,
      enableProcessFold: true,
      enableFileReveal: true,
      enableTopbarWidget: true,
      enablePromptPredict: true,
      autoChineseTitle: true,
      cleanReplyRule: true,
      autoTranslateThinking: true,
      thoughtTranslateEngine: 'model',
      thoughtTranslateModelId: 'auto',
      pwshCommandGuard: true,
    },
  },
  cnTitleStats: { pendingEnglishCount: 0, translating: false, metaReady: true },
};

let scenario = 'has-update';
function getCurrentState() {
  if (scenario === 'has-update') {
    return {
      ...baseState,
      etag: 'etag-update-1',
      release: {
        runningVersion: '2.3.0',
        installedVersion: '2.3.0',
        latestVersion: '2.3.1',
        tag: 'v2.3.1',
        changelog: '新增 Antigravity 2.37 新界面词条覆盖与底栏配额刷新性能优化',
        size: 1_480_000,
        hasUpdate: true,
        pendingRestart: false,
        checking: false,
        applying: false,
        checkedAt: Date.now(),
        lastError: '',
      },
    };
  }
  return {
    ...baseState,
    pluginVersion: '2.3.1',
    etag: 'etag-ready-2',
    release: {
      runningVersion: '2.3.0',
      installedVersion: '2.3.1',
      latestVersion: '2.3.1',
      tag: 'v2.3.1',
      changelog: '新增 Antigravity 2.37 新界面词条覆盖',
      size: 1_480_000,
      hasUpdate: false,
      pendingRestart: true,
      checking: false,
      applying: false,
      checkedAt: Date.now(),
      lastError: '',
    },
  };
}

const panelHtml = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
const panelCss = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
const panelJs = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/panel') {
    const theme = u.searchParams.get('theme') === 'light' ? 'light' : 'dark';
    const html = panelHtml
      .replace('<html lang="zh-CN">', `<html lang="zh-CN" data-color-mode="${theme}">`)
      .replace('<body', '<body class="kd-embedded"')
      .replace('<script src="/preload.js"></script>', '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (u.pathname === '/styles.css') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
    res.end(panelCss);
    return;
  }
  if (u.pathname === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(panelJs);
    return;
  }
  if (u.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(getCurrentState()));
    return;
  }
  if (u.pathname === '/api/cn/models') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ models: [] }));
    return;
  }
  if (u.pathname === '/api/release/apply') {
    scenario = 'pending-restart';
    const st = getCurrentState();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...st, applyResult: { ok: true, alreadyLatest: false, version: '2.3.1', pendingRestart: true } }));
    return;
  }
  if (u.pathname === '/api/release/check') {
    const st = getCurrentState();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...st, release: st.release }));
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-rel-ui-'));
const browserExe = findBrowserExe();

const proc = spawn(
  browserExe,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);

let cdpPort = 0;
let wsUrl = '';
const portDeadline = Date.now() + 15000;
while (Date.now() < portDeadline) {
  const f = path.join(userDataDir, 'DevToolsActivePort');
  if (fs.existsSync(f)) {
    const lines = fs.readFileSync(f, 'utf8').trim().split(/\r?\n/);
    if (lines.length >= 2 && Number(lines[0]) > 0) {
      cdpPort = Number(lines[0]);
      wsUrl = `ws://127.0.0.1:${cdpPort}${lines[1].trim()}`;
      break;
    }
  }
  await new Promise((r) => setTimeout(r, 80));
}
assert.ok(wsUrl, '浏览器未能开启 CDP');

const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
const targets = await targetsRes.json();
const pageTarget = targets.find((t) => t.type === 'page');
assert.ok(pageTarget?.webSocketDebuggerUrl);

const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});

let seq = 1;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(String(ev.data));
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
  }
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result?.value;
}
async function shot(fileName) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ARTIFACT_DIR, fileName), Buffer.from(r.data, 'base64'));
}

try {
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 404, height: 610, deviceScaleFactor: 2, mobile: false });

  // 1. Update Available Banner (Dark)
  scenario = 'has-update';
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/panel?theme=dark` });
  await new Promise((r) => setTimeout(r, 700));
  const m1 = await evalJs(`(() => {
    const wrap = document.getElementById('release-banner-wrap');
    const banner = document.getElementById('release-banner');
    const btn = document.getElementById('release-action-btn');
    const cl = document.getElementById('release-changelog');
    return {
      open: wrap.classList.contains('open'),
      bannerH: Math.round(banner.getBoundingClientRect().height),
      bannerW: Math.round(banner.getBoundingClientRect().width),
      btnText: btn.textContent.trim(),
      changelogText: cl.textContent.trim(),
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`);
  assert.equal(m1.open, true);
  assert.equal(m1.btnText, '一键更新');
  assert.equal(m1.overflowX, false, '更新横幅不应引发横向溢出');
  await shot('v230-release-banner-available-dark.png');

  // 2. Click 一键更新 -> transitions smoothly into pending-restart + open 维护抽屉
  await evalJs(`document.getElementById('release-action-btn').click();`);
  await new Promise((r) => setTimeout(r, 500));
  const m2 = await evalJs(`(() => {
    const banner = document.getElementById('release-banner');
    const badge = document.getElementById('release-badge');
    const ver = document.getElementById('release-ver-text');
    const btn = document.getElementById('release-action-btn');
    return {
      ready: banner.classList.contains('ready'),
      badge: badge.textContent.trim(),
      ver: ver.textContent.trim(),
      btn: btn.textContent.trim(),
    };
  })()`);
  assert.equal(m2.ready, true);
  assert.equal(m2.badge, '已更新');
  assert.equal(m2.btn, '立即重启生效');

  // Switch to 维护分页 to inspect 检查更新 button + structured version info + diag line
  await evalJs(`document.getElementById('tab-btn-maint').click();`);
  await new Promise((r) => setTimeout(r, 350));
  const m3 = await evalJs(`(() => {
    const chk = document.getElementById('release-check-btn');
    const diag = document.getElementById('cdp-diag-line');
    const pv = document.getElementById('info-plugin-ver');
    return {
      checkText: chk.textContent.trim(),
      diagText: diag.textContent.trim(),
      pluginVerText: pv.textContent.trim(),
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`);
  assert.equal(m3.checkText, '检查更新');
  assert.ok(m3.diagText.includes('已更新 v2.3.1（待重启）'));
  assert.ok(m3.pluginVerText.includes('已更新 v2.3.1（待重启）'));
  assert.equal(m3.overflowX, false);
  await shot('v230-release-banner-ready-maint-dark.png');

  // 3. Light theme check with update available
  scenario = 'has-update';
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/panel?theme=light` });
  await new Promise((r) => setTimeout(r, 650));
  await shot('v230-release-banner-available-light.png');

  console.log(JSON.stringify({ m1, m2, m3 }, null, 2));
  console.log('RELEASE BANNER VISUAL AUDIT PASSED');
} finally {
  ws.close();
  proc.kill();
  await new Promise((r) => server.close(r));
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
