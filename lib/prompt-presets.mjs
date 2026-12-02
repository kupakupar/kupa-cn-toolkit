/**
 * Kupa CN Toolkit — Local Quick Prompt Presets Store (`lib/prompt-presets.mjs`).
 *
 * Pure local persistence (zero cloud dependencies) storing user-authored long-form
 * prompt presets in `prompt-presets.json` under `getCnDataDir()`.
 * - Supports custom names (up to 60 chars) and long multi-paragraph prompt bodies
 *   (up to 32,000 chars per preset, max 200 presets).
 * - Uses canonical atomic persistence (`atomicWriteJsonSync`, mode 0600) with
 *   corruption backup (`backupCorruptFileSync`) so saved prompts are never silently lost.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { atomicWriteJsonSync, backupCorruptFileSync } = require('./atomic-fs.cjs');
const { getCnDataDir } = require('./runtime-config.cjs');

export const PRESET_STORE_VERSION = 1;
export const PRESET_STORE_FILENAME = 'prompt-presets.json';
export const MAX_PRESETS = 200;
export const MAX_PRESET_NAME_CHARS = 60;
export const MAX_PRESET_CONTENT_CHARS = 32_000;

function resolveStoreFile(storeFile) {
  if (typeof storeFile === 'string' && storeFile.trim()) {
    return path.resolve(storeFile.trim());
  }
  return path.join(getCnDataDir(), PRESET_STORE_FILENAME);
}

function normalizePresetRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const name = String(raw.name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_PRESET_NAME_CHARS);
  const content = String(raw.content || '').replace(/\r\n?/g, '\n').slice(0, MAX_PRESET_CONTENT_CHARS);
  if (!id || !name || !content.trim()) return null;
  const now = Date.now();
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  const lastUsedAt = Number.isFinite(Number(raw.lastUsedAt)) ? Number(raw.lastUsedAt) : 0;
  const useCount = Math.max(0, Math.floor(Number(raw.useCount) || 0));
  return {
    id,
    name,
    content,
    pinned: Boolean(raw.pinned),
    useCount,
    createdAt,
    updatedAt,
    lastUsedAt,
  };
}

function sortPresets(list) {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const aRank = Math.max(a.lastUsedAt || 0, a.updatedAt || 0, a.createdAt || 0);
    const bRank = Math.max(b.lastUsedAt || 0, b.updatedAt || 0, b.createdAt || 0);
    if (bRank !== aRank) return bRank - aRank;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
}

function readPresetsFromDisk(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return [];
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed?.presets) ? parsed.presets : Array.isArray(parsed) ? parsed : null;
    if (!items) {
      backupCorruptFileSync(filePath);
      return [];
    }
    const seen = new Set();
    const out = [];
    for (const item of items) {
      const norm = normalizePresetRecord(item);
      if (!norm || seen.has(norm.id)) continue;
      seen.add(norm.id);
      out.push(norm);
      if (out.length >= MAX_PRESETS) break;
    }
    return sortPresets(out);
  } catch {
    backupCorruptFileSync(filePath);
    return [];
  }
}

function writePresetsToDisk(filePath, presets) {
  const sorted = sortPresets(presets).slice(0, MAX_PRESETS);
  atomicWriteJsonSync(
    filePath,
    {
      version: PRESET_STORE_VERSION,
      presets: sorted,
    },
    { privateMode: true }
  );
  return sorted;
}

export function listPromptPresets({ storeFile } = {}) {
  const target = resolveStoreFile(storeFile);
  const presets = readPresetsFromDisk(target);
  return {
    presets,
    total: presets.length,
    maxPresets: MAX_PRESETS,
  };
}

export function savePromptPreset(payload = {}, { storeFile } = {}) {
  const target = resolveStoreFile(storeFile);
  const rawName = String(payload?.name ?? '').replace(/\s+/g, ' ').trim();
  const rawContent = String(payload?.content ?? '').replace(/\r\n?/g, '\n');

  if (!rawName) {
    throw Object.assign(new Error('请输入预设名称'), { code: 'invalid_preset_name', httpStatus: 400 });
  }
  if (rawName.length > MAX_PRESET_NAME_CHARS) {
    throw Object.assign(new Error(`预设名称不能超过 ${MAX_PRESET_NAME_CHARS} 个字符`), {
      code: 'preset_name_too_long',
      httpStatus: 400,
    });
  }
  if (!rawContent.trim()) {
    throw Object.assign(new Error('请输入提示词内容'), { code: 'invalid_preset_content', httpStatus: 400 });
  }
  if (rawContent.length > MAX_PRESET_CONTENT_CHARS) {
    throw Object.assign(new Error(`单条提示词内容不能超过 ${MAX_PRESET_CONTENT_CHARS} 字符`), {
      code: 'preset_content_too_long',
      httpStatus: 400,
    });
  }

  const presets = readPresetsFromDisk(target);
  const incomingId = String(payload?.id || '').trim();
  const now = Date.now();
  const existingIdx = incomingId ? presets.findIndex((p) => p.id === incomingId) : -1;

  let saved;
  if (existingIdx >= 0) {
    const prev = presets[existingIdx];
    saved = {
      ...prev,
      name: rawName,
      content: rawContent,
      pinned: typeof payload?.pinned === 'boolean' ? payload.pinned : prev.pinned,
      updatedAt: now,
    };
    presets[existingIdx] = saved;
  } else {
    if (presets.length >= MAX_PRESETS) {
      throw Object.assign(new Error(`最多保存 ${MAX_PRESETS} 条快捷预设，请先删除不常用的条目`), {
        code: 'preset_limit_reached',
        httpStatus: 400,
      });
    }
    saved = {
      id: `preset_${randomBytes(6).toString('hex')}`,
      name: rawName,
      content: rawContent,
      pinned: Boolean(payload?.pinned),
      useCount: 0,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: 0,
    };
    presets.unshift(saved);
  }

  const nextPresets = writePresetsToDisk(target, presets);
  return {
    preset: saved,
    presets: nextPresets,
    total: nextPresets.length,
    maxPresets: MAX_PRESETS,
  };
}

export function deletePromptPreset(payload = {}, { storeFile } = {}) {
  const target = resolveStoreFile(storeFile);
  const id = String(payload?.id || '').trim();
  if (!id) {
    throw Object.assign(new Error('缺少预设 ID'), { code: 'invalid_preset_id', httpStatus: 400 });
  }
  const presets = readPresetsFromDisk(target);
  const next = presets.filter((p) => p.id !== id);
  const deleted = next.length !== presets.length;
  const persisted = deleted ? writePresetsToDisk(target, next) : presets;
  return {
    deleted,
    deletedId: deleted ? id : '',
    presets: persisted,
    total: persisted.length,
    maxPresets: MAX_PRESETS,
  };
}

export function markPromptPresetUsed(payload = {}, { storeFile } = {}) {
  const target = resolveStoreFile(storeFile);
  const id = String(payload?.id || '').trim();
  if (!id) {
    return { ok: false, presets: readPresetsFromDisk(target) };
  }
  const presets = readPresetsFromDisk(target);
  const idx = presets.findIndex((p) => p.id === id);
  if (idx < 0) {
    return { ok: false, presets };
  }
  presets[idx] = {
    ...presets[idx],
    useCount: (presets[idx].useCount || 0) + 1,
    lastUsedAt: Date.now(),
  };
  const nextPresets = writePresetsToDisk(target, presets);
  return {
    ok: true,
    preset: nextPresets.find((p) => p.id === id) || presets[idx],
    presets: nextPresets,
    total: nextPresets.length,
    maxPresets: MAX_PRESETS,
  };
}
