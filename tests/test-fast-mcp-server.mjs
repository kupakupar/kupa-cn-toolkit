import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN_ROOT = __H_ROOT;
const MCP_CONFIG = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));

function createMcpClient({ command, args, cwd, framing = 'ndjson' }) {
  const proc = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = Buffer.alloc(0);
  const waiters = new Map();
  let stderr = '';
  proc.stderr.on('data', (c) => (stderr += String(c)));

  const dispatch = (msg) => {
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w.resolve(msg);
    }
  };

  proc.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (framing === 'ndjson') {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) break;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) dispatch(JSON.parse(line));
      } else {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) break;
        const hdr = buf.subarray(0, idx).toString('utf8');
        const m = hdr.match(/content-length:\s*(\d+)/i);
        const len = Number(m[1]);
        if (buf.length < idx + 4 + len) break;
        const body = buf.subarray(idx + 4, idx + 4 + len).toString('utf8');
        buf = buf.subarray(idx + 4 + len);
        dispatch(JSON.parse(body));
      }
    }
  });

  let nextId = 1;
  return {
    call(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}; stderr=${stderr}`)), 8000);
        waiters.set(id, {
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
        const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
        if (framing === 'ndjson') {
          proc.stdin.write(payload + '\n');
        } else {
          proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`);
        }
      });
    },
    close() {
      return new Promise((resolve) => {
        if (proc.exitCode !== null || proc.killed) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1500);
        proc.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.stdin.end();
          proc.kill();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    },
  };
}

const workDir = mkdtempSync(join(tmpdir(), 'kupa-mcp-ws-'));
const outsideDir = mkdtempSync(join(tmpdir(), 'kupa-mcp-out-'));
const outsideFile = join(outsideDir, 'secret.txt');
writeFileSync(outsideFile, 'secret outside', 'utf8');

try {
  mkdirSync(join(workDir, 'src'), { recursive: true });
  writeFileSync(join(workDir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.0.0', scripts: { test: 'node -v' } }), 'utf8');
  writeFileSync(join(workDir, 'src', 'a.js'), 'const alpha = 1;\nconst beta = 2;\nexport { alpha, beta };\n', 'utf8');
  writeFileSync(join(workDir, 'src', 'b.js'), 'export function hello(name) {\n  return `Hello ${name}`;\n}\n', 'utf8');
  // Non-UTF-8 file with invalid bytes + ASCII matchable prefix
  writeFileSync(join(workDir, 'src', 'latin.bin'), Buffer.concat([Buffer.from('match_me '), Buffer.from([0xff, 0xfe, 0x80])]));

  // Launch via EXACT mcp_config.json with cwd = workDir (trusted workspace root!)
  const srvCfg = MCP_CONFIG.mcpServers['kupa-fast-tools'];
  assert.ok(!JSON.stringify(srvCfg).includes("path.resolve('mcp'"), 'mcp_config.json 不应回退加载项目 CWD 下的脚本');
  const client = createMcpClient({ command: srvCfg.command, args: srvCfg.args, cwd: workDir, framing: 'ndjson' });

  try {
    const init = await client.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'kupa-fast-tools');
    console.log('PASS: 1. mcp_config.json launcher starts kupa-fast-tools cleanly (NDJSON, no CWD fallback)');

    const listed = await client.call('tools/list');
    assert.deepEqual(listed.result.tools.map((t) => t.name).sort(), ['apply_edits', 'batch_read', 'batch_search', 'project_snapshot']);
    console.log('PASS: 2. tools/list exposes all 4 composite tools');

    // Attempt to escape server trusted root via workspaceRoot parameter -> MUST BE BLOCKED!
    const escapeRes = await client.call('tools/call', {
      name: 'batch_read',
      arguments: { workspaceRoot: outsideDir, files: [{ path: 'secret.txt' }] },
    });
    assert.equal(escapeRes.result.isError, true);
    assert.ok(escapeRes.result.content[0].text.includes('边界'));
    console.log('PASS: 3. Caller cannot widen workspaceRoot outside trusted server root');

    const snapRes = await client.call('tools/call', { name: 'project_snapshot', arguments: {} });
    const snap = JSON.parse(snapRes.result.content[0].text);
    assert.equal(snap.manifests.packageJson.name, 'demo-app');
    console.log('PASS: 4. project_snapshot works inside trusted root');

    const searchRes = await client.call('tools/call', {
      name: 'batch_search',
      arguments: {
        queries: [
          { id: 't1', type: 'text', pattern: 'alpha' },
          { id: 'r1', type: 'regex', pattern: 'function\\s+hello' },
          { id: 'g1', type: 'glob', pattern: '**/*.js' },
        ],
      },
    });
    const searched = JSON.parse(searchRes.result.content[0].text);
    assert.equal(searched.results[0].count, 2);
    assert.equal(searched.results[1].count, 1);
    assert.equal(searched.results[2].files.length, 2);
    console.log('PASS: 5. batch_search executes text/regex/glob in single-pass composite call');

    const readRes = await client.call('tools/call', {
      name: 'batch_read',
      arguments: {
        files: [
          { path: 'src/a.js', startLine: 1, endLine: 2 },
          { path: 'src/a.js', startLine: 99, endLine: 105 }, // out-of-range -> explicit error, NOT 99: undefined!
          { path: outsideFile }, // blocked even when workspaceRoot omitted!
        ],
      },
    });
    const readData = JSON.parse(readRes.result.content[0].text);
    assert.equal(readData.files[0].ok, true);
    assert.ok(readData.files[0].content.includes('1: const alpha = 1;'));
    assert.equal(readData.files[1].ok, false);
    assert.ok(readData.files[1].error.includes('超出'));
    assert.equal(readData.files[2].ok, false);
    assert.ok(readData.files[2].error.includes('边界'));
    console.log('PASS: 6. batch_read streams ranges, rejects out-of-range & blocks outside files even without workspaceRoot');

    // Non-UTF-8 file must be rejected without modifying bytes
    const nonUtf8 = await client.call('tools/call', {
      name: 'apply_edits',
      arguments: {
        edits: [{ path: 'src/latin.bin', target: 'match_me', replacement: 'broken' }],
      },
    });
    assert.equal(nonUtf8.result.isError, true);
    assert.ok(nonUtf8.result.content[0].text.includes('UTF-8'));
    assert.equal(readFileSync(join(workDir, 'src', 'latin.bin')).includes(0xff), true);
    console.log('PASS: 7. apply_edits rejects invalid UTF-8 files without corrupting bytes');

    // Atomic mismatch rejection + real multi-file edit
    const failEdit = await client.call('tools/call', {
      name: 'apply_edits',
      arguments: {
        edits: [
          { path: 'src/a.js', target: 'const alpha = 1;', replacement: 'const alpha = 999;' },
          { path: 'src/b.js', target: 'NON_EXISTENT', replacement: 'x' },
        ],
      },
    });
    assert.equal(failEdit.result.isError, true);
    assert.ok(readFileSync(join(workDir, 'src', 'a.js'), 'utf8').includes('const alpha = 1;'));

    const applyRes = await client.call('tools/call', {
      name: 'apply_edits',
      arguments: {
        edits: [
          { path: 'src/a.js', target: 'const alpha = 1;', replacement: 'const alpha = 42;' },
          { path: 'src/b.js', target: 'Hello ${name}', replacement: 'Hi ${name}' },
        ],
      },
    });
    assert.equal(JSON.parse(applyRes.result.content[0].text).filesTouched, 2);
    assert.ok(readFileSync(join(workDir, 'src', 'a.js'), 'utf8').includes('const alpha = 42;'));
    console.log('PASS: 8. apply_edits atomic pre-validation & multi-file commit verified');
  } finally {
    await client.close();
  }

  // Test 9: Content-Length LSP framing auto-detection
  const clClient = createMcpClient({
    command: 'node',
    args: [join(PLUGIN_ROOT, 'mcp', 'fast-tools-server.mjs')],
    cwd: workDir,
    framing: 'content-length',
  });
  try {
    const ping = await clClient.call('ping');
    assert.deepEqual(ping.result, {});
    console.log('PASS: 9. Content-Length framing auto-detection works');
  } finally {
    await clClient.close();
  }

  console.log('\nALL 9 FAST MCP SERVER TESTS PASSED');
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}
