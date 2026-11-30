import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = path.resolve(process.env.KUPA_PLUGIN_ROOT || path.join(__dirname, '..'));

export function toFileUrl(relOrAbsPath) {
  const full = path.isAbsolute(relOrAbsPath) ? relOrAbsPath : path.join(PLUGIN_ROOT, relOrAbsPath);
  return pathToFileURL(full).href;
}

export function getTestArtifactDir(prefix = 'kupa-test-artifacts-') {
  if (process.env.KUPA_TEST_ARTIFACT_DIR) {
    fs.mkdirSync(process.env.KUPA_TEST_ARTIFACT_DIR, { recursive: true });
    return { dir: process.env.KUPA_TEST_ARTIFACT_DIR, owned: false };
  }
  return { dir: fs.mkdtempSync(path.join(os.tmpdir(), prefix)), owned: true };
}

export function readPluginVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  return String(pkg.version || '');
}
