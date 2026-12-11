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

function parseSortOrder(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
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
  const sortOrder = parseSortOrder(raw.sortOrder);
  return {
    id,
    name,
    content,
    pinned: Boolean(raw.pinned),
    ...(sortOrder !== null ? { sortOrder } : {}),
    useCount,
    createdAt,
    updatedAt,
    lastUsedAt,
  };
}

function hasCustomSortOrder(list) {
  return Array.isArray(list) && list.some((p) => typeof p?.sortOrder === 'number' && Number.isFinite(p.sortOrder));
}

function sortPresets(list) {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const aHasOrder = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
    const bHasOrder = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);
    if (aHasOrder && bHasOrder && a.sortOrder !== b.sortOrder) {
      return a.sortOrder - b.sortOrder;
    }
    if (aHasOrder !== bHasOrder) {
      return aHasOrder ? -1 : 1;
    }
    const aRank = Math.max(a.lastUsedAt || 0, a.updatedAt || 0, a.createdAt || 0);
    const bRank = Math.max(b.lastUsedAt || 0, b.updatedAt || 0, b.createdAt || 0);
    if (bRank !== aRank) return bRank - aRank;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
}

function stampContiguousSortOrder(list) {
  return list.map((item, idx) => ({ ...item, sortOrder: idx }));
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

function writePresetsToDisk(filePath, presets, { normalizeOrder = false } = {}) {
  let sorted = sortPresets(presets).slice(0, MAX_PRESETS);
  if (normalizeOrder || hasCustomSortOrder(sorted)) {
    sorted = stampContiguousSortOrder(sorted);
  }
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

  const incomingSortOrder = parseSortOrder(payload?.sortOrder);
  let saved;
  if (existingIdx >= 0) {
    const prev = presets[existingIdx];
    const nextSortOrder = incomingSortOrder !== null ? incomingSortOrder : parseSortOrder(prev.sortOrder);
    saved = {
      ...prev,
      name: rawName,
      content: rawContent,
      pinned: typeof payload?.pinned === 'boolean' ? payload.pinned : prev.pinned,
      ...(nextSortOrder !== null ? { sortOrder: nextSortOrder } : {}),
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
    const existingHasOrder = hasCustomSortOrder(presets);
    let nextSortOrder = incomingSortOrder;
    if (nextSortOrder === null && existingHasOrder) {
      let minOrder = 0;
      for (const p of presets) {
        if (typeof p.sortOrder === 'number' && Number.isFinite(p.sortOrder)) {
          minOrder = Math.min(minOrder, p.sortOrder);
        }
      }
      nextSortOrder = minOrder - 1;
    }
    saved = {
      id: `preset_${randomBytes(6).toString('hex')}`,
      name: rawName,
      content: rawContent,
      pinned: Boolean(payload?.pinned),
      ...(nextSortOrder !== null ? { sortOrder: nextSortOrder } : {}),
      useCount: 0,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: 0,
    };
    presets.unshift(saved);
  }

  const nextPresets = writePresetsToDisk(target, presets);
  const persistedSaved = nextPresets.find((p) => p.id === saved.id) || saved;
  return {
    preset: persistedSaved,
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

export function reorderPromptPresets(payload = {}, { storeFile } = {}) {
  const target = resolveStoreFile(storeFile);
  const rawIds = Array.isArray(payload?.orderedIds)
    ? payload.orderedIds
    : Array.isArray(payload?.ids)
      ? payload.ids
      : null;
  if (!rawIds || rawIds.length === 0) {
    throw Object.assign(new Error('缺少有效的预设排序列表'), {
      code: 'invalid_preset_order',
      httpStatus: 400,
    });
  }

  const existing = readPresetsFromDisk(target);
  if (existing.length === 0) {
    return {
      ok: true,
      presets: [],
      total: 0,
      maxPresets: MAX_PRESETS,
    };
  }

  const byId = new Map(existing.map((p) => [p.id, p]));
  const seen = new Set();
  const ordered = [];
  for (const rawId of rawIds) {
    const id = String(rawId || '').trim();
    if (!id || seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    ordered.push({ ...byId.get(id) });
  }
  for (const item of existing) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      ordered.push({ ...item });
    }
  }

  const draggedId = String(payload?.draggedId || '').trim();
  const hasExplicitPinned = typeof payload?.targetPinned === 'boolean';
  if (draggedId) {
    const idx = ordered.findIndex((p) => p.id === draggedId);
    if (idx >= 0) {
      if (hasExplicitPinned) {
        ordered[idx].pinned = payload.targetPinned;
      } else {
        const prevItem = idx > 0 ? ordered[idx - 1] : null;
        const nextItem = idx + 1 < ordered.length ? ordered[idx + 1] : null;
        if (nextItem?.pinned) {
          ordered[idx].pinned = true;
        } else if (prevItem && !prevItem.pinned) {
          ordered[idx].pinned = false;
        }
      }
    }
  }

  const withOrder = stampContiguousSortOrder(ordered);
  const persisted = writePresetsToDisk(target, withOrder, { normalizeOrder: true });
  return {
    ok: true,
    presets: persisted,
    total: persisted.length,
    maxPresets: MAX_PRESETS,
  };
}
