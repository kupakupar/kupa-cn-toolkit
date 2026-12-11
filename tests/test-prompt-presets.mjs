import { PLUGIN_ROOT as __H_ROOT, getTestArtifactDir as __getArtifactDir } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const PLUGIN_ROOT = __H_ROOT;
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const require = createRequire(import.meta.url);

const TEST_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-presets-data-'));
process.env.PROMPT_INJECTOR_DATA_DIR = TEST_DATA_ROOT;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  } catch {}
});

const {
  deletePromptPreset,
  listPromptPresets,
  markPromptPresetUsed,
  reorderPromptPresets,
  savePromptPreset,
} = await import(`file:///${PLUGIN_ROOT}/lib/prompt-presets.mjs`);
const { createCdpBundleBuilder } = await import(`file:///${PLUGIN_ROOT}/lib/cdp-injector.mjs`);
const { createSidecarController } = await import(`file:///${PLUGIN_ROOT}/sidecars/prompt_panel/controller.mjs`);
const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

// ---------------------------------------------------------------------------
// 1. 后端本地持久化、校验、长段多行保存、排序与损坏恢复单测
// ---------------------------------------------------------------------------
await test('prompt-presets.mjs 支持长段多行提示词原子持久化、置顶排序、编辑、删除与损坏备份', async () => {
  const storeFile = path.join(TEST_DATA_ROOT, 'prompt-presets.json');
  assert.deepEqual(listPromptPresets({ storeFile }).presets, []);

  assert.throws(() => savePromptPreset({ name: '   ', content: 'abc' }, { storeFile }), /请输入预设名称/);
  assert.throws(() => savePromptPreset({ name: '标题', content: '   ' }, { storeFile }), /请输入提示词内容/);

  const longBody = [
    '请你作为资深架构师，按以下清单逐项审查本次改动：',
    '1. 数据一致性与边界条件',
    '2. 并发竞态与错误恢复',
    '3. 安全边界与隐私脱敏',
    '补充细节：\n' + '逐行核对核心路径逻辑与回滚安全。'.repeat(240),
  ].join('\n\n');

  const s1 = savePromptPreset({ name: '深度架构审查', content: longBody }, { storeFile });
  assert.equal(s1.total, 1);
  assert.equal(s1.preset.name, '深度架构审查');
  assert.equal(s1.preset.content, longBody);

  const s2 = savePromptPreset({ name: '发布前检查清单', content: '跑全量单测并核对版本号与 SHA256。', pinned: true }, { storeFile });
  assert.equal(s2.total, 2);
  // 置顶项应排在最前面
  assert.equal(s2.presets[0].name, '发布前检查清单');

  // 模拟重启后从磁盘重新读取
  const reloaded = listPromptPresets({ storeFile });
  assert.equal(reloaded.total, 2);
  assert.equal(reloaded.presets[1].content, longBody, '重启后长段多行内容必须无损保留');

  // 使用记录递增 + 编辑更新 + 删除
  const used = markPromptPresetUsed({ id: s1.preset.id }, { storeFile });
  assert.equal(used.ok, true);
  assert.equal(used.preset.useCount, 1);

  const edited = savePromptPreset(
    { id: s1.preset.id, name: '深度架构审查 v2', content: longBody + '\n\n4. 回归测试覆盖率' },
    { storeFile }
  );
  assert.equal(edited.preset.name, '深度架构审查 v2');

  const del = deletePromptPreset({ id: s2.preset.id }, { storeFile });
  assert.equal(del.deleted, true);
  assert.equal(del.total, 1);

  // 损坏 JSON 备份恢复而不崩溃
  fs.writeFileSync(storeFile, '{corrupt json', 'utf8');
  const afterCorrupt = listPromptPresets({ storeFile });
  assert.deepEqual(afterCorrupt.presets, []);
  const backups = fs.readdirSync(TEST_DATA_ROOT).filter((f) => f.includes('.corrupt.'));
  assert.ok(backups.length >= 1, '损坏的预设文件必须自动备份，避免静默丢失用户长文本');
});

await test('prompt-presets.mjs 支持自定义拖动排序持久化、使用/编辑不跳序与跨置顶边界同步', async () => {
  const storeFile = path.join(TEST_DATA_ROOT, 'prompt-presets-reorder.json');
  const created = [];
  for (let i = 1; i <= 6; i++) {
    const res = savePromptPreset({ name: `0${i}-测试预设`, content: `第 ${i} 条正文内容` }, { storeFile });
    created.push(res.preset);
  }

  // 0. 回归验证：即使从未拖动过且磁盘是无 sortOrder 的旧数据，点击使用/编辑也绝不跳到顶部
  const legacyStore = path.join(TEST_DATA_ROOT, 'prompt-presets-legacy-fixed.json');
  fs.writeFileSync(
    legacyStore,
    JSON.stringify({
      version: 1,
      presets: [
        { id: 'p_01', name: '01 第一条', content: 'body1', pinned: false, useCount: 0, createdAt: 3000, updatedAt: 3000, lastUsedAt: 0 },
        { id: 'p_02', name: '02 第二条', content: 'body2', pinned: false, useCount: 0, createdAt: 2000, updatedAt: 2000, lastUsedAt: 0 },
        { id: 'p_03', name: '03 第三条', content: 'body3', pinned: false, useCount: 0, createdAt: 1000, updatedAt: 1000, lastUsedAt: 0 },
      ],
    }),
    'utf8'
  );
  markPromptPresetUsed({ id: 'p_03' }, { storeFile: legacyStore });
  savePromptPreset({ id: 'p_02', name: '02 第二条已改', content: 'body2-v2' }, { storeFile: legacyStore });
  assert.deepEqual(
    listPromptPresets({ storeFile: legacyStore }).presets.map((p) => p.id),
    ['p_01', 'p_02', 'p_03'],
    '预设顺序必须固定，使用或编辑任意条目均不得自动跳到上方'
  );

  // 1. 按 1->6 自定义排序并持久化
  const ids1to6 = created.map((p) => p.id);
  const reordered = reorderPromptPresets({ orderedIds: ids1to6 }, { storeFile });
  assert.equal(reordered.ok, true);
  assert.deepEqual(
    reordered.presets.map((p) => p.name),
    ['01-测试预设', '02-测试预设', '03-测试预设', '04-测试预设', '05-测试预设', '06-测试预设']
  );
  assert.deepEqual(
    reordered.presets.map((p) => p.sortOrder),
    [0, 1, 2, 3, 4, 5]
  );

  // 2. 点击使用第 5 条或编辑第 3 条均不得打乱自定义顺序
  markPromptPresetUsed({ id: ids1to6[4] }, { storeFile });
  savePromptPreset({ id: ids1to6[2], name: '03-已微调', content: '更新后的第 3 条正文' }, { storeFile });
  const afterUseAndEdit = listPromptPresets({ storeFile });
  assert.deepEqual(
    afterUseAndEdit.presets.map((p) => p.id),
    ids1to6,
    '使用与编辑已有自定义顺序的预设不得跳序'
  );
  assert.equal(afterUseAndEdit.presets[2].name, '03-已微调');

  // 3. 置顶与跨置顶边界拖动自动同步 pinned 状态且无回弹
  savePromptPreset({ id: ids1to6[0], name: '01-测试预设', content: '第 1 条正文内容', pinned: true }, { storeFile });
  // 将未置顶的 04 拖到已置顶的 01 上方 -> 应自动置顶并排在第 0 位
  const dragIntoPinned = reorderPromptPresets(
    {
      orderedIds: [ids1to6[3], ids1to6[0], ids1to6[1], ids1to6[2], ids1to6[4], ids1to6[5]],
      draggedId: ids1to6[3],
    },
    { storeFile }
  );
  assert.equal(dragIntoPinned.presets[0].id, ids1to6[3]);
  assert.equal(dragIntoPinned.presets[0].pinned, true, '拖入置顶区上方应自动置顶防止回弹');
  assert.equal(dragIntoPinned.presets[1].id, ids1to6[0]);

  // 将已置顶的 04 拖到未置顶的 02 与 03 之间 -> 应自动取消置顶并落在该位置
  const dragOutOfPinned = reorderPromptPresets(
    {
      orderedIds: [ids1to6[0], ids1to6[1], ids1to6[3], ids1to6[2], ids1to6[4], ids1to6[5]],
      draggedId: ids1to6[3],
    },
    { storeFile }
  );
  assert.equal(dragOutOfPinned.presets[2].id, ids1to6[3]);
  assert.equal(dragOutOfPinned.presets[2].pinned, false, '拖出置顶区进入普通区应自动取消置顶防止回弹');

  // 4. 传入部分 ID + 未知 ID 时不丢弃漏传条目；空列表报错
  const partial = reorderPromptPresets({ orderedIds: [ids1to6[5], 'non_existent_id'] }, { storeFile });
  assert.equal(partial.total, 6, '部分排序列表不得丢失未列出的预设');
  assert.equal(partial.presets[1].id, ids1to6[5], '01 仍置顶排首位，06 应排在非置顶首位');
  assert.throws(() => reorderPromptPresets({ orderedIds: [] }, { storeFile }), /缺少有效的预设排序列表/);

  // 5. Controller 分发 promptPresets.reorder 动作
  const ctrl = createSidecarController({
    pluginRoot: PLUGIN_ROOT,
    reorderPromptPresetsFn: (payload) => reorderPromptPresets(payload, { storeFile }),
  });
  const viaCtrl = await ctrl.handlePanelAction('promptPresets.reorder', { orderedIds: ids1to6 });
  assert.equal(viaCtrl.ok, true);
  assert.equal(viaCtrl.total, 6);
});

await test('cn-core.cjs 与 cdp-injector.mjs 正确支持 enablePromptPresets 开关裁剪', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-presets-state-'));
  try {
    assert.equal(cnCore.readState(tmpDir).enablePromptPresets, true);
    cnCore.updateSettings({ enablePromptPresets: false }, { dataDir: tmpDir });
    assert.equal(cnCore.readState(tmpDir).enablePromptPresets, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const builder = createCdpBundleBuilder({ pluginRoot: PLUGIN_ROOT });
  const enabledBundle = builder.buildBundle({ enablePromptPresets: true });
  new vm.Script(enabledBundle.source, { filename: 'bundle-with-presets.js' });
  assert.ok(enabledBundle.source.includes('__agPromptPresetsInstalled'));
  assert.equal(enabledBundle.features.promptPresets, true);

  const disabledBundle = builder.buildBundle({ enablePromptPresets: false });
  new vm.Script(disabledBundle.source, { filename: 'bundle-without-presets.js' });
  assert.ok(!disabledBundle.source.includes('__agPromptPresetsInstalled'));
  assert.equal(disabledBundle.features.promptPresets, false);
});

// ---------------------------------------------------------------------------
// 2. 真实 Chromium (Edge Headless) 端到端交互与深浅色视觉验收
// ---------------------------------------------------------------------------
await test('真实 Chromium：模型按钮旁挂载、新建长段预设、点击填入微调、二次确认删除与热卸载', async () => {
  if (!fs.existsSync(EDGE_PATH)) {
    console.log('SKIP [Edge not installed on this machine]');
    return;
  }
  const scriptSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'cdp-prompt-presets.js'), 'utf8');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-presets-edge-'));
  const proc = spawn(
    EDGE_PATH,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let port = 0;
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(portFile)) {
      port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0]);
      if (port > 0) break;
    }
    await sleep(100);
  }
  assert.ok(port > 0, 'Edge CDP 启动失败');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><style>
  :root { --background:#16171a; --foreground:#f4f4f5; --muted-foreground:#9ca3af; --card:#1f2024; --border:rgba(255,255,255,0.12); --secondary:rgba(255,255,255,0.08); }
  html[data-theme="light"] { --background:#f7f7f8; --foreground:#1d1f21; --muted-foreground:#5d676f; --card:#ffffff; --border:rgba(0,0,0,0.12); --secondary:rgba(0,0,0,0.06); }
  body { margin:0; height:100vh; display:flex; flex-direction:column; justify-content:flex-end; background:var(--background); color:var(--foreground); font-family:"Microsoft YaHei UI",system-ui,sans-serif; padding:24px; box-sizing:border-box; }
  .composer-box { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:12px; width:560px; }
  .editor { min-height:42px; padding:6px 8px; font-size:14px; line-height:22px; outline:none; white-space:pre-wrap; }
  .footer { display:flex; align-items:center; justify-content:space-between; margin-top:8px; padding-top:6px; border-top:1px solid var(--border); }
  .footer-left, .footer-right { display:flex; align-items:center; gap:6px; }
  .native-btn { height:24px; padding:0 8px; border-radius:6px; border:0; background:transparent; color:var(--muted-foreground); font:inherit; font-size:12px; cursor:pointer; }
</style></head>
<body>
  <div class="composer-box" data-testid="agent-input-box">
    <div id="ed" class="editor" contenteditable="true"></div>
    <div class="footer">
      <div class="footer-left" id="footer-left">
        <button class="native-btn" id="plus-btn">+</button>
        <button class="native-btn" data-testid="model-selector-trigger">Gemini 4 Neon 极高 ▾</button>
      </div>
      <div class="footer-right">
        <button class="native-btn" data-testid="permissions-selector-trigger">规划 ▴</button>
      </div>
    </div>
  </div>
</body></html>`;

  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception');
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
      errors.push((m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 640, height: 560, deviceScaleFactor: 2, mobile: false });
    await send('Page.setDocumentContent', { frameId: target.id, html });
    await sleep(100);

    const setupRes = await send('Runtime.evaluate', {
      expression: `(async () => {
        const db = [
          {
            id: 'preset_seed_1',
            name: '架构深度审查清单',
            content: '请以资深架构师视角审查以下改动：\\n1. 边界条件与并发竞态\\n2. 安全与隐私脱敏\\n3. 给出按 P0/P1/P2 排序的可落地修复建议',
            pinned: true,
            useCount: 4,
            createdAt: Date.now() - 5000,
            updatedAt: Date.now() - 5000,
            lastUsedAt: Date.now() - 1000,
          },
          {
            id: 'preset_seed_2',
            name: '发布前全量回归',
            content: '请帮我核对版本号、运行架构守卫与全量单元测试，并输出一份简明发布变更日志。',
            pinned: false,
            useCount: 2,
            createdAt: Date.now() - 4000,
            updatedAt: Date.now() - 4000,
            lastUsedAt: Date.now() - 2000,
          }
        ];
        window.__submitted = false;
        window.__presetActions = [];
        window.__kupaFeatures = { promptPresets: true };
        window.__kupaFeatureListeners = new Set();
        window.__kupaOnFeaturesChange = (fn) => { window.__kupaFeatureListeners.add(fn); return () => window.__kupaFeatureListeners.delete(fn); };
        window.__kupaSetFeatures = (next) => {
          window.__kupaFeatures = Object.assign({}, window.__kupaFeatures, next);
          for (const fn of window.__kupaFeatureListeners) fn(window.__kupaFeatures);
        };
        window.__kupadeskDesktopBridge = {
          invoke: async (action, payload) => {
            window.__presetActions.push({ action, payload });
            if (action === 'promptPresets.list') {
              return { ok: true, data: { presets: db.slice(), total: db.length, maxPresets: 200 } };
            }
            if (action === 'promptPresets.save') {
              const idx = payload.id ? db.findIndex(x => x.id === payload.id) : -1;
              let item;
              if (idx >= 0) {
                item = Object.assign({}, db[idx], { name: payload.name, content: payload.content, pinned: Boolean(payload.pinned), updatedAt: Date.now() });
                db[idx] = item;
              } else {
                item = { id: 'preset_new_' + (db.length + 1), name: payload.name, content: payload.content, pinned: Boolean(payload.pinned), useCount: 0, createdAt: Date.now(), updatedAt: Date.now(), lastUsedAt: 0 };
                db.unshift(item);
              }
              return { ok: true, data: { preset: item, presets: db.slice(), total: db.length, maxPresets: 200 } };
            }
            if (action === 'promptPresets.delete') {
              const i = db.findIndex(x => x.id === payload.id);
              if (i >= 0) db.splice(i, 1);
              return { ok: true, data: { deleted: i >= 0, deletedId: payload.id, presets: db.slice(), total: db.length, maxPresets: 200 } };
            }
            if (action === 'promptPresets.use') {
              return { ok: true, data: { ok: true, presets: db.slice() } };
            }
            if (action === 'promptPresets.reorder') {
              const byId = new Map(db.map((x) => [x.id, x]));
              const next = [];
              const seen = new Set();
              for (const id of (payload.orderedIds || [])) {
                if (!seen.has(id) && byId.has(id)) {
                  seen.add(id);
                  const copy = Object.assign({}, byId.get(id));
                  if (id === payload.draggedId && typeof payload.targetPinned === 'boolean') {
                    copy.pinned = payload.targetPinned;
                  }
                  next.push(copy);
                }
              }
              for (const item of db) {
                if (!seen.has(item.id)) next.push(Object.assign({}, item));
              }
              next.forEach((item, idx) => { item.sortOrder = idx; });
              db.length = 0;
              db.push(...next);
              return { ok: true, data: { ok: true, presets: db.slice(), total: db.length, maxPresets: 200 } };
            }
            return { ok: true, data: {} };
          }
        };

        ${scriptSrc}

        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        await sleep(100);
        const trig = document.querySelector('[data-kupa-presets-trigger="1"]');
        const modelBtn = document.querySelector('[data-testid="model-selector-trigger"]');
        const mountedRightAfterModel = Boolean(trig && modelBtn && modelBtn.nextElementSibling === trig);
        trig.shadowRoot.querySelector('.kp-btn').click();
        await sleep(120);
        return { mountedRightAfterModel };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(setupRes.exceptionDetails, undefined, JSON.stringify(setupRes.exceptionDetails));
    assert.equal(setupRes.result.value.mountedRightAfterModel, true, '快捷预设按钮必须紧贴模型选择器右侧挂载');

    // 截取深色/亮色弹窗视觉验收图
    const art = __getArtifactDir('kupa-presets-visual-');
    try {
      const darkShot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(art.dir, 'v2311-prompt-presets-dark.png'), Buffer.from(darkShot.data, 'base64'));
      await send('Runtime.evaluate', {
        expression: `(() => {
          document.documentElement.setAttribute('data-theme', 'light');
          const host = document.getElementById('kupa-presets-popover-host');
          if (host) host.dataset.theme = 'light';
          const trig = document.querySelector('[data-kupa-presets-trigger="1"]');
          if (trig) trig.dataset.theme = 'light';
        })()`,
      });
      await sleep(80);
      const lightShot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(art.dir, 'v2311-prompt-presets-light.png'), Buffer.from(lightShot.data, 'base64'));
      await send('Runtime.evaluate', {
        expression: `(() => {
          document.documentElement.removeAttribute('data-theme');
          const host = document.getElementById('kupa-presets-popover-host');
          if (host) host.dataset.theme = 'dark';
          const trig = document.querySelector('[data-kupa-presets-trigger="1"]');
          if (trig) trig.dataset.theme = 'dark';
        })()`,
      });
      await sleep(40);
    } finally {
      if (art.owned) {
        try { fs.rmSync(art.dir, { recursive: true, force: true }); } catch {}
      }
    }

    const flowRes = await send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const popHost = document.getElementById('kupa-presets-popover-host');
        const sr = popHost.shadowRoot;
        const trigBtn = document.querySelector('[data-kupa-presets-trigger="1"]').shadowRoot.querySelector('.kp-btn');
        const ed = document.getElementById('ed');

        // 1. 点击预设卡片 -> 多行文本完整填入输入框且不自动发送
        sr.querySelector('[data-kp-id="preset_seed_1"]').click();
        await sleep(100);
        const insertedText = ed.innerText;
        const popClosedAfterInsert = sr.getElementById('kp-pop').getAttribute('data-state') !== 'open';

        // 2. 再次打开 -> 新建预设 -> 从当前输入框导入 -> 保存
        trigBtn.click();
        await sleep(100);
        sr.querySelector('[data-kp-act="new"]').click();
        await sleep(80);
        sr.querySelector('[data-kp-act="import-draft"]').click();
        await sleep(30);
        const importedLen = sr.getElementById('kp-content-input').value.length;
        const nameInput = sr.getElementById('kp-name-input');
        nameInput.value = '我的自定义长预设';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        sr.querySelector('[data-kp-act="save"]').click();
        await sleep(100);
        const listContainsNew = sr.getElementById('kp-list-body').textContent.includes('我的自定义长预设');

        // 3. 删除二次确认：首次点击不删除，二次点击确认删除
        sr.querySelector('[data-kp-act="delete-ask"][data-kp-id="preset_seed_2"]').click();
        await sleep(40);
        const hasConfirmBtn = Boolean(sr.querySelector('[data-kp-act="delete-confirm"][data-kp-id="preset_seed_2"]'));
        sr.querySelector('[data-kp-act="delete-confirm"][data-kp-id="preset_seed_2"]').click();
        await sleep(100);
        const deletedFromList = !sr.getElementById('kp-list-body').textContent.includes('发布前全量回归');

        // 4. 跨弹窗互斥事件自动关闭
        window.dispatchEvent(new CustomEvent('kupa-composer-popover-open', { detail: { source: 'quota' } }));
        await sleep(60);
        const closedByOtherPopover = sr.getElementById('kp-pop').getAttribute('data-state') !== 'open';

        // 4.5 性能回归守卫：长预设预览截断 <=161 字（仍可搜到末尾关键词）、resize/高度变化零 getBoundingClientRect、编辑器与 xterm 噪声零重扫
        const hugeContent = '前置说明段落 '.repeat(600) + 'TAIL_UNIQUE_TOKEN_999';
        const hugeSaved = await window.__kupadeskDesktopBridge.invoke('promptPresets.save', { name: '超长模板', content: hugeContent });
        const hugeId = hugeSaved.data.preset.id;
        const extra1Saved = await window.__kupadeskDesktopBridge.invoke('promptPresets.save', { name: '额外模板 A', content: '模板 A 正文' });
        const extra1Id = extra1Saved.data.preset.id;
        await window.__kupadeskDesktopBridge.invoke('promptPresets.save', { name: '额外模板 B', content: '模板 B 正文' });
        trigBtn.click();
        await sleep(140);
        const popEl = sr.getElementById('kp-pop');
        const popRectOpen = popEl.getBoundingClientRect();
        const trigRectOpen = trigBtn.getBoundingClientRect();
        const popoverStaysAboveTriggerInViewport =
          popRectOpen.bottom <= trigRectOpen.top + 2 &&
          popRectOpen.bottom <= window.innerHeight &&
          popRectOpen.top >= 8;
        const hugeCard = sr.querySelector('[data-kp-id="' + hugeId + '"]');
        const hugePreviewLen = hugeCard ? (hugeCard.querySelector('.kp-item-preview')?.textContent || '').length : -1;
        const hugeCharsLabel = hugeCard ? (hugeCard.querySelector('.kp-item-chars')?.textContent || '') : '';
        const searchInput = sr.getElementById('kp-search-input');
        let tailSearchMatched = false;
        let dragDisabledWhileSearching = false;
        if (searchInput) {
          searchInput.value = 'TAIL_UNIQUE_TOKEN_999';
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
          tailSearchMatched = Boolean(sr.querySelector('[data-kp-id="' + hugeId + '"]')) && !sr.querySelector('[data-kp-id="' + extra1Id + '"]');
          const hWhileSearch = sr.querySelector('[data-kp-drag-handle]');
          dragDisabledWhileSearching = Boolean(hWhileSearch && hWhileSearch.classList.contains('disabled'));
          // 清空搜索以验证指针拖动排序
          searchInput.value = '';
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        }

        // 4.6 真实指针拖动排序：把第 3 条拖到第 1 条上方，应触发 promptPresets.reorder、更新顺序且不误填入编辑器
        const editorBeforeDrag = ed.innerText;
        const cardsBeforeDrag = Array.from(sr.querySelectorAll('.kp-item[data-kp-id]'));
        const idsBeforeDrag = cardsBeforeDrag.map((el) => el.getAttribute('data-kp-id'));
        let draggedMovedToTop = false;
        let reorderActionCalled = false;
        let editorUnchangedAfterDrag = false;
        if (cardsBeforeDrag.length >= 3) {
          const srcCard = cardsBeforeDrag[2];
          const srcId = srcCard.getAttribute('data-kp-id');
          const srcHandle = srcCard.querySelector('[data-kp-drag-handle]');
          const dstCard = cardsBeforeDrag[0];
          const hRect = srcHandle.getBoundingClientRect();
          const dRect = dstCard.getBoundingClientRect();
          srcHandle.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              composed: true,
              button: 0,
              pointerId: 1,
              clientX: hRect.left + hRect.width / 2,
              clientY: hRect.top + hRect.height / 2,
            })
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              pointerId: 1,
              clientX: hRect.left + hRect.width / 2,
              clientY: dRect.top + 4,
            })
          );
          window.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              pointerId: 1,
              clientX: hRect.left + hRect.width / 2,
              clientY: dRect.top + 4,
            })
          );
          await sleep(100);
          const idsAfterDrag = Array.from(sr.querySelectorAll('.kp-item[data-kp-id]')).map((el) =>
            el.getAttribute('data-kp-id')
          );
          draggedMovedToTop = idsAfterDrag[0] === srcId && idsBeforeDrag[0] !== srcId;
          reorderActionCalled = window.__presetActions.some(
            (a) => a.action === 'promptPresets.reorder' && Array.isArray(a.payload?.orderedIds) && a.payload.orderedIds[0] === srcId
          );
          editorUnchangedAfterDrag = ed.innerText === editorBeforeDrag;
        }
        trigBtn.click(); // 收起弹层
        await sleep(200);

        const composerBox = document.querySelector('[data-testid="agent-input-box"]');
        let resizeBoxRectReads = 0;
        const origComposerRect = composerBox.getBoundingClientRect.bind(composerBox);
        composerBox.getBoundingClientRect = function () {
          resizeBoxRectReads++;
          return origComposerRect();
        };
        for (let i = 0; i < 6; i++) {
          window.dispatchEvent(new Event('resize'));
        }
        // 触发 ResizeObserver 宽度变窄（<520）及多行增高：必须通过 contentRect.width 响应，零 getBoundingClientRect
        composerBox.style.width = '420px';
        composerBox.style.minHeight = '140px';
        await sleep(100);
        const compactAppliedViaRo = trigBtn.classList.contains('compact');
        composerBox.style.width = '560px';
        await sleep(80);
        composerBox.getBoundingClientRect = origComposerRect;

        // 编辑器 contenteditable 与 .xterm 噪声变更不得触发 model-selector-trigger 查询
        let noiseQueryCount = 0;
        const origElQs = Element.prototype.querySelector;
        Element.prototype.querySelector = function (sel) {
          if (String(sel).includes('model-selector-trigger')) noiseQueryCount++;
          return origElQs.call(this, sel);
        };
        const xterm = document.createElement('div');
        xterm.className = 'xterm';
        document.body.appendChild(xterm);
        await sleep(20);
        noiseQueryCount = 0;
        for (let i = 0; i < 20; i++) {
          const p = document.createElement('p');
          p.textContent = '编辑器输入段落 ' + i;
          ed.appendChild(p);
          const row = document.createElement('div');
          row.textContent = 'terminal output line ' + i;
          xterm.appendChild(row);
        }
        await sleep(100);
        Element.prototype.querySelector = origElQs;
        xterm.remove();

        // 5. 热关闭彻底卸载
        window.__kupaSetFeatures({ promptPresets: false });
        await sleep(50);

        return {
          insertedText,
          popClosedAfterInsert,
          importedLen,
          listContainsNew,
          hasConfirmBtn,
          deletedFromList,
          closedByOtherPopover,
          hugePreviewLen,
          hugeCharsLabel,
          popoverStaysAboveTriggerInViewport,
          tailSearchMatched,
          dragDisabledWhileSearching,
          draggedMovedToTop,
          reorderActionCalled,
          editorUnchangedAfterDrag,
          resizeBoxRectReads,
          compactAppliedViaRo,
          noiseQueryCount,
          triggerAfterDestroy: Boolean(document.querySelector('[data-kupa-presets-trigger="1"]')),
          popoverAfterDestroy: Boolean(document.getElementById('kupa-presets-popover-host')),
          installedAfterDestroy: Boolean(window.__agPromptPresetsInstalled),
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    assert.equal(flowRes.exceptionDetails, undefined, JSON.stringify(flowRes.exceptionDetails));
    const r = flowRes.result.value;
    assert.ok(r.insertedText.includes('1. 边界条件与并发竞态') && r.insertedText.includes('3. 给出按 P0/P1/P2'), '长段多行预设必须完整填入输入框');
    assert.equal(r.popClosedAfterInsert, true);
    assert.ok(r.importedLen > 30, '从当前输入框导入应自动复制输入框内容');
    assert.equal(r.listContainsNew, true, '新建预设后应立即出现在列表中');
    assert.equal(r.hasConfirmBtn, true, '删除操作必须要求二次确认防误删');
    assert.equal(r.deletedFromList, true, '确认删除后应立即移除条目');
    assert.equal(r.closedByOtherPopover, true, '打开其他底栏弹层时应自动互斥收起');
    assert.ok(r.hugePreviewLen > 0 && r.hugePreviewLen <= 161, `超长预设预览必须截断至 ≤161 字防 DOM 膨胀，实际 ${r.hugePreviewLen}`);
    assert.ok(r.hugeCharsLabel.includes('4221'), `字数标签仍应显示完整长度，实际 ${r.hugeCharsLabel}`);
    assert.equal(r.popoverStaysAboveTriggerInViewport, true, '加载多条预设后弹窗必须保持在触发按钮上方且不掉出视口底部');
    assert.equal(r.tailSearchMatched, true, '截断预览后搜索仍必须匹配长预设末尾关键词');
    assert.equal(r.dragDisabledWhileSearching, true, '搜索过滤状态下应禁用拖动排序手柄');
    assert.equal(r.draggedMovedToTop, true, '拖动第 3 条预设到顶部后列表顺序应立即更新');
    assert.equal(r.reorderActionCalled, true, '拖动松手后必须调用 promptPresets.reorder 持久化顺序');
    assert.equal(r.editorUnchangedAfterDrag, true, '拖动排序松手不得误触发填入输入框');
    assert.equal(r.resizeBoxRectReads, 0, '关闭弹层 resize 与 ResizeObserver 响应不得触发 getBoundingClientRect 强制回流');
    assert.equal(r.compactAppliedViaRo, true, 'ResizeObserver 应通过 contentRect.width 切换 compact 样式');
    assert.equal(r.noiseQueryCount, 0, 'contenteditable 与 .xterm 内部变更不得穿透触发 model-selector-trigger 扫描');
    assert.equal(r.triggerAfterDestroy, false);
    assert.equal(r.popoverAfterDestroy, false);
    assert.equal(r.installedAfterDestroy, false);
    assert.deepEqual(errors, [], '浏览器运行过程应零 console.error / 未捕获异常');
  } finally {
    try { ws.close(); } catch {}
    try { proc.kill(); } catch {}
    await sleep(250);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
});

console.log(`\nALL ${passed} PROMPT PRESETS TESTS PASSED!`);
