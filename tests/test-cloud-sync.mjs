import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PLUGIN_ROOT } from './_helpers.mjs';
import {
  applyColdConfigDirect,
  applyPendingColdChanges,
  getLastColdApplyRecord,
  getPendingApplyPath,
  getPendingColdApplySummary,
  stageColdChanges,
} from '../lib/sync-cold-apply.mjs';
import { runSyncCliCommand } from '../lib/sync-cli.mjs';
import {
  decryptSecretsVault,
  encryptSecretsVault,
  extractSecretsFromMcpConfig,
  hydrateSecretsIntoMcpConfig,
  loadLocalCredential,
  saveLocalCredential,
} from '../lib/sync-crypto.mjs';
import { createSyncEngine } from '../lib/sync-engine.mjs';
import {
  collectLocalSyncBundle,
  decodeSnapshotArchive,
  encodeSnapshotArchive,
  isSafeSyncRelPath,
  resolveSyncRoots,
} from '../lib/sync-manifest.mjs';
import {
  applyPluginBlobArchive,
  buildZipBuffer,
  CURRENT_PLATFORM_TAG,
  detectPluginRuntimeHint,
  extractZipBuffer,
  getStagedPluginBlobPath,
  packPluginBlob,
  stagePluginBlobZip,
} from '../lib/sync-plugin-blobs.mjs';
import {
  createGdriveAppDataTransport,
  startGdrivePkceLogin,
} from '../lib/sync-transport-gdrive.mjs';
import { createSidecarController } from '../sidecars/prompt_panel/controller.mjs';
import { createSyncCoordinator } from '../sidecars/prompt_panel/sync-coordinator.mjs';

const require = createRequire(import.meta.url);
const cdpLauncher = require('../lib/cdp-launcher.cjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-cloud-sync-test-'));

function writeFile(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

function makeFakeHome(name) {
  const homeDir = path.join(tmpRoot, name);
  const roots = resolveSyncRoots({ homeDir });
  fs.mkdirSync(roots.configDir, { recursive: true });
  fs.mkdirSync(roots.dataDir, { recursive: true });
  return { homeDir, roots };
}

try {
  // -------------------------------------------------------------------------
  // 1. E2EE secrets.enc (scrypt + AES-256-GCM) & MCP secret extraction/hydration
  // -------------------------------------------------------------------------
  {
    assert.throws(() => encryptSecretsVault({ a: '1' }, '12345'), /至少需要 6 个字符/);
    const env = encryptSecretsVault({ 'kupa.customTranslateApiKey': 'sk-secret-9999999999999999' }, 'master-pass-2026');
    assert.equal(env.format, 'kupa-sync-e2ee-v1');
    const dec = decryptSecretsVault(env, 'master-pass-2026');
    assert.equal(dec['kupa.customTranslateApiKey'], 'sk-secret-9999999999999999');
    assert.throws(() => decryptSecretsVault(env, 'wrong-password'), /主密码错误/);
    const tampered = { ...env, ciphertext: Buffer.from('tampered-bytes').toString('base64') };
    assert.throws(() => decryptSecretsVault(tampered, 'master-pass-2026'), /主密码错误|损坏/);

    const rawMcp = {
      mcpServers: {
        demo: {
          command: 'node',
          args: ['server.js', '--token=sk-live-abcdef1234567890'],
          env: {
            NORMAL_FLAG: 'enabled',
            OPENAI_API_KEY: 'sk-proj-secret12345678901234',
          },
          headers: {
            Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload1234.sig567890',
          },
        },
      },
    };
    const { sanitized, secrets } = extractSecretsFromMcpConfig(rawMcp);
    assert.equal(sanitized.mcpServers.demo.env.NORMAL_FLAG, 'enabled');
    assert.match(sanitized.mcpServers.demo.env.OPENAI_API_KEY, /^\$\{KUPA_SECRET:mcp\.demo\.env\.OPENAI_API_KEY\}$/);
    assert.match(sanitized.mcpServers.demo.headers.Authorization, /^\$\{KUPA_SECRET:/);
    assert.ok(Object.keys(secrets).length === 3);
    assert.equal(JSON.stringify(sanitized).includes('sk-proj-secret'), false, '脱敏后的 mcp_config.json 不得残留明文密钥');

    const hydrated = hydrateSecretsIntoMcpConfig(sanitized, secrets);
    assert.deepEqual(hydrated, rawMcp, '解密后必须 100% 还原原始 MCP 配置');

    // Local credential store (0600 mode in isolated test)
    const credDir = path.join(tmpRoot, 'cred-test');
    saveLocalCredential(credDir, 'test_tok', 'refresh-xyz-123', { useOsStore: false });
    assert.equal(loadLocalCredential(credDir, 'test_tok', { useOsStore: false }), 'refresh-xyz-123');
    saveLocalCredential(credDir, 'test_tok', '', { useOsStore: false });
    assert.equal(loadLocalCredential(credDir, 'test_tok', { useOsStore: false }), '');
  }
  console.log('Test 1 (E2EE secrets.enc & MCP 脱敏/还原) PASSED');

  // -------------------------------------------------------------------------
  // 2. Asset layering, .syncignore, ${HOME} normalization & path-traversal guard
  // -------------------------------------------------------------------------
  const primary = makeFakeHome('host-primary');
  const longPresetBody = '长段提示词预设内容。'.repeat(1600); // > 16,000 chars
  {
    writeFile(path.join(primary.roots.geminiDir, 'GEMINI.md'), '# 全局规则\n- 保持中文\n');
    writeFile(path.join(primary.roots.configDir, 'rules', 'team.md'), '# Team Rule\n');
    writeFile(path.join(primary.roots.configDir, 'skills', 'my-skill', 'SKILL.md'), '# Custom Skill\n');
    writeFile(path.join(primary.roots.geminiDir, 'skills', 'user-skill', 'SKILL.md'), '# User Skill\n');
    writeFile(
      path.join(primary.roots.configDir, 'config.json'),
      JSON.stringify({
        userSettings: {
          permissionPreset: 'review',
          verboseConversationSteps: true,
          remoteControlHostname: 'DESKTOP-PRIMARY-ONLY',
          remoteControlEnabled: true,
        },
        plugins: {
          'chrome-devtools-plugin': {
            installedFrom: {
              id: 'antigravity-plugins-official/plugin/chrome-devtools-plugin',
              marketplace: 'antigravity-plugins-official',
              version: '1.10.1',
            },
            enabled: true,
          },
          'cloudflare': {
            installedFrom: {
              id: 'antigravity-plugins-partners/plugin/cloudflare',
              marketplace: 'antigravity-plugins-partners',
              version: '1.0.4',
            },
            enabled: false,
          },
          'custom-tool': { enabled: true },
        },
      }, null, 2)
    );
    // Custom plugin source + ignored artifacts
    writeFile(path.join(primary.roots.configDir, 'plugins', 'custom-tool', 'plugin.json'), '{"name":"custom-tool"}\n');
    writeFile(path.join(primary.roots.configDir, 'plugins', 'custom-tool', 'index.js'), 'console.log("ok");\n');
    writeFile(path.join(primary.roots.configDir, 'plugins', 'custom-tool', 'node_modules', 'pkg', 'a.js'), 'ignored');
    writeFile(path.join(primary.roots.configDir, 'skills', 'my-skill', 'bin.exe'), 'MZ-binary-in-skill');
    writeFile(path.join(primary.roots.configDir, 'plugins', 'custom-native', 'plugin.json'), '{"name":"custom-native"}\n');
    writeFile(path.join(primary.roots.configDir, 'plugins', 'custom-native', 'bin.exe'), 'MZ-binary');
    // Marketplace plugin dir & prompt-injector dir must NEVER be copied as raw files
    writeFile(path.join(primary.roots.configDir, 'plugins', 'chrome-devtools-plugin', 'server.js'), 'market');
    writeFile(path.join(primary.roots.configDir, 'plugins', 'prompt-injector', 'plugin.json'), '{"name":"kupa-cn-toolkit"}');
    // MCP with ${HOME} path + secret
    writeFile(
      path.join(primary.roots.configDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          localSrv: {
            command: path.join(primary.homeDir, 'tools', 'srv.cmd'),
            env: { API_TOKEN: 'sk-primary-token-9876543210987654' },
          },
        },
      }, null, 2)
    );
    // Kupa state + long prompt presets
    writeFile(
      path.join(primary.roots.dataDir, 'state.json'),
      JSON.stringify({
        enableFileReveal: true,
        translateEngine: 'local',
        cdpPort: 9222,
        lastClientVersion: '2.39.0',
        customTranslateBaseUrl: 'https://api.deepseek.com/v1',
        customTranslateModel: 'deepseek-chat',
        customTranslateApiKey: 'sk-deepseek-key-1234567890123456',
      }, null, 2)
    );
    writeFile(
      path.join(primary.roots.dataDir, 'prompt-presets.json'),
      JSON.stringify({ version: 1, presets: [{ id: 'p1', title: '长预设', content: longPresetBody }] }, null, 2)
    );

    const bundle = collectLocalSyncBundle({
      homeDir: primary.homeDir,
      dataDir: primary.roots.dataDir,
      passphrase: 'sync-secret-pass',
    });

    assert.ok(bundle.files['gemini/GEMINI.md']);
    assert.ok(bundle.files['config/rules/team.md']);
    assert.ok(bundle.files['config/skills/my-skill/SKILL.md']);
    assert.ok(bundle.files['skills/user-skill/SKILL.md']);
    assert.ok(bundle.files['plugins/custom-tool/index.js']);
    assert.equal(bundle.files['plugins/custom-tool/node_modules/pkg/a.js'], undefined, '必须排除 node_modules');
    assert.equal(bundle.files['config/skills/my-skill/bin.exe'], undefined, '热文本目录必须排除 .exe 二进制');
    assert.ok(
      bundle.binaryPluginCandidates.some((c) => c.id === 'custom-native'),
      '目录内含原生二进制的插件（即使无 mcp_config.json）应走二进制 Blob 通道'
    );
    assert.equal(bundle.files['plugins/chrome-devtools-plugin/server.js'], undefined, '官方市场插件不得硬拷贝文件');
    assert.equal(bundle.files['plugins/prompt-injector/plugin.json'], undefined, 'prompt-injector 自身必须排除');
    assert.equal(bundle.marketplacePlugins.length, 2);
    assert.equal(bundle.marketplacePlugins[0].installedFrom, 'chrome-devtools-plugin@antigravity-plugins-official');
    assert.equal(bundle.marketplacePlugins[0].catalogId, 'antigravity-plugins-official/plugin/chrome-devtools-plugin');
    assert.equal(bundle.marketplacePlugins[1].installedFrom, 'cloudflare@antigravity-plugins-partners');
    assert.equal(bundle.marketplacePlugins[1].enabled, false);
    assert.equal(bundle.coldConfig.userSettings.permissionPreset, 'review');
    assert.equal('remoteControlHostname' in bundle.coldConfig.userSettings, false, '机器专属字段不得进入白名单');
    assert.ok(bundle.files['config/mcp_config.json'].content.includes('${HOME}'), 'MCP 路径必须归一化为 ${HOME}');
    assert.equal(bundle.files['config/mcp_config.json'].content.includes('sk-primary-token'), false);
    assert.equal(bundle.files['kupa/state.json'].content.includes('sk-deepseek-key'), false);
    assert.equal(bundle.files['kupa/state.json'].content.includes('9222'), false, '机器本地 cdpPort 不得同步');
    assert.equal(bundle.hasSecrets, true);
    assert.equal(bundle.secretCount, 2);

    // Path traversal & tampered snapshot rejection
    assert.equal(isSafeSyncRelPath('../evil.txt'), false);
    assert.equal(isSafeSyncRelPath('plugins/prompt-injector/a.js'), false);
    assert.equal(isSafeSyncRelPath('config/config.json'), false);
    assert.equal(isSafeSyncRelPath('gemini/GEMINI.md'), true);
    const evilGz = zlib.gzipSync(
      Buffer.from(JSON.stringify({ schemaVersion: 1, files: { '../../escape.txt': { content: 'bad', sha256: 'x' } } }), 'utf8')
    );
    assert.throws(() => decodeSnapshotArchive(evilGz), /非法路径/);
  }
  console.log('Test 2 (资产分层、路径归一化与路径穿越防线) PASSED');

  // -------------------------------------------------------------------------
  // 3. Local Folder Backend: Primary -> Secondary + Pull-First + Cold Staging + 20-Snapshot Pruning + Rollback
  // -------------------------------------------------------------------------
  const sharedCloudDir = path.join(tmpRoot, 'cloud-folder');
  const secondary = makeFakeHome('host-secondary');
  writeFile(
    path.join(secondary.roots.configDir, 'config.json'),
    JSON.stringify({
      userSettings: {
        permissionPreset: 'ask',
        remoteControlHostname: 'LAPTOP-SECONDARY-KEEP',
      },
      plugins: {},
    }, null, 2)
  );
  writeFile(
    path.join(secondary.roots.dataDir, 'state.json'),
    JSON.stringify({ cdpPort: 9555, enableFileReveal: false }, null, 2)
  );

  const primaryEngine = createSyncEngine({
    homeDir: primary.homeDir,
    dataDir: primary.roots.dataDir,
    credOpts: { useOsStore: false },
  });
  const secondaryEngine = createSyncEngine({
    homeDir: secondary.homeDir,
    dataDir: secondary.roots.dataDir,
    credOpts: { useOsStore: false },
  });

  // Default opt-in check
  assert.equal(primaryEngine.getStatus().enabled, false);
  primaryEngine.startIfEnabled(); // Must be no-op

  primaryEngine.configure({
    enabled: true,
    backend: 'local',
    role: 'primary',
    localDir: sharedCloudDir,
    passphrase: 'sync-secret-pass',
    autoWatch: false,
  });
  const push1 = await primaryEngine.push();
  assert.equal(push1.ok, true);
  assert.equal(push1.revision, 1);
  assert.equal(push1.hasSecrets, true);

  // Regression: repeated push with E2EE secrets enabled and zero changes must skip cleanly (deterministic HMAC contentHash)
  const push1Dup = await primaryEngine.push();
  assert.equal(push1Dup.ok, true);
  assert.equal(push1Dup.skipped, true, '启用 E2EE 主密码且文件未变化时，重复推送必须命中 up_to_date 跳过');
  assert.equal(push1Dup.revision, 1);

  // Pull-First Anti-Wipe Guard on fresh Secondary (even if temporarily set primary!)
  secondaryEngine.configure({
    enabled: true,
    backend: 'local',
    role: 'primary',
    localDir: sharedCloudDir,
    passphrase: 'sync-secret-pass',
    autoWatch: false,
  });
  await assert.rejects(() => secondaryEngine.push(), /Pull-First/);

  // Secondary switches to secondary role and pulls v1
  secondaryEngine.configure({ role: 'secondary' });
  const pull1 = await secondaryEngine.pull({ force: true });
  assert.equal(pull1.ok, true);
  assert.equal(pull1.revision, 1);
  assert.equal(pull1.secretsVaultLocked, false);
  assert.equal(pull1.stagedPending, true);
  assert.equal(pull1.missingMarketplace.length, 1, '已禁用的官方插件 cloudflare 不应进入待装清单');
  assert.equal(pull1.missingMarketplace[0].id, 'chrome-devtools-plugin');

  // Verify hot assets landed & ${HOME} expanded & secrets hydrated while keeping local cdpPort
  assert.equal(fs.readFileSync(path.join(secondary.roots.geminiDir, 'GEMINI.md'), 'utf8'), '# 全局规则\n- 保持中文\n');
  const secMcp = JSON.parse(fs.readFileSync(path.join(secondary.roots.configDir, 'mcp_config.json'), 'utf8'));
  assert.equal(secMcp.mcpServers.localSrv.command, path.join(secondary.homeDir, 'tools', 'srv.cmd'));
  assert.equal(secMcp.mcpServers.localSrv.env.API_TOKEN, 'sk-primary-token-9876543210987654');
  const secState = JSON.parse(fs.readFileSync(path.join(secondary.roots.dataDir, 'state.json'), 'utf8'));
  assert.equal(secState.cdpPort, 9555, '副机本地 cdpPort 必须保留');
  assert.equal(secState.enableFileReveal, true);
  assert.equal(secState.customTranslateApiKey, 'sk-deepseek-key-1234567890123456');
  const secPresets = JSON.parse(fs.readFileSync(path.join(secondary.roots.dataDir, 'prompt-presets.json'), 'utf8'));
  assert.equal(secPresets.presets[0].content, longPresetBody);

  // Tampering pending-apply.json seal must be rejected
  const pendingFile = getPendingApplyPath(secondary.roots.dataDir);
  const origPendingText = fs.readFileSync(pendingFile, 'utf8');
  const tamperedPending = JSON.parse(origPendingText);
  tamperedPending.coldConfig.userSettings.permissionPreset = 'hacked';
  fs.writeFileSync(pendingFile, JSON.stringify(tamperedPending), 'utf8');
  assert.throws(() => applyPendingColdChanges({ homeDir: secondary.homeDir, dataDir: secondary.roots.dataDir }), /SHA-256/);
  fs.writeFileSync(pendingFile, origPendingText, 'utf8');

  // Apply cold config -> creates .sync-bak, merges whitelist, preserves secondary remoteControlHostname
  const coldRes = secondaryEngine.applyPendingCold();
  assert.equal(coldRes.ok, true);
  assert.equal(coldRes.configResult.applied, true);
  assert.ok(fs.existsSync(coldRes.configResult.backupPath), '应用冷配置前必须先生成 .sync-bak 备份');
  const secCfgAfter = JSON.parse(fs.readFileSync(path.join(secondary.roots.configDir, 'config.json'), 'utf8'));
  assert.equal(secCfgAfter.userSettings.permissionPreset, 'review');
  assert.equal(secCfgAfter.userSettings.verboseConversationSteps, true);
  assert.equal(secCfgAfter.userSettings.remoteControlHostname, 'LAPTOP-SECONDARY-KEEP', '机器专属字段绝不可被覆盖');

  // Conflict preservation: both primary and secondary edit team.md after v1
  writeFile(path.join(primary.roots.configDir, 'rules', 'team.md'), '# Primary Edit v2\n');
  writeFile(path.join(secondary.roots.configDir, 'rules', 'team.md'), '# Secondary Local Edit\n');
  const push2 = await primaryEngine.push();
  assert.equal(push2.revision, 2);
  const pull2 = await secondaryEngine.pull({ force: true });
  assert.equal(pull2.conflicts.length, 1);
  assert.ok(fs.existsSync(pull2.conflicts[0].backupPath), '冲突时必须保留 *.conflict.<device> 本地副本');
  assert.equal(fs.readFileSync(pull2.conflicts[0].backupPath, 'utf8'), '# Secondary Local Edit\n');
  assert.equal(fs.readFileSync(path.join(secondary.roots.configDir, 'rules', 'team.md'), 'utf8'), '# Primary Edit v2\n');

  // 20-snapshot cap & rollback
  let rev5SnapId = '';
  for (let i = 3; i <= 23; i++) {
    writeFile(path.join(primary.roots.configDir, 'rules', 'team.md'), `# Primary Edit v${i}\n`);
    const pr = await primaryEngine.push();
    if (i === 5) rev5SnapId = pr.snapshotId;
  }
  const snapList = await secondaryEngine.listSnapshots();
  assert.equal(snapList.revision, 23);
  assert.equal(snapList.snapshots.length, 20, '云端必须自动裁剪为最多保留 20 代快照');
  const snapDirFiles = fs.readdirSync(path.join(sharedCloudDir, 'kupa-cn-sync', 'snapshots'));
  assert.equal(snapDirFiles.length, 20, '磁盘快照文件数也应裁剪为 20 个');

  const rbRes = await secondaryEngine.rollbackToSnapshot(rev5SnapId);
  assert.equal(rbRes.ok, true);
  assert.equal(fs.readFileSync(path.join(secondary.roots.configDir, 'rules', 'team.md'), 'utf8'), '# Primary Edit v5\n');
  primaryEngine.stop();
  secondaryEngine.stop();
  console.log('Test 3 (本地云盘主从同步、Pull-First防误删、冷态暂存、冲突备份与20代回滚) PASSED');

  // -------------------------------------------------------------------------
  // 4. Google Drive appDataFolder Transport + PKCE Loopback OAuth (mocked HTTP)
  // -------------------------------------------------------------------------
  {
    const driveStore = new Map(); // id -> { id, name, data: Buffer }
    let nextId = 1;
    let tokenCalls = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('https://oauth2.googleapis.com/token')) {
        tokenCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: `ya29.mock-${tokenCalls}`, refresh_token: '1//mock-refresh', expires_in: 3600 }),
        };
      }
      if (u.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        const parsed = new URL(u);
        assert.equal(parsed.searchParams.get('spaces'), 'appDataFolder');
        const q = parsed.searchParams.get('q') || '';
        const nameMatch = q.match(/name = '([^']+)'/);
        const files = [];
        for (const f of driveStore.values()) {
          if (!nameMatch || f.name === nameMatch[1]) {
            files.push({ id: f.id, name: f.name, size: String(f.data.length) });
          }
        }
        return { ok: true, status: 200, json: async () => ({ files }) };
      }
      if (u.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart')) {
        const raw = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body || '');
        const str = raw.toString('latin1');
        const metaMatch = str.match(/\{"name":"([^"]+)","parents":\["appDataFolder"\]\}/);
        assert.ok(metaMatch, 'multipart 必须写入 appDataFolder');
        const parts = str.split('\r\n\r\n');
        const payloadEnd = raw.lastIndexOf(Buffer.from('\r\n--'));
        const secondHeaderEnd = raw.indexOf(Buffer.from('\r\n\r\n'), raw.indexOf(Buffer.from('\r\n\r\n')) + 4) + 4;
        const contentBuf = raw.subarray(secondHeaderEnd, payloadEnd);
        const id = `gd-${nextId++}`;
        driveStore.set(id, { id, name: metaMatch[1], data: Buffer.from(contentBuf) });
        return { ok: true, status: 200, json: async () => ({ id }) };
      }
      if (u.startsWith('https://www.googleapis.com/upload/drive/v3/files/')) {
        const id = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
        const item = driveStore.get(id);
        assert.ok(item);
        item.data = Buffer.isBuffer(init.body) ? Buffer.from(init.body) : Buffer.from(init.body || '');
        return { ok: true, status: 200, json: async () => ({ id }) };
      }
      if (u.startsWith('https://www.googleapis.com/drive/v3/files/') && u.includes('alt=media')) {
        const id = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
        const item = driveStore.get(id);
        return {
          ok: Boolean(item),
          status: item ? 200 : 404,
          arrayBuffer: async () => item.data.buffer.slice(item.data.byteOffset, item.data.byteOffset + item.data.byteLength),
        };
      }
      if (init.method === 'DELETE' && u.startsWith('https://www.googleapis.com/drive/v3/files/')) {
        const id = decodeURIComponent(u.split('/files/')[1]);
        driveStore.delete(id);
        return { ok: true, status: 204 };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    // Loopback PKCE login test
    const loginSession = await startGdrivePkceLogin({
      clientId: 'demo-client.apps.googleusercontent.com',
      fetchFn: mockFetch,
      timeoutMs: 15_000,
    });
    const authU = new URL(loginSession.authUrl);
    assert.equal(authU.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.appdata');
    assert.equal(authU.searchParams.get('code_challenge_method'), 'S256');
    const cbRes = await fetch(`${loginSession.redirectUri}?code=mock-auth-code&state=${encodeURIComponent(authU.searchParams.get('state'))}`);
    assert.equal(cbRes.status, 200);
    const tokens = await loginSession.waitForTokens();
    assert.equal(tokens.refreshToken, '1//mock-refresh');

    // Transport CRUD test
    const gTransport = createGdriveAppDataTransport({
      clientId: 'demo-client.apps.googleusercontent.com',
      refreshToken: tokens.refreshToken,
      fetchFn: mockFetch,
    });
    assert.equal(await gTransport.readManifest(), null);
    await gTransport.writeSnapshot('r0001-snap', Buffer.from('gzip-bytes-1'));
    await gTransport.writeSnapshot('r0002-snap', Buffer.from('gzip-bytes-2'));
    await gTransport.writeManifest({ revision: 2, latestSnapshotId: 'r0002-snap', snapshots: [] });
    const m = await gTransport.readManifest();
    assert.equal(m.revision, 2);
    const s2 = await gTransport.readSnapshot('r0002-snap');
    assert.equal(s2.toString('utf8'), 'gzip-bytes-2');
    const pruned = await gTransport.pruneSnapshots(['r0002-snap']);
    assert.equal(pruned, 1);
  }
  console.log('Test 4 (Google Drive appDataFolder 传输层与 PKCE 回环授权) PASSED');

  // -------------------------------------------------------------------------
  // 5. Cold Bootstrap CLI (`sync-cli.mjs`) & Sidecar Coordinator/Controller
  // -------------------------------------------------------------------------
  {
    const freshMachine = makeFakeHome('host-fresh-cli');
    const agyInstalled = [];
    const bootRes = await runSyncCliCommand(
      ['bootstrap', '--backend', 'local', '--dir', sharedCloudDir, '--passphrase', 'sync-secret-pass', '--json'],
      {
        homeDir: freshMachine.homeDir,
        dataDir: freshMachine.roots.dataDir,
        credOpts: { useOsStore: false },
        resolveBin: () => 'fake-agy',
        spawnSyncFn: (_bin, args) => {
          agyInstalled.push(args);
          return { status: 0, stdout: 'installed', stderr: '' };
        },
      }
    );
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.pull.revision, 23);
    assert.equal(fs.readFileSync(path.join(freshMachine.roots.configDir, 'rules', 'team.md'), 'utf8'), '# Primary Edit v23\n');
    const freshCfg = JSON.parse(fs.readFileSync(path.join(freshMachine.roots.configDir, 'config.json'), 'utf8'));
    assert.equal(freshCfg.userSettings.permissionPreset, 'review', '冷启动 bootstrap 必须直接合并 config.json 白名单');
    assert.equal(agyInstalled.length, 1, '已禁用的官方插件 cloudflare 不应自动安装');
    assert.deepEqual(agyInstalled[0], ['plugin', 'install', 'chrome-devtools-plugin@antigravity-plugins-official']);

    // Sidecar coordinator + controller integration
    const coordHome = makeFakeHome('host-sidecar');
    const coord = createSyncCoordinator({
      homeDir: coordHome.homeDir,
      getDataDirFn: () => coordHome.roots.dataDir,
      credOpts: { useOsStore: false },
    });
    const ctrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      syncCoordinator: coord,
    });
    const st0 = await ctrl.handlePanelAction('state', {});
    assert.equal(st0.sync.enabled, false);
    const st1 = await ctrl.handlePanelAction('sync.action', {
      op: 'configure',
      enabled: true,
      backend: 'local',
      role: 'secondary',
      localDir: sharedCloudDir,
      passphrase: 'sync-secret-pass',
    });
    assert.equal(st1.sync.enabled, true);
    assert.equal(st1.sync.hasPassphrase, true);
    const stPull = await ctrl.handlePanelAction('sync.action', { op: 'pull', force: true });
    assert.equal(stPull.syncResult.result.revision, 23);
    assert.equal(stPull.sync.pendingCold.hasPending, true);
    const stCold = await ctrl.handlePanelAction('sync.action', { op: 'applyCold' });
    assert.equal(stCold.syncResult.result.ok, true);

    // Performance regression guard: getStatus() must NEVER spawn PowerShell DPAPI on polling
    writeFile(
      path.join(coordHome.roots.dataDir, 'sync-credentials.local.json'),
      JSON.stringify({ v: 1, entries: { gdrive_refresh_token: { scheme: 'win-dpapi', data: 'fake-b64' } } })
    );
    const tStatus0 = performance.now();
    for (let i = 0; i < 50; i++) coord.getSummary();
    const statusElapsed = performance.now() - tStatus0;
    assert.ok(statusElapsed < 80, `50 次 getSummary() 不得触发同步 DPAPI 阻塞 (<80ms)，实际 ${statusElapsed.toFixed(1)}ms`);
    coord.stop();
  }
  console.log('Test 5 (新机冷恢复 CLI 与 Sidecar 控制器集成) PASSED');

  // -------------------------------------------------------------------------
  // 6. Phase 2: Cold-Apply Receipt, .sync-bak Pruning, --install-plugins & Corrupt Failure Receipt
  // -------------------------------------------------------------------------
  {
    const coldHost = makeFakeHome('host-cold-p2');
    const cfgPath = path.join(coldHost.roots.configDir, 'config.json');
    writeFile(cfgPath, JSON.stringify({ userSettings: { permissionPreset: 'ask', remoteControlHostname: 'KEEP-ME' }, plugins: {} }));

    stageColdChanges({
      dataDir: coldHost.roots.dataDir,
      sourceRevision: 9,
      sourceSnapshotId: 'r0009-test',
      coldConfig: { userSettings: { permissionPreset: 'review' }, pluginEnabled: {} },
      lockedFiles: { 'config/rules/locked.md': '# unlocked now\n' },
      marketplacePlugins: [
        { id: 'chrome-devtools-plugin', installedFrom: 'chrome-devtools-plugin@antigravity-plugins-official', enabled: true },
      ],
    });

    const installedArgs = [];
    const applyRes = applyPendingColdChanges({
      homeDir: coldHost.homeDir,
      dataDir: coldHost.roots.dataDir,
      installMarketplace: true,
      resolveBin: () => 'fake-agy',
      spawnSyncFn: (_bin, args) => {
        installedArgs.push(args);
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.applied, true);
    assert.deepEqual(applyRes.appliedFiles, ['config/rules/locked.md']);
    assert.equal(installedArgs.length, 1);
    assert.deepEqual(installedArgs[0], ['plugin', 'install', 'chrome-devtools-plugin@antigravity-plugins-official']);
    assert.equal(fs.readFileSync(path.join(coldHost.roots.configDir, 'rules', 'locked.md'), 'utf8'), '# unlocked now\n');
    const mergedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(mergedCfg.userSettings.permissionPreset, 'review');
    assert.equal(mergedCfg.userSettings.remoteControlHostname, 'KEEP-ME');

    const summaryAfter = getPendingColdApplySummary(coldHost.roots.dataDir);
    assert.equal(summaryAfter.hasPending, false);
    assert.equal(summaryAfter.lastResult?.ok, true);
    assert.equal(summaryAfter.lastResult?.sourceRevision, 9);
    assert.deepEqual(summaryAfter.lastResult?.installedPlugins, ['chrome-devtools-plugin']);

    // Verify .sync-bak pruning keeps at most 5 backups
    for (let i = 0; i < 7; i++) {
      // Spread timestamp filenames deterministically via distinct pre-existing backups
      writeFile(`${cfgPath}.sync-bak.${1700000000000 + i}`, '{}');
    }
    applyColdConfigDirect({
      homeDir: coldHost.homeDir,
      dataDir: coldHost.roots.dataDir,
      coldConfig: { userSettings: { permissionPreset: 'auto' }, pluginEnabled: {} },
    });
    const baks = fs.readdirSync(coldHost.roots.configDir).filter((n) => n.startsWith('config.json.sync-bak.'));
    assert.ok(baks.length <= 5, `config.json.sync-bak 备份数应裁剪至 <=5 份，实际 ${baks.length}`);

    // Standalone CLI failure receipt on tampered seal
    stageColdChanges({
      dataDir: coldHost.roots.dataDir,
      sourceRevision: 10,
      sourceSnapshotId: 'r0010-tampered',
      coldConfig: { userSettings: { permissionPreset: 'review' }, pluginEnabled: {} },
    });
    const pendingFp = getPendingApplyPath(coldHost.roots.dataDir);
    const badStaged = JSON.parse(fs.readFileSync(pendingFp, 'utf8'));
    badStaged.sealSha256 = '0'.repeat(64);
    fs.writeFileSync(pendingFp, JSON.stringify(badStaged), 'utf8');
    const cliFail = spawnSync(
      process.execPath,
      [path.join(PLUGIN_ROOT, 'lib', 'sync-cold-apply.mjs'), 'apply', '--data-dir', coldHost.roots.dataDir, '--home', coldHost.homeDir],
      { encoding: 'utf8' }
    );
    assert.notEqual(cliFail.status, 0, '封条被篡改时独立 CLI 必须非零退出');
    const failRec = getLastColdApplyRecord(coldHost.roots.dataDir);
    assert.equal(failRec?.ok, false);
    assert.match(failRec?.error || '', /SHA-256/);
  }
  console.log('Test 6 (Phase 2 冷态回执、备份裁剪、插件补装与篡改失败回执) PASSED');

  // -------------------------------------------------------------------------
  // 7. Phase 2: cdp-launcher coldApplyHook Validation, PowerShell Payload & Controller restartApplyCold
  // -------------------------------------------------------------------------
  {
    const coldScript = path.join(PLUGIN_ROOT, 'lib', 'sync-cold-apply.mjs');
    assert.throws(
      () => cdpLauncher.normalizeColdApplyHook({ nodeExe: process.execPath, scriptPath: path.join(PLUGIN_ROOT, 'lib', 'sync-cli.mjs'), dataDir: tmpRoot, homeDir: tmpRoot }),
      /仅允许调用 sync-cold-apply\.mjs/
    );
    assert.throws(
      () => cdpLauncher.normalizeColdApplyHook({ nodeExe: process.execPath, scriptPath: `${coldScript}\nmalicious`, dataDir: tmpRoot, homeDir: tmpRoot }),
      /非法控制字符/
    );

    const hook = cdpLauncher.normalizeColdApplyHook({
      nodeExe: process.execPath,
      scriptPath: coldScript,
      dataDir: path.join(tmpRoot, 'dir with spaces'),
      homeDir: tmpRoot,
      installMarketplace: true,
    });
    const payload = cdpLauncher._buildWindowsRestartLauncherPayload(
      { exePath: 'C:\\Fake\\Antigravity.exe', installDir: 'C:\\Fake' },
      1800,
      hook
    );
    const stopIdx = payload.innerScript.indexOf('if ($stillAlive.Count -gt 0)');
    const coldIdx = payload.innerScript.indexOf('$cfg.coldApply.scriptPath');
    const startIdx = payload.innerScript.indexOf('Start-Process -FilePath $exePath');
    assert.ok(stopIdx > 0 && coldIdx > stopIdx && startIdx > coldIdx, '冷态应用必须严格位于客户端完全退出之后、重新启动之前');
    const execColdIdx = payload.innerScript.indexOf('& ([string]$cfg.coldApply.nodeExe) @coldArgs');
    assert.ok(execColdIdx > coldIdx, '必须使用数组 splatting 安全执行 Node，避免含空格路径拆参');
    const runAsNodeSetIdx = payload.innerScript.indexOf('$env:ELECTRON_RUN_AS_NODE = "1"');
    const runAsNodeClearIdx = payload.innerScript.indexOf('Remove-Item Env:ELECTRON_RUN_AS_NODE');
    assert.ok(
      runAsNodeSetIdx > stopIdx && runAsNodeSetIdx < execColdIdx && runAsNodeClearIdx > execColdIdx && runAsNodeClearIdx < startIdx,
      '必须仅在冷态应用脚本期间启用 ELECTRON_RUN_AS_NODE=1，并在重启 GUI 前清除'
    );
    assert.ok(
      payload.innerScript.includes('if ($remainPids.Count -gt 0 -and $visibleAlive.Count -eq 0)') &&
        payload.innerScript.includes('Stop-Process -Id $pidItem -Force'),
      '可见窗口关闭后仅剩托盘常驻进程时必须安全清理以完成重启，且严禁在仍有可见窗口时强杀'
    );
    if (process.platform === 'win32') {
      const psAstCheck = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          '$errs=$null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:KUPA_TEST_PS, [ref]$null, [ref]$errs); if ($errs -and $errs.Count -gt 0) { $errs | Out-String; exit 1 }',
        ],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, KUPA_TEST_PS: payload.innerScript } }
      );
      assert.equal(psAstCheck.status, 0, `Windows 重启脚本 PowerShell 语法错误: ${psAstCheck.stdout || psAstCheck.stderr}`);
    }

    // Controller restartApplyCold & installMarketplace guard tests
    const ctrlHost = makeFakeHome('host-ctrl-p2');
    const coord = createSyncCoordinator({
      homeDir: ctrlHost.homeDir,
      getDataDirFn: () => ctrlHost.roots.dataDir,
      credOpts: { useOsStore: false },
    });
    const restartCalls = [];
    const mockLauncher = {
      restartInCdpModeAsync: async (opts) => {
        restartCalls.push(opts);
        return { ok: true, dryRun: Boolean(opts.dryRun), hasColdApplyHook: Boolean(opts.coldApplyHook), message: 'mock-restarted' };
      },
    };
    const ctrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cdpLauncher: mockLauncher,
      syncCoordinator: coord,
    });

    // No pending -> restartApplyCold rejects without restarting
    await assert.rejects(() => ctrl.handlePanelAction('sync.action', { op: 'restartApplyCold' }), /没有待冷态应用/);
    assert.equal(restartCalls.length, 0);

    // Tampered pending -> rejects BEFORE restarting
    stageColdChanges({
      dataDir: ctrlHost.roots.dataDir,
      sourceRevision: 3,
      sourceSnapshotId: 'r0003-test',
      coldConfig: { userSettings: { permissionPreset: 'review' }, pluginEnabled: {} },
    });
    const pFp = getPendingApplyPath(ctrlHost.roots.dataDir);
    const bad = JSON.parse(fs.readFileSync(pFp, 'utf8'));
    bad.sealSha256 = 'deadbeef';
    fs.writeFileSync(pFp, JSON.stringify(bad), 'utf8');
    await assert.rejects(() => ctrl.handlePanelAction('sync.action', { op: 'restartApplyCold' }), /没有待冷态应用|SHA-256/);
    assert.equal(restartCalls.length, 0);

    // Valid pending -> restartApplyCold attaches verified coldApplyHook & installMarketplace guard blocks hot bypass
    stageColdChanges({
      dataDir: ctrlHost.roots.dataDir,
      sourceRevision: 4,
      sourceSnapshotId: 'r0004-valid',
      coldConfig: { userSettings: { permissionPreset: 'review' }, pluginEnabled: {} },
      marketplacePlugins: [{ id: 'chrome-devtools-plugin', installedFrom: 'chrome-devtools-plugin@antigravity-plugins-official', enabled: true }],
    });
    await assert.rejects(() => ctrl.handlePanelAction('sync.action', { op: 'installMarketplace' }), /重启并应用/);

    const rRes = await ctrl.handlePanelAction('sync.action', { op: 'restartApplyCold', dryRun: true });
    assert.equal(rRes.syncResult.ok, true);
    assert.equal(rRes.syncResult.restartResult.hasColdApplyHook, true);
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].coldApplyHook.installMarketplace, true);
    assert.equal(path.basename(restartCalls[0].coldApplyHook.scriptPath), 'sync-cold-apply.mjs');
    coord.stop();
  }
  console.log('Test 7 (Phase 2 重启钩子校验、PowerShell 安全载荷与 restartApplyCold 控制器) PASSED');

  // -------------------------------------------------------------------------
  // 8. Phase 2: Graceful Shutdown Flush Push & cdp.restart Auto-Linkage
  // -------------------------------------------------------------------------
  {
    const flushHost = makeFakeHome('host-flush-p2');
    const flushCloudDir = path.join(tmpRoot, 'cloud-flush-p2');
    writeFile(path.join(flushHost.roots.geminiDir, 'GEMINI.md'), '# initial v1\n');

    let transportReadCount = 0;
    let slowDelayMs = 0;
    const { createLocalFolderTransport } = await import('../lib/sync-transport-local.mjs');
    const makeTrackedEngine = () =>
      createSyncEngine({
        homeDir: flushHost.homeDir,
        dataDir: flushHost.roots.dataDir,
        credOpts: { useOsStore: false },
        transportFactory: (st) => {
          const inner = createLocalFolderTransport({ syncDir: st.localDir });
          return {
            ...inner,
            readManifest: async () => {
              transportReadCount += 1;
              if (slowDelayMs > 0) await new Promise((r) => setTimeout(r, slowDelayMs));
              return await inner.readManifest();
            },
          };
        },
      });

    const eng = makeTrackedEngine();
    eng.configure({ enabled: true, backend: 'local', role: 'primary', localDir: flushCloudDir });
    const p1 = await eng.push();
    assert.equal(p1.revision, 1);

    // 8a. No local changes -> 0 network/transport calls
    transportReadCount = 0;
    const fClean = await eng.flushBeforeShutdown({ timeoutMs: 2000, reason: 'SIGINT' });
    assert.equal(fClean.ok, true);
    assert.equal(fClean.skipped, true);
    assert.equal(fClean.reason, 'no_local_changes');
    assert.equal(transportReadCount, 0, '无本地变更时退出收尾不得发任何网络请求');

    // 8b. Uncommitted local edit -> flushes immediately as v2 with exit-flush note
    writeFile(path.join(flushHost.roots.geminiDir, 'GEMINI.md'), '# edited right before exit v2\n');
    const fDirty = await eng.flushBeforeShutdown({ timeoutMs: 3000, reason: 'SIGTERM' });
    assert.equal(fDirty.ok, true);
    assert.equal(fDirty.skipped, false);
    assert.equal(fDirty.revision, 2);
    const snaps = await eng.listSnapshots();
    assert.equal(snaps.snapshots[0].note, 'exit-flush:SIGTERM');

    // 8c. Pending cold apply -> flush skips to prevent overwriting cloud with stale local state
    writeFile(path.join(flushHost.roots.geminiDir, 'GEMINI.md'), '# stale local edit\n');
    stageColdChanges({
      dataDir: flushHost.roots.dataDir,
      sourceRevision: 2,
      sourceSnapshotId: snaps.latestSnapshotId,
      coldConfig: { userSettings: { permissionPreset: 'review' }, pluginEnabled: {} },
    });
    const fBlocked = await eng.flushBeforeShutdown({ timeoutMs: 2000, reason: 'restart' });
    assert.equal(fBlocked.skipped, true);
    assert.equal(fBlocked.reason, 'pending_cold_apply');
    fs.unlinkSync(getPendingApplyPath(flushHost.roots.dataDir));

    // 8d. Slow transport timeout cap -> never hangs shutdown
    slowDelayMs = 1200;
    const t0 = performance.now();
    const fTimeout = await eng.flushBeforeShutdown({ timeoutMs: 220, reason: 'orphan' });
    const elapsed = performance.now() - t0;
    assert.equal(fTimeout.timedOut, true);
    assert.ok(elapsed < 800, `超时兜底应快速返回，实际 ${elapsed.toFixed(0)}ms`);
    slowDelayMs = 0;
    // Wait for background slow promise to settle before next check
    await new Promise((r) => setTimeout(r, 1300));
    eng.stop();

    // 8e. cdp.restart controller auto-flushes dirty primary before calling restartInCdpModeAsync
    const restartHost = makeFakeHome('host-restart-flush');
    const restartCloud = path.join(tmpRoot, 'cloud-restart-flush');
    writeFile(path.join(restartHost.roots.geminiDir, 'GEMINI.md'), '# restart v1\n');
    const rCoord = createSyncCoordinator({
      homeDir: restartHost.homeDir,
      getDataDirFn: () => restartHost.roots.dataDir,
      credOpts: { useOsStore: false },
    });
    await rCoord.handleAction({ op: 'configure', enabled: true, backend: 'local', role: 'primary', localDir: restartCloud });
    await rCoord.handleAction({ op: 'push' });
    writeFile(path.join(restartHost.roots.geminiDir, 'GEMINI.md'), '# restart dirty v2\n');
    const rCalls = [];
    const rCtrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      syncCoordinator: rCoord,
      cdpLauncher: {
        restartInCdpModeAsync: async (opts) => {
          rCalls.push(opts);
          return { ok: true, hasColdApplyHook: Boolean(opts.coldApplyHook) };
        },
      },
    });
    const cdpRestartRes = await rCtrl.handlePanelAction('cdp.restart', { configureShortcuts: false });
    assert.equal(cdpRestartRes.syncFlushResult?.revision, 2, '正常重启客户端前应自动收尾推送脏改动');
    assert.equal(rCalls[0].coldApplyHook, null);

    // When pendingCold exists, normal cdp.restart auto-attaches coldApplyHook and skips flush
    stageColdChanges({
      dataDir: restartHost.roots.dataDir,
      sourceRevision: 2,
      sourceSnapshotId: 'r0002',
      coldConfig: { userSettings: { permissionPreset: 'review' }, pluginEnabled: {} },
    });
    const cdpRestartCold = await rCtrl.handlePanelAction('cdp.restart', { configureShortcuts: false });
    assert.equal(cdpRestartCold.hasColdApplyHook, true, '存在待冷态暂存时，正常重启应自动挂载冷态应用钩子');
    assert.equal(cdpRestartCold.syncFlushResult, undefined);
    rCoord.stop();
  }
  console.log('Test 8 (Phase 2 退出收尾推送、零网络快跳、超时兜底与 cdp.restart 联动) PASSED');

  // -------------------------------------------------------------------------
  // 9. Regression: Plugin Portability Gate, Plugin MCP ${HOME}, Husk Auto-Heal, Phantom Stub Guard & Real Electron Node Cold-Apply
  // -------------------------------------------------------------------------
  {
    const pHost = makeFakeHome('host-port-primary');
    const sHost = makeFakeHome('host-port-secondary');
    const portCloud = path.join(tmpRoot, 'cloud-portability');

    // Primary config has uninstalled plugin 'agy-fast' disabled & 'cloudflare' disabled
    writeFile(
      path.join(pHost.roots.configDir, 'config.json'),
      JSON.stringify({
        userSettings: { permissionPreset: 'review' },
        plugins: {
          'agy-fast': { enabled: false },
          'broken-exe': { enabled: true },
          'ext-path': { enabled: true },
          'portable-mcp': { enabled: true },
        },
      }, null, 2)
    );
    // 1) Self-contained native binary plugin (like agyrs / phantom-win) -> synced via Binary Plugin Blob
    writeFile(path.join(pHost.roots.configDir, 'plugins', 'broken-exe', 'plugin.json'), '{"name":"broken-exe"}\n');
    writeFile(path.join(pHost.roots.configDir, 'plugins', 'broken-exe', 'bin', 'tool.exe'), 'MZ-exe');
    writeFile(path.join(pHost.roots.configDir, 'plugins', 'broken-exe', 'bin', 'tool.pdb'), 'DEBUG-SYMBOLS-SKIP');
    writeFile(
      path.join(pHost.roots.configDir, 'plugins', 'broken-exe', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          broken: {
            command: path.join(pHost.roots.configDir, 'plugins', 'broken-exe', 'bin', 'tool.exe'),
            env: { BIN_API_KEY: 'sk-bin-secret-9876543210' },
          },
        },
      })
    );
    // 2) Non-portable external machine-local path plugin (points outside plugin dir)
    writeFile(path.join(pHost.roots.configDir, 'plugins', 'ext-path', 'plugin.json'), '{"name":"ext-path"}\n');
    writeFile(
      path.join(pHost.roots.configDir, 'plugins', 'ext-path', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          ext: {
            command: 'node',
            args: [path.join(tmpRoot, 'outside-workspace', 'server.mjs')],
          },
        },
      })
    );
    // 3) Truly portable pure-JS MCP plugin with ${HOME} path & secret
    writeFile(path.join(pHost.roots.configDir, 'plugins', 'portable-mcp', 'plugin.json'), '{"name":"portable-mcp"}\n');
    writeFile(path.join(pHost.roots.configDir, 'plugins', 'portable-mcp', 'server.mjs'), 'console.log("portable");\n');
    writeFile(
      path.join(pHost.roots.configDir, 'plugins', 'portable-mcp', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          pm: {
            command: 'node',
            args: [path.join(pHost.roots.configDir, 'plugins', 'portable-mcp', 'server.mjs')],
            env: { PLUGIN_API_KEY: 'sk-plugin-portable-secret-123456' },
          },
        },
      })
    );

    const b = collectLocalSyncBundle({ homeDir: pHost.homeDir, dataDir: pHost.roots.dataDir, passphrase: 'port-pass-123' });
    assert.equal(b.files['plugins/broken-exe/mcp_config.json'], undefined, '原生二进制插件不得以残缺空壳进入文本快照');
    assert.equal(b.files['plugins/ext-path/mcp_config.json'], undefined, '引用外部绝对路径的插件不得同步残缺空壳');
    assert.ok(b.files['plugins/portable-mcp/mcp_config.json'], '可移植纯脚本插件必须正常同步');
    assert.ok(b.files['plugins/portable-mcp/mcp_config.json'].content.includes('${HOME}'), '插件 mcp_config.json 必须归一化 ${HOME}');
    assert.equal(b.files['plugins/portable-mcp/mcp_config.json'].content.includes('sk-plugin-portable-secret'), false);
    assert.deepEqual(b.binaryPluginCandidates.map((x) => x.id), ['broken-exe'], '自包含二进制插件应进入独立 Blob 同步通道');
    assert.deepEqual(b.skippedPlugins.map((x) => x.id), ['ext-path'], '仅外部绝对路径插件保持跳过');

    // Simulate Secondary already having stale broken husks from an older v36 pull + a genuinely installed native plugin
    const staleExtMcp = JSON.stringify({ mcpServers: { ext: { command: 'node', args: ['E:\\Old\\server.mjs'] } } });
    const staleExtPlug = '{"name":"ext-path"}\n';
    writeFile(path.join(sHost.roots.configDir, 'plugins', 'ext-path', 'plugin.json'), staleExtPlug);
    writeFile(path.join(sHost.roots.configDir, 'plugins', 'ext-path', 'mcp_config.json'), staleExtMcp);
    const staleMcpText = JSON.stringify({ mcpServers: { broken: { command: 'C:\\Old\\tool.exe' } } });
    const stalePlugText = '{"name":"broken-exe"}\n';
    writeFile(path.join(sHost.roots.configDir, 'plugins', 'broken-exe', 'plugin.json'), stalePlugText);
    writeFile(path.join(sHost.roots.configDir, 'plugins', 'broken-exe', 'mcp_config.json'), staleMcpText);
    // Also a natively installed plugin on secondary WITH its own real .exe -> must NOT be deleted even if listed in lastFileIndex!
    writeFile(path.join(sHost.roots.configDir, 'plugins', 'native-local', 'plugin.json'), '{"name":"native-local"}\n');
    writeFile(path.join(sHost.roots.configDir, 'plugins', 'native-local', 'bin', 'real.exe'), 'MZ-real');
    writeFile(
      path.join(sHost.roots.configDir, 'config.json'),
      JSON.stringify({ userSettings: { permissionPreset: 'ask' }, plugins: {} }, null, 2)
    );

    const pEng = createSyncEngine({ homeDir: pHost.homeDir, dataDir: pHost.roots.dataDir, credOpts: { useOsStore: false } });
    pEng.configure({ enabled: true, backend: 'local', role: 'primary', localDir: portCloud, passphrase: 'port-pass-123', autoWatch: false });
    const pushPortRes = await pEng.push();
    assert.deepEqual(pushPortRes.uploadedBinaryPlugins, ['broken-exe']);

    const { sha256Hex } = await import('../lib/sync-crypto.mjs');
    const sEng = createSyncEngine({ homeDir: sHost.homeDir, dataDir: sHost.roots.dataDir, credOpts: { useOsStore: false } });
    sEng.configure({ enabled: true, backend: 'local', role: 'secondary', localDir: portCloud, passphrase: 'port-pass-123', autoWatch: false });
    // Seed secondary sync-state.json as if it had previously pulled the old v36 broken husks
    const sStatePath = path.join(sHost.roots.dataDir, 'sync-state.json');
    const sStateObj = JSON.parse(fs.readFileSync(sStatePath, 'utf8'));
    sStateObj.pullFirstCompleted = true;
    sStateObj.lastRevision = 0;
    sStateObj.lastFileIndex = {
      'plugins/ext-path/plugin.json': { sha256: sha256Hex(staleExtPlug), size: staleExtPlug.length },
      'plugins/ext-path/mcp_config.json': { sha256: sha256Hex(staleExtMcp), size: staleExtMcp.length },
      'plugins/broken-exe/plugin.json': { sha256: sha256Hex(stalePlugText), size: stalePlugText.length },
      'plugins/broken-exe/mcp_config.json': { sha256: sha256Hex(staleMcpText), size: staleMcpText.length },
      'plugins/native-local/plugin.json': { sha256: sha256Hex('{"name":"native-local"}\n'), size: 24 },
    };
    fs.writeFileSync(sStatePath, JSON.stringify(sStateObj, null, 2));
    sEng.stop();

    const sEng2 = createSyncEngine({ homeDir: sHost.homeDir, dataDir: sHost.roots.dataDir, credOpts: { useOsStore: false } });
    const pullRes = await sEng2.pull({ force: true });
    assert.equal(pullRes.ok, true);
    assert.equal(fs.existsSync(path.join(sHost.roots.configDir, 'plugins', 'ext-path')), false, '拉取新版后应自动清理副机遗留的外部路径残缺空壳');
    assert.equal(fs.existsSync(path.join(sHost.roots.configDir, 'plugins', 'native-local', 'plugin.json')), true, '副机本机真实安装的原生二进制插件绝不得误删');
    assert.deepEqual(pullRes.appliedBinaryPlugins, ['broken-exe'], '二进制插件应通过 Blob 完整恢复到副机');
    assert.equal(fs.readFileSync(path.join(sHost.roots.configDir, 'plugins', 'broken-exe', 'bin', 'tool.exe'), 'utf8'), 'MZ-exe');
    assert.equal(fs.existsSync(path.join(sHost.roots.configDir, 'plugins', 'broken-exe', 'bin', 'tool.pdb')), false, '.pdb 调试符号应被自动剔除');
    const secBinMcp = JSON.parse(fs.readFileSync(path.join(sHost.roots.configDir, 'plugins', 'broken-exe', 'mcp_config.json'), 'utf8'));
    assert.equal(secBinMcp.mcpServers.broken.command, path.join(sHost.roots.configDir, 'plugins', 'broken-exe', 'bin', 'tool.exe'));
    assert.equal(secBinMcp.mcpServers.broken.env.BIN_API_KEY, 'sk-bin-secret-9876543210', '二进制插件内密钥应经 E2EE 正确回填');

    // Portable plugin MCP expanded to secondary home & secret hydrated
    const secPortMcp = JSON.parse(fs.readFileSync(path.join(sHost.roots.configDir, 'plugins', 'portable-mcp', 'mcp_config.json'), 'utf8'));
    assert.equal(secPortMcp.mcpServers.pm.args[0], path.join(sHost.roots.configDir, 'plugins', 'portable-mcp', 'server.mjs'));
    assert.equal(secPortMcp.mcpServers.pm.env.PLUGIN_API_KEY, 'sk-plugin-portable-secret-123456');

    // Cold apply must NOT create phantom stubs for uninstalled/skipped plugins (agy-fast, ext-path), but DOES sync portable-mcp & broken-exe
    const coldApplied = sEng2.applyPendingCold();
    assert.equal(coldApplied.ok, true);
    const sCfg = JSON.parse(fs.readFileSync(path.join(sHost.roots.configDir, 'config.json'), 'utf8'));
    assert.equal(sCfg.plugins['agy-fast'], undefined, '未安装的插件不得写入假开关到 config.json');
    assert.equal(sCfg.plugins['ext-path'], undefined, '已跳过的外部路径插件不得写入假开关');
    assert.equal(sCfg.plugins['broken-exe']?.enabled, true, '经 Blob 落盘的二进制插件应同步启用状态');
    assert.equal(sCfg.plugins['portable-mcp']?.enabled, true, '已落盘的可移植插件应同步其启用状态');

    // Dismiss pending works cleanly
    stageColdChanges({
      dataDir: sHost.roots.dataDir,
      sourceRevision: 1,
      sourceSnapshotId: 'r0001',
      marketplacePlugins: [{ id: 'gdocs', installedFrom: 'gdocs@antigravity-plugins-official', enabled: true }],
    });
    assert.equal(sEng2.getStatus().pendingCold.hasPending, true);
    sEng2.dismissPendingCold();
    assert.equal(sEng2.getStatus().pendingCold.hasPending, false);

    // Real Electron ELECTRON_RUN_AS_NODE=1 execution proof if Antigravity.exe is installed locally
    const agyExe = cdpLauncher.resolveAntigravityExecutable();
    if (process.platform === 'win32' && agyExe.exists) {
      stageColdChanges({
        dataDir: sHost.roots.dataDir,
        sourceRevision: 2,
        sourceSnapshotId: 'r0002-electron-test',
        coldConfig: { userSettings: { permissionPreset: 'auto' }, pluginEnabled: {} },
      });
      const realElectronRun = spawnSync(
        agyExe.exePath,
        [path.join(PLUGIN_ROOT, 'lib', 'sync-cold-apply.mjs'), 'apply', '--data-dir', sHost.roots.dataDir, '--home', sHost.homeDir],
        {
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        }
      );
      assert.equal(realElectronRun.status, 0, `Antigravity.exe 在 ELECTRON_RUN_AS_NODE=1 下执行冷态脚本失败: ${realElectronRun.stderr}`);
      assert.equal(getPendingColdApplySummary(sHost.roots.dataDir).hasPending, false);
      const afterElectronCfg = JSON.parse(fs.readFileSync(path.join(sHost.roots.configDir, 'config.json'), 'utf8'));
      assert.equal(afterElectronCfg.userSettings.permissionPreset, 'auto');
    }

    pEng.stop();
    sEng2.stop();
  }
  console.log('Test 9 (插件可移植门禁、MCP路径归一化、副机残缺空壳自愈、假开关防护与真实Electron冷态执行) PASSED');

  // -------------------------------------------------------------------------
  // 10. Binary Plugin Blob Sync: Dedup, Pruning, Platform Isolation, Locked Cold-Apply, Tamper Check, GDrive Resumable Upload (>4 MiB) & Zip-Slip Guard
  // -------------------------------------------------------------------------
  {
    // 10a. Zip-Slip security rejection (both builder and extractor)
    assert.throws(() => buildZipBuffer([{ name: '../escape.exe', data: Buffer.from('bad') }]), /非法 ZIP/);
    const benignZip = buildZipBuffer([{ name: 'aa/escape.exe', data: Buffer.from('evil-payload') }]);
    const slipZip = Buffer.from(benignZip);
    let idx = 0;
    while ((idx = slipZip.indexOf(Buffer.from('aa/escape.exe', 'utf8'), idx)) !== -1) {
      slipZip.write('../escape.exe', idx, 'utf8');
      idx += 13;
    }
    assert.throws(() => extractZipBuffer(slipZip), /Zip-Slip|非法路径/);

    // 10b. Content-addressed dedup (0 bytes re-uploaded/re-downloaded), upgrade & obsolete blob pruning
    const bPrimary = makeFakeHome('host-blob-primary');
    const bSecondary = makeFakeHome('host-blob-secondary');
    const blobCloud = path.join(tmpRoot, 'cloud-blobs');
    const blobsDir = path.join(blobCloud, 'kupa-cn-sync', 'blobs');

    writeFile(path.join(bPrimary.roots.geminiDir, 'GEMINI.md'), '# v1\n');
    writeFile(path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'plugin.json'), '{"name":"bin-tool"}\n');
    writeFile(path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'MZ-APP-V1');
    writeFile(
      path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          bt: { command: path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe') },
        },
      })
    );

    const bpEng = createSyncEngine({ homeDir: bPrimary.homeDir, dataDir: bPrimary.roots.dataDir, credOpts: { useOsStore: false } });
    bpEng.configure({ enabled: true, backend: 'local', role: 'primary', localDir: blobCloud, autoWatch: false });
    const p1 = await bpEng.push();
    assert.equal(p1.binaryPluginCount, 1);
    assert.deepEqual(p1.uploadedBinaryPlugins, ['bin-tool']);
    assert.equal(fs.readdirSync(blobsDir).length, 1);
    const v1BlobFile = fs.readdirSync(blobsDir)[0];

    const bsEng = createSyncEngine({ homeDir: bSecondary.homeDir, dataDir: bSecondary.roots.dataDir, credOpts: { useOsStore: false } });
    bsEng.configure({ enabled: true, backend: 'local', role: 'secondary', localDir: blobCloud, autoWatch: false });
    const s1 = await bsEng.pull({ force: true });
    assert.deepEqual(s1.appliedBinaryPlugins, ['bin-tool']);
    assert.equal(fs.readFileSync(path.join(bSecondary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'utf8'), 'MZ-APP-V1');

    // Modify only GEMINI.md -> v2 push MUST NOT re-upload unchanged binary blob, v2 pull MUST NOT re-download it
    writeFile(path.join(bPrimary.roots.geminiDir, 'GEMINI.md'), '# v2 text change\n');
    const p2 = await bpEng.push();
    assert.equal(p2.binaryPluginCount, 1);
    assert.deepEqual(p2.uploadedBinaryPlugins, [], '二进制插件未变化时推送必须实现 0 字节去重');
    const s2 = await bsEng.pull();
    assert.deepEqual(s2.appliedBinaryPlugins, [], '副机二进制插件内容哈希一致时拉取必须实现 0 字节跳过');

    // Upgrade binary on primary -> v3 retains recent 3 generations for rollback, v5 (4th distinct blob) prunes oldest v1
    writeFile(path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'MZ-APP-V2-UPGRADED');
    const p3 = await bpEng.push();
    assert.deepEqual(p3.uploadedBinaryPlugins, ['bin-tool']);
    assert.equal(fs.readdirSync(blobsDir).length, 2, '近 3 代历史二进制 Blob 应保留以支持快照回滚');
    const s3 = await bsEng.pull();
    assert.deepEqual(s3.appliedBinaryPlugins, ['bin-tool']);
    assert.equal(fs.readFileSync(path.join(bSecondary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'utf8'), 'MZ-APP-V2-UPGRADED');

    // Rollback secondary to v1 restores MZ-APP-V1 from retained historical blob
    const rb1 = await bsEng.rollbackToSnapshot(p1.snapshotId);
    assert.equal(rb1.ok, true);
    assert.equal(fs.readFileSync(path.join(bSecondary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'utf8'), 'MZ-APP-V1', '快照回滚必须能真正恢复旧版二进制插件');

    // Push 2 more binary upgrades (total 4 distinct blobs) -> oldest v1 blob pruned, cap stays at 3
    writeFile(path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'MZ-APP-V3');
    await bpEng.push();
    writeFile(path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'MZ-APP-V4');
    await bpEng.push();
    const afterPruneBlobs = fs.readdirSync(blobsDir);
    assert.equal(afterPruneBlobs.length, 3, '超过 3 代的历史二进制 Blob 必须自动裁剪');
    assert.equal(afterPruneBlobs.includes(v1BlobFile), false, '最老的第 1 代 Blob 应被裁剪');

    // 10c. Platform isolation: snapshot containing a foreign OS/arch blob must NEVER install on current platform
    const foreignPlat = CURRENT_PLATFORM_TAG === 'darwin-arm64' ? 'win32-x64' : 'darwin-arm64';
    const foreignCloud = path.join(tmpRoot, 'cloud-foreign-plat');
    const foreignDir = path.join(foreignCloud, 'kupa-cn-sync');
    fs.mkdirSync(path.join(foreignDir, 'snapshots'), { recursive: true });
    fs.mkdirSync(path.join(foreignDir, 'blobs'), { recursive: true });
    const foreignZip = buildZipBuffer([{ name: 'plugin.json', data: Buffer.from('{"name":"foreign-bin"}\n') }]);
    const foreignBlobId = `foreign-bin-${foreignPlat}-0123456789abcdef`;
    fs.writeFileSync(path.join(foreignDir, 'blobs', `${foreignBlobId}.zip`), foreignZip);
    const fakeBundle = {
      files: {},
      fileIndex: {},
      coldConfig: { userSettings: {}, pluginEnabled: {} },
      marketplacePlugins: [],
      contentHash: 'foreign-plat-hash',
      hasSecrets: false,
      secretCount: 0,
      secretsVault: null,
    };
    const foreignGz = encodeSnapshotArchive(fakeBundle, {
      snapshotId: 'r0001-foreign',
      revision: 1,
      binaryPlugins: [
        {
          id: 'foreign-bin',
          platform: foreignPlat,
          blobId: foreignBlobId,
          contentSha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          zipSha256: 'deadbeef',
          zipBytes: foreignZip.length,
          fileCount: 1,
        },
      ],
    });
    fs.writeFileSync(path.join(foreignDir, 'snapshots', 'r0001-foreign.json.gz'), foreignGz);
    fs.writeFileSync(
      path.join(foreignDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        revision: 1,
        latestSnapshotId: 'r0001-foreign',
        contentHash: 'foreign-plat-hash',
        snapshots: [{ snapshotId: 'r0001-foreign', revision: 1 }],
      })
    );
    const fSec = makeFakeHome('host-foreign-sec');
    const fEng = createSyncEngine({ homeDir: fSec.homeDir, dataDir: fSec.roots.dataDir, credOpts: { useOsStore: false } });
    fEng.configure({ enabled: true, backend: 'local', role: 'secondary', localDir: foreignCloud, autoWatch: false });
    const fPull = await fEng.pull({ force: true });
    assert.equal(fPull.ok, true);
    assert.equal(fs.existsSync(path.join(fSec.roots.configDir, 'plugins', 'foreign-bin')), false, '跨平台不匹配的二进制插件绝不得下发安装');
    fEng.stop();

    // 10d. Locked binary blob cold-apply staging + SHA-256 tamper rejection + clean apply
    writeFile(path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'MZ-APP-V3-COLD');
    const packedCold = packPluginBlob(
      path.join(bPrimary.roots.configDir, 'plugins', 'bin-tool'),
      'bin-tool',
      { homeDir: bPrimary.homeDir }
    );
    const stagedZipPath = stagePluginBlobZip(bSecondary.roots.dataDir, packedCold.blobId, packedCold.zipBuf);
    stageColdChanges({
      dataDir: bSecondary.roots.dataDir,
      sourceRevision: 9,
      sourceSnapshotId: 'r0009-blob-cold',
      pendingPluginBlobs: [
        {
          id: packedCold.id,
          blobId: packedCold.blobId,
          zipSha256: packedCold.zipSha256,
          platform: packedCold.platform,
        },
      ],
    });
    assert.equal(getPendingColdApplySummary(bSecondary.roots.dataDir).pendingPluginBlobsCount, 1);
    // Tamper 1 byte -> dryRun must reject
    const tamperedBytes = Buffer.from(packedCold.zipBuf);
    tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
    fs.writeFileSync(stagedZipPath, tamperedBytes);
    assert.throws(
      () => applyPendingColdChanges({ dataDir: bSecondary.roots.dataDir, homeDir: bSecondary.homeDir, dryRun: true }),
      /SHA-256|损坏|篡改/
    );
    // Restore valid zip & execute live cold apply
    fs.writeFileSync(stagedZipPath, packedCold.zipBuf);
    const coldBlobRes = applyPendingColdChanges({ dataDir: bSecondary.roots.dataDir, homeDir: bSecondary.homeDir });
    assert.equal(coldBlobRes.ok, true);
    assert.deepEqual(coldBlobRes.appliedBinaryPlugins, ['bin-tool']);
    assert.equal(fs.existsSync(getStagedPluginBlobPath(bSecondary.roots.dataDir, packedCold.blobId)), false, '冷态应用后应清理暂存 ZIP');
    assert.equal(fs.readFileSync(path.join(bSecondary.roots.configDir, 'plugins', 'bin-tool', 'bin', 'app.exe'), 'utf8'), 'MZ-APP-V3-COLD');
    assert.deepEqual(getLastColdApplyRecord(bSecondary.roots.dataDir)?.appliedBinaryPlugins, ['bin-tool']);

    bpEng.stop();
    bsEng.stop();

    // 10e. Google Drive Resumable Upload (> 4 MiB, multi-chunk 308 -> 200) & blob CRUD
    const mockDriveFiles = new Map(); // id -> { id, name, data: Buffer }
    const resumableSessions = new Map(); // uri -> { name, total, chunks: Buffer[], received: number }
    const putHeadersLog = [];
    let resumableInitCount = 0;
    let nextFileSeq = 1;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (u.includes('oauth2.googleapis.com/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'mock-access', expires_in: 3600 }) };
      }
      if (u.startsWith('https://mock.upload/session/')) {
        const sess = resumableSessions.get(u);
        const cr = init.headers?.['Content-Range'] || '';
        putHeadersLog.push(cr);
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
        assert.ok(m, `Resumable PUT 缺少合法 Content-Range: ${cr}`);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const total = Number(m[3]);
        assert.equal(start, sess.received);
        const chunkBuf = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
        assert.equal(chunkBuf.length, end - start + 1);
        sess.chunks.push(chunkBuf);
        sess.received = end + 1;
        if (sess.received < total) {
          return {
            ok: false,
            status: 308,
            headers: new Headers({ Range: `bytes=0-${sess.received - 1}` }),
            json: async () => ({}),
          };
        }
        const fullBuf = Buffer.concat(sess.chunks);
        const fileId = `gd-file-${nextFileSeq++}`;
        mockDriveFiles.set(fileId, { id: fileId, name: sess.name, data: fullBuf });
        return { ok: true, status: 200, json: async () => ({ id: fileId }) };
      }
      if (u.includes('/upload/drive/v3/files') && u.includes('uploadType=resumable')) {
        resumableInitCount += 1;
        const meta = JSON.parse(String(init.body || '{}'));
        const sessUri = `https://mock.upload/session/${resumableInitCount}`;
        resumableSessions.set(sessUri, {
          name: meta.name,
          total: Number(init.headers?.['X-Upload-Content-Length'] || 0),
          chunks: [],
          received: 0,
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ Location: sessUri }),
          json: async () => ({}),
        };
      }
      if (u.includes('/drive/v3/files') && method === 'GET' && u.includes('alt=media')) {
        const m = /\/files\/([^?]+)/.exec(u);
        const rec = mockDriveFiles.get(decodeURIComponent(m[1]));
        assert.ok(rec);
        return { ok: true, status: 200, arrayBuffer: async () => rec.data.buffer.slice(rec.data.byteOffset, rec.data.byteOffset + rec.data.byteLength) };
      }
      if (u.includes('/drive/v3/files') && method === 'GET') {
        const parsedUrl = new URL(u);
        const q = parsedUrl.searchParams.get('q') || '';
        const nameMatch = /name = '([^']+)'/.exec(q);
        const items = [...mockDriveFiles.values()]
          .filter((f) => (!nameMatch ? true : f.name === nameMatch[1]))
          .map((f) => ({ id: f.id, name: f.name, size: String(f.data.length) }));
        return { ok: true, status: 200, json: async () => ({ files: items }) };
      }
      if (u.includes('/drive/v3/files/') && method === 'DELETE') {
        const m = /\/files\/([^?]+)/.exec(u);
        mockDriveFiles.delete(decodeURIComponent(m[1]));
        return { ok: true, status: 204, json: async () => ({}) };
      }
      throw new Error(`未预期的 mockFetch 请求: ${method} ${u}`);
    };

    const gd = createGdriveAppDataTransport({
      clientId: 'test-client-id',
      refreshToken: 'test-refresh-token',
      fetchFn: mockFetch,
    });
    const bigBlobId = 'phantom-win-win32-x64-abcdef0123456789';
    const bigBuf = Buffer.alloc(9 * 1024 * 1024, 0x5a); // 9 MiB -> 2 chunks (8 MiB + 1 MiB)
    bigBuf.write('KUPA-HEAD', 0, 'ascii');
    bigBuf.write('KUPA-TAIL', bigBuf.length - 9, 'ascii');
    await gd.writeBlob(bigBlobId, bigBuf);
    assert.equal(resumableInitCount, 1, '超过 4 MiB 的插件包必须自动切换 Google Drive Resumable 分片上传');
    assert.deepEqual(putHeadersLog, ['bytes 0-8388607/9437184', 'bytes 8388608-9437183/9437184']);
    assert.equal(await gd.hasBlob(bigBlobId), true);
    const downloaded = await gd.readBlob(bigBlobId);
    assert.equal(downloaded.equals(bigBuf), true, '分片上传后回读字节流必须完全一致');
    assert.equal(await gd.pruneBlobs([]), 1);
    assert.equal(await gd.hasBlob(bigBlobId), false);

    // 10f. Windows Defender EPERM retry on stageDir->targetDir + persistent EPERM rollback to locked:true
    const epermHost = makeFakeHome('host-eperm-retry');
    const epermZip = buildZipBuffer([
      { name: 'plugin.json', data: Buffer.from('{"name":"win-bin"}\n') },
      { name: 'bin/agyrs.exe', data: Buffer.from('MZ-NEW-EXE') },
    ]);
    let stageAttempts = 0;
    const transientRes = applyPluginBlobArchive({
      pluginId: 'win-bin',
      zipBuf: epermZip,
      configDir: epermHost.roots.configDir,
      homeDir: epermHost.homeDir,
      sleepFn: () => {},
      renameFn: (src, dst) => {
        if (src.includes('.kupa-blob-stage-')) {
          stageAttempts += 1;
          if (stageAttempts <= 2) {
            throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
          }
        }
        fs.renameSync(src, dst);
      },
    });
    assert.equal(transientRes.ok, true);
    assert.equal(transientRes.applied, true);
    assert.equal(stageAttempts, 3, '短时 Defender EPERM 锁应通过退避重试自动恢复成功');
    assert.equal(fs.readFileSync(path.join(epermHost.roots.configDir, 'plugins', 'win-bin', 'bin', 'agyrs.exe'), 'utf8'), 'MZ-NEW-EXE');

    // Persistent EPERM on stageDir->targetDir with existing dir must roll back backup & return locked:true (never throw)
    const epermZipV2 = buildZipBuffer([
      { name: 'plugin.json', data: Buffer.from('{"name":"win-bin"}\n') },
      { name: 'bin/agyrs.exe', data: Buffer.from('MZ-V2-EXE') },
    ]);
    const persistLockedRes = applyPluginBlobArchive({
      pluginId: 'win-bin',
      zipBuf: epermZipV2,
      configDir: epermHost.roots.configDir,
      homeDir: epermHost.homeDir,
      sleepFn: () => {},
      renameFn: (src, dst) => {
        if (src.includes('.kupa-blob-stage-')) {
          throw Object.assign(new Error('EPERM: persistent AV lock'), { code: 'EPERM' });
        }
        fs.renameSync(src, dst);
      },
    });
    assert.equal(persistLockedRes.ok, false);
    assert.equal(persistLockedRes.locked, true, '持续 EPERM 锁应平滑降级为 locked:true 交由冷态重启替换，不得报同步异常');
    assert.equal(
      fs.readFileSync(path.join(epermHost.roots.configDir, 'plugins', 'win-bin', 'bin', 'agyrs.exe'), 'utf8'),
      'MZ-NEW-EXE',
      '降级失败后必须完整回滚原插件目录'
    );

    // 10g. Async sync.action job + fast jobStatus polling (avoids MCP host 60s -32001 timeout)
    const asyncHost = makeFakeHome('host-async-job');
    const asyncCloud = path.join(tmpRoot, 'cloud-async-job');
    writeFile(path.join(asyncHost.roots.geminiDir, 'GEMINI.md'), '# async-test\n');
    const asyncCoord = createSyncCoordinator({
      homeDir: asyncHost.homeDir,
      getDataDirFn: () => asyncHost.roots.dataDir,
      credOpts: { useOsStore: false },
    });
    await asyncCoord.handleAction({
      op: 'configure',
      config: { enabled: true, backend: 'local', role: 'primary', localDir: asyncCloud, autoWatch: false },
    });
    const started = await asyncCoord.handleAction({ op: 'push', async: true });
    assert.equal(started.ok, true);
    assert.equal(started.async, true);
    assert.ok(started.job?.id);
    let polled = started;
    for (let i = 0; i < 40 && polled.job?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      polled = await asyncCoord.handleAction({ op: 'jobStatus', jobId: started.job.id });
    }
    assert.equal(polled.job?.status, 'done', '异步云同步后台任务应正常收敛为 done');
    assert.equal(polled.job?.result?.ok, true);
    assert.equal(polled.job?.result?.revision, 1);
    asyncCoord.stop();
  }
  console.log('Test 10 (二进制插件内容寻址 Blob 同步、0字节去重、孤儿清理、跨平台隔离、锁文件冷态暂存、EPERM重试降级、异步轮询与 GDrive 9MiB 分片上传) PASSED');

  // -------------------------------------------------------------------------
  // 11. P0/P1 Checkup Regressions: Exit-Flush Hash Purity, E2EE Re-Pull Hydration, Cold-Apply Blob Secrets, Retryable Pull, Runtime Hint & GDrive Pagination/Retry
  // -------------------------------------------------------------------------
  {
    // 11a. flushBeforeShutdown(skipNewBinaryUploads: true) must NOT poison contentHash or delete old cloud blob
    const flPrimary = makeFakeHome('host-flush-bin-primary');
    const flCloud = path.join(tmpRoot, 'cloud-flush-bin');
    const flBlobsDir = path.join(flCloud, 'kupa-cn-sync', 'blobs');
    writeFile(path.join(flPrimary.roots.geminiDir, 'GEMINI.md'), '# flush v1\n');
    writeFile(path.join(flPrimary.roots.configDir, 'plugins', 'native-x', 'plugin.json'), '{"name":"native-x"}\n');
    writeFile(path.join(flPrimary.roots.configDir, 'plugins', 'native-x', 'bin', 'x.exe'), 'MZ-V1');
    writeFile(
      path.join(flPrimary.roots.configDir, 'plugins', 'native-x', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { nx: { command: path.join(flPrimary.roots.configDir, 'plugins', 'native-x', 'bin', 'x.exe') } } })
    );
    const flEng = createSyncEngine({ homeDir: flPrimary.homeDir, dataDir: flPrimary.roots.dataDir, credOpts: { useOsStore: false } });
    flEng.configure({ enabled: true, backend: 'local', role: 'primary', localDir: flCloud, autoWatch: false });
    const fp1 = await flEng.push();
    assert.deepEqual(fp1.uploadedBinaryPlugins, ['native-x']);
    const v1BlobName = fs.readdirSync(flBlobsDir)[0];

    // Modify both text & binary, then run flushBeforeShutdown (skips new binary upload)
    writeFile(path.join(flPrimary.roots.geminiDir, 'GEMINI.md'), '# flush v2 text\n');
    writeFile(path.join(flPrimary.roots.configDir, 'plugins', 'native-x', 'bin', 'x.exe'), 'MZ-V2-NEW');
    await flEng.flushBeforeShutdown({ timeoutMs: 5000, reason: 'test' });
    assert.ok(fs.existsSync(path.join(flBlobsDir, v1BlobName)), '退出收尾跳传新大包时绝不得误删云端旧版 Blob');

    // Subsequent normal push MUST detect the unuploaded binary and upload MZ-V2-NEW (not skip as up_to_date!)
    const fp2 = await flEng.push();
    assert.equal(fp2.skipped, false, '退出跳传二进制后，下次正常推送绝不得误判为已是最新');
    assert.deepEqual(fp2.uploadedBinaryPlugins, ['native-x']);
    flEng.stop();

    // 11b. Pull without E2EE passphrase -> enter passphrase -> re-pull MUST hydrate hot files, kupa state & binary plugin MCP
    const e2Primary = makeFakeHome('host-e2ee-repull-p');
    const e2Secondary = makeFakeHome('host-e2ee-repull-s');
    const e2Cloud = path.join(tmpRoot, 'cloud-e2ee-repull');
    writeFile(
      path.join(e2Primary.roots.configDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { s1: { command: 'node', env: { DEMO_API_KEY: 'sk-global-mcp-secret-999999' } } } })
    );
    writeFile(
      path.join(e2Primary.roots.dataDir, 'state.json'),
      JSON.stringify({ enableFileReveal: true, customTranslateApiKey: 'sk-custom-translate-key-888888' })
    );
    writeFile(path.join(e2Primary.roots.configDir, 'plugins', 'sec-bin', 'plugin.json'), '{"name":"sec-bin"}\n');
    writeFile(path.join(e2Primary.roots.configDir, 'plugins', 'sec-bin', 'bin', 'run.exe'), 'MZ-SEC');
    writeFile(
      path.join(e2Primary.roots.configDir, 'plugins', 'sec-bin', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          sb: {
            command: path.join(e2Primary.roots.configDir, 'plugins', 'sec-bin', 'bin', 'run.exe'),
            env: { PLUGIN_SECRET_TOKEN: 'sk-bin-plugin-secret-777777' },
          },
        },
      })
    );
    const e2p = createSyncEngine({ homeDir: e2Primary.homeDir, dataDir: e2Primary.roots.dataDir, credOpts: { useOsStore: false } });
    e2p.configure({ enabled: true, backend: 'local', role: 'primary', localDir: e2Cloud, passphrase: 'my-secret-passphrase', autoWatch: false });
    await e2p.push();

    // First pull WITHOUT passphrase -> leaves placeholders on disk
    const e2s = createSyncEngine({ homeDir: e2Secondary.homeDir, dataDir: e2Secondary.roots.dataDir, credOpts: { useOsStore: false } });
    e2s.configure({ enabled: true, backend: 'local', role: 'secondary', localDir: e2Cloud, autoWatch: false });
    const lockedPull = await e2s.pull({ force: true });
    assert.equal(lockedPull.secretsVaultLocked, true);
    assert.ok(fs.readFileSync(path.join(e2Secondary.roots.configDir, 'mcp_config.json'), 'utf8').includes('${KUPA_SECRET:'));
    assert.ok(fs.readFileSync(path.join(e2Secondary.roots.configDir, 'plugins', 'sec-bin', 'mcp_config.json'), 'utf8').includes('${KUPA_SECRET:'));

    // Enter passphrase and re-pull -> ALL 3 secret locations must be hydrated!
    e2s.configure({ passphrase: 'my-secret-passphrase' });
    const unlockedPull = await e2s.pull({ force: true });
    assert.equal(unlockedPull.secretsVaultLocked, false);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(e2Secondary.roots.configDir, 'mcp_config.json'), 'utf8')).mcpServers.s1.env.DEMO_API_KEY,
      'sk-global-mcp-secret-999999',
      '填入主密码重拉必须回填全局 mcp_config.json 密钥'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(e2Secondary.roots.dataDir, 'state.json'), 'utf8')).customTranslateApiKey,
      'sk-custom-translate-key-888888',
      '填入主密码重拉必须回填 kupa/state.json 翻译 API Key'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(e2Secondary.roots.configDir, 'plugins', 'sec-bin', 'mcp_config.json'), 'utf8')).mcpServers.sb.env.PLUGIN_SECRET_TOKEN,
      'sk-bin-plugin-secret-777777',
      '填入主密码重拉必须原地回填二进制插件 mcp_config.json 密钥'
    );
    e2p.stop();
    e2s.stop();

    // 11c. Binary blob download failure must NOT advance lastRevision; next non-force pull retries & succeeds
    const rtSec = makeFakeHome('host-retry-pull-s');
    let failBlobOnce = true;
    const rtEng = createSyncEngine({
      homeDir: rtSec.homeDir,
      dataDir: rtSec.roots.dataDir,
      credOpts: { useOsStore: false },
      transportFactory: () => {
        const base = createSyncEngine({ homeDir: rtSec.homeDir, dataDir: rtSec.roots.dataDir, credOpts: { useOsStore: false } });
        base.stop();
        return null;
      },
    });
    rtEng.stop();
    const { createLocalFolderTransport } = await import('../lib/sync-transport-local.mjs');
    const rtEng2 = createSyncEngine({
      homeDir: rtSec.homeDir,
      dataDir: rtSec.roots.dataDir,
      credOpts: { useOsStore: false },
      transportFactory: () => {
        const inner = createLocalFolderTransport({ syncDir: e2Cloud });
        return {
          ...inner,
          async readBlob(blobId) {
            if (failBlobOnce) {
              failBlobOnce = false;
              throw new Error('simulated transient blob failure');
            }
            return await inner.readBlob(blobId);
          },
        };
      },
    });
    rtEng2.configure({ enabled: true, backend: 'local', role: 'secondary', localDir: e2Cloud, passphrase: 'my-secret-passphrase', autoWatch: false });
    const failedPull = await rtEng2.pull({ force: true });
    assert.equal(failedPull.binaryPluginErrors.length, 1);
    assert.equal(rtEng2.getStatus().lastRevision, 0, '二进制插件拉取失败时不得提前推进 lastRevision');
    const retryPull = await rtEng2.pull({ force: false });
    assert.equal(retryPull.skipped, undefined, '非强制轮询应自动重试上次失败的二进制插件');
    assert.deepEqual(retryPull.appliedBinaryPlugins, ['sec-bin']);
    assert.equal(rtEng2.getStatus().lastRevision, 1);
    rtEng2.stop();

    // 11d. .NET runtime hint detection + Unix +x permission round-trip + clearPendingColdApply cleans staged ZIPs
    assert.equal(
      detectPluginRuntimeHint([
        { name: 'bin/App.runtimeconfig.json', data: Buffer.from(JSON.stringify({ runtimeOptions: { framework: { name: 'Microsoft.NETCore.App', version: '10.0.0' } } })) },
      ]),
      '依赖 .NET 10.0 运行时'
    );
    assert.equal(
      detectPluginRuntimeHint([
        { name: 'bin/App.runtimeconfig.json', data: Buffer.from(JSON.stringify({ runtimeOptions: { framework: { name: 'Microsoft.NETCore.App', version: '10.0.0' } } })) },
        { name: 'bin/coreclr.dll', data: Buffer.from('clr') },
      ]),
      ''
    );
    const execZip = buildZipBuffer([{ name: 'bin/tool', data: Buffer.from('#!/bin/sh\necho hi\n'), mode: 0o755 }]);
    const execOut = extractZipBuffer(execZip);
    assert.equal(execOut[0].mode, 0o755, 'ZIP 必须保留 Unix 可执行权限位');

    const cleanHost = makeFakeHome('host-clean-staged-zip');
    const dummyZipPath = stagePluginBlobZip(cleanHost.roots.dataDir, 'demo-win32-x64-0123456789abcdef', execZip);
    assert.equal(fs.existsSync(dummyZipPath), true);
    stageColdChanges({
      dataDir: cleanHost.roots.dataDir,
      sourceRevision: 1,
      sourceSnapshotId: 'r0001',
      pendingPluginBlobs: [{ id: 'demo', blobId: 'demo-win32-x64-0123456789abcdef', zipSha256: 'abc', platform: CURRENT_PLATFORM_TAG }],
    });
    const cleanEng = createSyncEngine({ homeDir: cleanHost.homeDir, dataDir: cleanHost.roots.dataDir, credOpts: { useOsStore: false } });
    cleanEng.dismissPendingCold();
    assert.equal(fs.existsSync(dummyZipPath), false, '忽略暂存时必须同步回收暂存二进制 ZIP 避免泄漏磁盘');
    cleanEng.stop();

    // 11d2. Antigravity 2.43.0 /theme 自定义主题插件（含位图 PNG 壁纸）跨平台 platform='any' Blob 往返同步
    const themeHostA = makeFakeHome('theme-host-a');
    const themeHostB = makeFakeHome('theme-host-b');
    const themeCloud = path.join(tmpRoot, 'cloud-theme-media');
    fs.mkdirSync(themeCloud, { recursive: true });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    writeFile(path.join(themeHostA.roots.configDir, 'plugins', 'aurora-theme', 'plugin.json'), '{"name":"aurora-theme","description":"Aurora Theme"}\n');
    writeFile(
      path.join(themeHostA.roots.configDir, 'plugins', 'aurora-theme', 'themes', 'aurora.json'),
      JSON.stringify({ id: 'aurora', label: 'Aurora', mode: 'dark', wallpapers: { chat: { src: 'assets/chat-bg.png', opacity: 0.7 } } })
    );
    fs.mkdirSync(path.join(themeHostA.roots.configDir, 'plugins', 'aurora-theme', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(themeHostA.roots.configDir, 'plugins', 'aurora-theme', 'assets', 'chat-bg.png'), fakePng);

    const themeBundle = collectLocalSyncBundle({ homeDir: themeHostA.homeDir, dataDir: themeHostA.roots.dataDir });
    const themeCand = themeBundle.binaryPluginCandidates.find((c) => c.id === 'aurora-theme');
    assert.ok(themeCand && themeCand.platformTag === 'any', '含位图壁纸的 /theme 插件应进入跨平台 any Blob 通道');

    const themeEngA = createSyncEngine({ homeDir: themeHostA.homeDir, dataDir: themeHostA.roots.dataDir, credOpts: { useOsStore: false } });
    themeEngA.configure({ enabled: true, backend: 'local', role: 'primary', localDir: themeCloud, autoWatch: false });
    const themePush1 = await themeEngA.push({ force: true });
    assert.deepEqual(themePush1.uploadedBinaryPlugins, ['aurora-theme']);
    writeFile(path.join(themeHostA.roots.geminiDir, 'GEMINI.md'), '# text update only\n');
    const themePush2 = await themeEngA.push({ force: true });
    assert.equal(themePush2.binaryPluginCount, 1);
    assert.deepEqual(themePush2.uploadedBinaryPlugins, [], '壁纸未变更时再次推送应 0 字节去重');
    themeEngA.stop();

    const themeEngB = createSyncEngine({ homeDir: themeHostB.homeDir, dataDir: themeHostB.roots.dataDir, credOpts: { useOsStore: false } });
    themeEngB.configure({ enabled: true, backend: 'local', role: 'secondary', localDir: themeCloud, autoWatch: false });
    const themePull = await themeEngB.pull({ force: true });
    assert.deepEqual(themePull.appliedBinaryPlugins, ['aurora-theme']);
    const pulledPng = fs.readFileSync(path.join(themeHostB.roots.configDir, 'plugins', 'aurora-theme', 'assets', 'chat-bg.png'));
    assert.equal(Buffer.compare(pulledPng, fakePng), 0, '副机拉取后位图壁纸二进制字节必须完整无损');
    assert.equal(themeEngB.getStatus().binaryPlugins[0].platform, 'any');
    themeEngB.stop();

    // 11e. GDrive nextPageToken pagination, 503 retry & invalid_grant Chinese error
    let pageCalls = 0;
    let flakyCalls = 0;
    const pagedGd = createGdriveAppDataTransport({
      clientId: 'cid',
      refreshToken: 'rt',
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('oauth2.googleapis.com/token')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
        }
        if (u.includes('/drive/v3/files') && u.includes('pageToken=p2')) {
          pageCalls += 1;
          return { ok: true, status: 200, json: async () => ({ files: [{ id: 'f2', name: 'kupa-cn-sync-blob-old-win32-x64-1111111111111111.zip' }] }) };
        }
        if (u.includes('/drive/v3/files') && !u.includes('/files/')) {
          flakyCalls += 1;
          if (flakyCalls === 1) {
            return { ok: false, status: 503, headers: new Headers(), json: async () => ({}) };
          }
          pageCalls += 1;
          return { ok: true, status: 200, json: async () => ({ nextPageToken: 'p2', files: [{ id: 'f1', name: 'kupa-cn-sync-blob-keep-win32-x64-2222222222222222.zip' }] }) };
        }
        if (u.includes('/drive/v3/files/f2')) {
          return { ok: true, status: 204, json: async () => ({}) };
        }
        throw new Error(`unexpected url: ${u}`);
      },
    });
    const prunedCount = await pagedGd.pruneBlobs(['keep-win32-x64-2222222222222222']);
    assert.equal(flakyCalls, 2, '503 应自动重试');
    assert.equal(pageCalls, 2, 'listAppDataFiles 必须支持 nextPageToken 跨页扫描');
    assert.equal(prunedCount, 1);

    const expiredGd = createGdriveAppDataTransport({
      clientId: 'cid',
      refreshToken: 'expired-rt',
      fetchFn: async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }),
    });
    await assert.rejects(() => expiredGd.readManifest(), /授权已过期.*重新授权/);
  }
  console.log('Test 11 (体检 P0/P1 回归：退出收尾哈希隔离、E2EE重拉回填、失败不推进水位、+x权限、暂存回收与GDrive分页重试) PASSED');

  console.log('\nALL CLOUD SYNC PHASE 1 + PHASE 2 + BINARY BLOB TESTS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
