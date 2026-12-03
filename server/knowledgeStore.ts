import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CachedSliceSummary,
  StorageConfig,
  StorageFileOverview,
  StorageStatusSnapshot,
} from '../src/types/pi.ts';
import { WORKSPACE_ROOT, expandUserPath, resolveSafePath } from './workspace.ts';

export interface StoredSymbolOutlineItem {
  kind: 'class' | 'function' | 'method' | 'route' | 'interface' | 'type' | 'section' | 'const';
  name: string;
  signature: string;
  startLine: number;
  endLine: number;
  doc?: string;
}

export interface StoredFileOutline {
  path: string;
  language: string;
  totalLines: number;
  importsPreview?: string;
  symbols: StoredSymbolOutlineItem[];
  rendered: string;
}

export interface CachedFileEntry {
  path: string;
  sha256: string;
  mtimeMs: number;
  size: number;
  totalLines: number;
  language: string;
  outline?: StoredFileOutline;
  slices: CachedSliceSummary[];
  updatedAt: number;
  lastHitAt: number;
}

export interface TurnArtifactRecord {
  turnId: string;
  sessionId: string;
  userPrompt: string;
  writtenPaths: string[];
  suggestedPaths: string[];
  summary: string;
  timestamp: number;
}

export interface DirSnapshotEntry {
  path: string;
  type: 'dir' | 'file';
  size?: number;
}

interface WorkspaceKnowledgeDocument {
  version: number;
  workspaceRoot: string;
  workspaceHash: string;
  updatedAt: number | null;
  dirSnapshotUpdatedAt: number | null;
  dirSnapshot: DirSnapshotEntry[];
  files: Record<string, CachedFileEntry>;
  turnLedger: TurnArtifactRecord[];
}

interface StorageSettingsFile {
  version: number;
  defaultConfig: StorageConfig;
  workspaceOverrides: Record<string, StorageConfig>;
}

export interface PathExistenceCheckResult {
  queryPath: string;
  exists: boolean;
  type: 'directory' | 'file' | 'missing';
  nearestExistingParent: string | null;
  similarEntries: string[];
}

const SETTINGS_FILE = path.resolve(process.cwd(), '.pi-storage-settings.json');
const CENTRAL_CACHE_BASE = path.resolve(process.cwd(), '.pi-knowledge');

export const DEFAULT_IGNORE_DIRS = [
  'node_modules',
  '.git',
  '.pi',
  '.pi-knowledge',
  '.pi-cache',
  '.pi-sessions',
  '.aistudio',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  'models',
  'checkpoints',
  'output',
  'outputs',
  'input',
  'custom_nodes',
];

export const DEFAULT_STORAGE_CONFIG: StorageConfig = {
  storageMode: 'central',
  customDir: '',
  workspaceSubdir: '.pi-cache',
  scope: {
    astOutlines: true,
    sliceSummaries: true,
    dirSnapshot: true,
    turnArtifacts: true,
  },
  validationMode: 'sha256',
  limits: {
    maxFiles: 200,
    maxSlicesPerFile: 24,
    maxFileSizeKb: 512,
    maxTotalStorageMb: 32,
    ttlDays: 30,
  },
  ignoreDirs: [...DEFAULT_IGNORE_DIRS],
};

// In-memory hot cache keyed by resolved store file path
const storeMemoryCache = new Map<string, WorkspaceKnowledgeDocument>();
// Runtime session hit/miss counters keyed by workspaceHash
const runtimeMetrics = new Map<string, { hits: number; misses: number }>();

function getMetrics(workspaceHash: string): { hits: number; misses: number } {
  let m = runtimeMetrics.get(workspaceHash);
  if (!m) {
    m = { hits: 0, misses: 0 };
    runtimeMetrics.set(workspaceHash, m);
  }
  return m;
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function getWorkspaceHash(workspaceRoot = WORKSPACE_ROOT): string {
  return hashText(path.resolve(workspaceRoot)).slice(0, 12);
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function sanitizeWorkspaceSubdir(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  const cleaned = str.replace(/^\/+|\/+$/g, '').replace(/\.\./g, '');
  if (!cleaned || cleaned === '.') return '.pi-cache';
  return cleaned;
}

export function sanitizeStorageConfig(raw?: Partial<StorageConfig> | null): StorageConfig {
  const base = DEFAULT_STORAGE_CONFIG;
  const mode =
    raw?.storageMode === 'central' ||
    raw?.storageMode === 'workspace-local' ||
    raw?.storageMode === 'custom'
      ? raw.storageMode
      : base.storageMode;

  const validationMode =
    raw?.validationMode === 'sha256' ||
    raw?.validationMode === 'mtime-size' ||
    raw?.validationMode === 'manual'
      ? raw.validationMode
      : base.validationMode;

  const customDir = typeof raw?.customDir === 'string' ? raw.customDir.trim() : '';
  const workspaceSubdir = sanitizeWorkspaceSubdir(raw?.workspaceSubdir);

  const ignoreSet = new Set<string>();
  const rawIgnores = Array.isArray(raw?.ignoreDirs) ? raw.ignoreDirs : base.ignoreDirs;
  for (const item of rawIgnores) {
    if (typeof item === 'string') {
      const cleaned = item.trim();
      if (cleaned) ignoreSet.add(cleaned);
    }
  }
  if (ignoreSet.size === 0) {
    for (const d of DEFAULT_IGNORE_DIRS) ignoreSet.add(d);
  }
  // Always ensure the local cache subdir itself is ignored from code scans
  if (workspaceSubdir) {
    const topSeg = workspaceSubdir.split('/')[0];
    if (topSeg) ignoreSet.add(topSeg);
  }

  return {
    storageMode: mode,
    customDir,
    workspaceSubdir,
    scope: {
      astOutlines:
        typeof raw?.scope?.astOutlines === 'boolean'
          ? raw.scope.astOutlines
          : base.scope.astOutlines,
      sliceSummaries:
        typeof raw?.scope?.sliceSummaries === 'boolean'
          ? raw.scope.sliceSummaries
          : base.scope.sliceSummaries,
      dirSnapshot:
        typeof raw?.scope?.dirSnapshot === 'boolean'
          ? raw.scope.dirSnapshot
          : base.scope.dirSnapshot,
      turnArtifacts:
        typeof raw?.scope?.turnArtifacts === 'boolean'
          ? raw.scope.turnArtifacts
          : base.scope.turnArtifacts,
    },
    validationMode,
    limits: {
      maxFiles: clampInt(raw?.limits?.maxFiles, base.limits.maxFiles, 10, 5000),
      maxSlicesPerFile: clampInt(
        raw?.limits?.maxSlicesPerFile,
        base.limits.maxSlicesPerFile,
        2,
        200
      ),
      maxFileSizeKb: clampInt(raw?.limits?.maxFileSizeKb, base.limits.maxFileSizeKb, 32, 8192),
      maxTotalStorageMb: clampInt(
        raw?.limits?.maxTotalStorageMb,
        base.limits.maxTotalStorageMb,
        1,
        512
      ),
      ttlDays: clampInt(raw?.limits?.ttlDays, base.limits.ttlDays, 0, 3650),
    },
    ignoreDirs: Array.from(ignoreSet),
  };
}

function readSettingsFile(): StorageSettingsFile {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) {
      return {
        version: 1,
        defaultConfig: sanitizeStorageConfig(DEFAULT_STORAGE_CONFIG),
        workspaceOverrides: {},
      };
    }
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StorageSettingsFile>;
    const overrides: Record<string, StorageConfig> = {};
    if (parsed.workspaceOverrides && typeof parsed.workspaceOverrides === 'object') {
      for (const [k, v] of Object.entries(parsed.workspaceOverrides)) {
        overrides[k] = sanitizeStorageConfig(v);
      }
    }
    return {
      version: 1,
      defaultConfig: sanitizeStorageConfig(parsed.defaultConfig),
      workspaceOverrides: overrides,
    };
  } catch {
    return {
      version: 1,
      defaultConfig: sanitizeStorageConfig(DEFAULT_STORAGE_CONFIG),
      workspaceOverrides: {},
    };
  }
}

function writeSettingsFile(settings: StorageSettingsFile): void {
  const tmp = `${SETTINGS_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(tmp, SETTINGS_FILE);
}

export function getActiveStorageConfig(workspaceRoot = WORKSPACE_ROOT): {
  config: StorageConfig;
  isWorkspaceOverride: boolean;
} {
  const settings = readSettingsFile();
  const key = path.resolve(workspaceRoot);
  if (settings.workspaceOverrides[key]) {
    return {
      config: sanitizeStorageConfig(settings.workspaceOverrides[key]),
      isWorkspaceOverride: true,
    };
  }
  return {
    config: sanitizeStorageConfig(settings.defaultConfig),
    isWorkspaceOverride: false,
  };
}

export function getActiveIgnoreDirs(workspaceRoot = WORKSPACE_ROOT): Set<string> {
  const { config } = getActiveStorageConfig(workspaceRoot);
  const set = new Set<string>(config.ignoreDirs);
  const topSeg = config.workspaceSubdir.split('/')[0];
  if (topSeg) set.add(topSeg);
  return set;
}

export function resolveStoragePaths(
  config: StorageConfig,
  workspaceRoot = WORKSPACE_ROOT
): {
  workspaceHash: string;
  resolvedDir: string;
  resolvedStoreFile: string;
  configError?: string;
} {
  const absRoot = path.resolve(workspaceRoot);
  const workspaceHash = getWorkspaceHash(absRoot);

  if (config.storageMode === 'workspace-local') {
    const relDir = sanitizeWorkspaceSubdir(config.workspaceSubdir);
    const resolvedDir = path.resolve(absRoot, relDir);
    if (resolvedDir !== absRoot && !resolvedDir.startsWith(absRoot + path.sep)) {
      return {
        workspaceHash,
        resolvedDir: path.join(CENTRAL_CACHE_BASE, workspaceHash),
        resolvedStoreFile: path.join(CENTRAL_CACHE_BASE, workspaceHash, 'knowledge-store.json'),
        configError: '工作区子目录路径非法，已回退到安全路径。',
      };
    }
    return {
      workspaceHash,
      resolvedDir,
      resolvedStoreFile: path.join(resolvedDir, 'knowledge-store.json'),
    };
  }

  if (config.storageMode === 'custom') {
    const rawCustom = config.customDir.trim();
    if (!rawCustom) {
      const fallbackDir = path.join(CENTRAL_CACHE_BASE, workspaceHash);
      return {
        workspaceHash,
        resolvedDir: fallbackDir,
        resolvedStoreFile: path.join(fallbackDir, 'knowledge-store.json'),
        configError: '未填写自定义存储路径，请填写绝对目录或 ~/ 路径。',
      };
    }
    const expanded = expandUserPath(rawCustom);
    const baseCustom = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(process.cwd(), expanded);
    const resolvedDir = path.join(baseCustom, workspaceHash);
    return {
      workspaceHash,
      resolvedDir,
      resolvedStoreFile: path.join(resolvedDir, 'knowledge-store.json'),
    };
  }

  const resolvedDir = path.join(CENTRAL_CACHE_BASE, workspaceHash);
  return {
    workspaceHash,
    resolvedDir,
    resolvedStoreFile: path.join(resolvedDir, 'knowledge-store.json'),
  };
}

function checkDirWritable(dirPath: string): { writable: boolean; error?: string } {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
    return { writable: true };
  } catch (err) {
    return {
      writable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function createEmptyDocument(
  workspaceRoot: string,
  workspaceHash: string
): WorkspaceKnowledgeDocument {
  return {
    version: 1,
    workspaceRoot: path.resolve(workspaceRoot),
    workspaceHash,
    updatedAt: null,
    dirSnapshotUpdatedAt: null,
    dirSnapshot: [],
    files: {},
    turnLedger: [],
  };
}

function loadStoreDocument(workspaceRoot = WORKSPACE_ROOT): {
  doc: WorkspaceKnowledgeDocument;
  config: StorageConfig;
  isWorkspaceOverride: boolean;
  workspaceHash: string;
  resolvedDir: string;
  resolvedStoreFile: string;
  writable: boolean;
  error?: string;
} {
  const { config, isWorkspaceOverride } = getActiveStorageConfig(workspaceRoot);
  const paths = resolveStoragePaths(config, workspaceRoot);
  const writeCheck = paths.configError
    ? { writable: false, error: paths.configError }
    : checkDirWritable(paths.resolvedDir);

  let doc = storeMemoryCache.get(paths.resolvedStoreFile);
  if (!doc) {
    try {
      if (fs.existsSync(paths.resolvedStoreFile)) {
        const raw = fs.readFileSync(paths.resolvedStoreFile, 'utf8');
        const parsed = JSON.parse(raw) as Partial<WorkspaceKnowledgeDocument>;
        doc = {
          version: 1,
          workspaceRoot: path.resolve(workspaceRoot),
          workspaceHash: paths.workspaceHash,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null,
          dirSnapshotUpdatedAt:
            typeof parsed.dirSnapshotUpdatedAt === 'number' ? parsed.dirSnapshotUpdatedAt : null,
          dirSnapshot: Array.isArray(parsed.dirSnapshot) ? parsed.dirSnapshot : [],
          files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
          turnLedger: Array.isArray(parsed.turnLedger) ? parsed.turnLedger : [],
        };
      } else {
        doc = createEmptyDocument(workspaceRoot, paths.workspaceHash);
      }
    } catch {
      doc = createEmptyDocument(workspaceRoot, paths.workspaceHash);
    }
    storeMemoryCache.set(paths.resolvedStoreFile, doc);
  }

  return {
    doc,
    config,
    isWorkspaceOverride,
    workspaceHash: paths.workspaceHash,
    resolvedDir: paths.resolvedDir,
    resolvedStoreFile: paths.resolvedStoreFile,
    writable: writeCheck.writable,
    error: writeCheck.error,
  };
}

function enforceLimitsAndSave(
  doc: WorkspaceKnowledgeDocument,
  config: StorageConfig,
  resolvedDir: string,
  resolvedStoreFile: string
): void {
  const now = Date.now();
  const ttlMs = config.limits.ttlDays > 0 ? config.limits.ttlDays * 24 * 60 * 60 * 1000 : 0;

  // 1. Prune expired files & slices if TTL configured (except in manual mode)
  if (ttlMs > 0 && config.validationMode !== 'manual') {
    for (const [relPath, entry] of Object.entries(doc.files)) {
      entry.slices = entry.slices.filter((s) => now - s.updatedAt <= ttlMs);
      if (now - entry.updatedAt > ttlMs && entry.slices.length === 0) {
        delete doc.files[relPath];
      }
    }
  }

  // 2. Cap slices per file (LRU by lastHitAt)
  for (const entry of Object.values(doc.files)) {
    if (entry.slices.length > config.limits.maxSlicesPerFile) {
      entry.slices.sort((a, b) => b.lastHitAt - a.lastHitAt);
      entry.slices = entry.slices.slice(0, config.limits.maxSlicesPerFile);
    }
  }

  // 3. Cap total file count (LRU by lastHitAt)
  const fileEntries = Object.entries(doc.files);
  if (fileEntries.length > config.limits.maxFiles) {
    fileEntries.sort((a, b) => b[1].lastHitAt - a[1].lastHitAt);
    doc.files = Object.fromEntries(fileEntries.slice(0, config.limits.maxFiles));
  }

  // 4. Cap turn ledger
  if (doc.turnLedger.length > 40) {
    doc.turnLedger = doc.turnLedger.slice(-40);
  }

  doc.updatedAt = now;

  // 5. Enforce total MB budget if exceeded
  const maxBytes = config.limits.maxTotalStorageMb * 1024 * 1024;
  let serialized = JSON.stringify(doc);
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    const sorted = Object.entries(doc.files).sort((a, b) => a[1].lastHitAt - b[1].lastHitAt);
    for (const [relPath] of sorted) {
      delete doc.files[relPath];
      serialized = JSON.stringify(doc);
      if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) break;
    }
  }

  fs.mkdirSync(resolvedDir, { recursive: true });
  const tmp = `${resolvedStoreFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, serialized, 'utf8');
  fs.renameSync(tmp, resolvedStoreFile);
  storeMemoryCache.set(resolvedStoreFile, doc);
}

function validateFileEntryAgainstDisk(
  relPath: string,
  entry: CachedFileEntry,
  config: StorageConfig
): { valid: boolean; staleReason?: string; mtimeMs?: number; size?: number; sha256?: string } {
  let absPath: string;
  try {
    absPath = resolveSafePath(relPath);
  } catch {
    return { valid: false, staleReason: '路径越界' };
  }

  if (!fs.existsSync(absPath)) {
    return { valid: false, staleReason: '文件已删除或移动' };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return { valid: false, staleReason: '无法读取文件状态' };
  }
  if (!stat.isFile()) {
    return { valid: false, staleReason: '目标不是文件' };
  }

  if (config.limits.ttlDays > 0 && config.validationMode !== 'manual') {
    const ttlMs = config.limits.ttlDays * 24 * 60 * 60 * 1000;
    if (Date.now() - entry.updatedAt > ttlMs) {
      return { valid: false, staleReason: `超过有效期 (${config.limits.ttlDays} 天)` };
    }
  }

  if (config.validationMode === 'manual') {
    return { valid: true, mtimeMs: stat.mtimeMs, size: stat.size, sha256: entry.sha256 };
  }

  if (config.validationMode === 'mtime-size') {
    if (Math.abs(stat.mtimeMs - entry.mtimeMs) > 2 || stat.size !== entry.size) {
      return {
        valid: false,
        staleReason: '修改时间或大小已变更',
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      };
    }
    return { valid: true, mtimeMs: stat.mtimeMs, size: stat.size, sha256: entry.sha256 };
  }

  // sha256 mode: fast path if mtimeMs & size are unchanged, otherwise compute sha256
  if (Math.abs(stat.mtimeMs - entry.mtimeMs) <= 2 && stat.size === entry.size && entry.sha256) {
    return { valid: true, mtimeMs: stat.mtimeMs, size: stat.size, sha256: entry.sha256 };
  }

  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const currentSha = hashText(raw);
    if (currentSha !== entry.sha256) {
      return {
        valid: false,
        staleReason: '文件内容 Hash 已变更',
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256: currentSha,
      };
    }
    return { valid: true, mtimeMs: stat.mtimeMs, size: stat.size, sha256: currentSha };
  } catch {
    return { valid: false, staleReason: '读取文件内容失败' };
  }
}

export function getCachedFileKnowledge(
  relPath: string,
  options?: { bypassCache?: boolean; trackMetrics?: boolean }
): {
  hit: boolean;
  entry?: CachedFileEntry;
  staleReason?: string;
} {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  const metrics = getMetrics(loaded.workspaceHash);

  if (options?.bypassCache) {
    if (options.trackMetrics !== false) metrics.misses++;
    return { hit: false, staleReason: '用户强制绕过缓存' };
  }

  const entry = loaded.doc.files[relPath];
  if (!entry) {
    if (options?.trackMetrics !== false) metrics.misses++;
    return { hit: false, staleReason: '尚无缓存记录' };
  }

  const check = validateFileEntryAgainstDisk(relPath, entry, loaded.config);
  if (!check.valid) {
    if (options?.trackMetrics !== false) metrics.misses++;
    return { hit: false, staleReason: check.staleReason };
  }

  entry.lastHitAt = Date.now();
  if (check.mtimeMs !== undefined) entry.mtimeMs = check.mtimeMs;
  if (check.size !== undefined) entry.size = check.size;
  if (options?.trackMetrics !== false) metrics.hits++;
  return { hit: true, entry };
}

export function upsertCachedOutline(
  relPath: string,
  outline: StoredFileOutline,
  fileRawContent: string
): void {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  if (!loaded.writable || !loaded.config.scope.astOutlines) return;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolveSafePath(relPath));
  } catch {
    return;
  }
  if (stat.size > loaded.config.limits.maxFileSizeKb * 1024) {
    return;
  }

  const sha256 = hashText(fileRawContent);
  const existing = loaded.doc.files[relPath];
  const sameContent = existing && existing.sha256 === sha256;
  const now = Date.now();

  loaded.doc.files[relPath] = {
    path: relPath,
    sha256,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    totalLines: outline.totalLines,
    language: outline.language,
    outline,
    slices: sameContent ? existing.slices : [],
    updatedAt: now,
    lastHitAt: now,
  };

  try {
    enforceLimitsAndSave(loaded.doc, loaded.config, loaded.resolvedDir, loaded.resolvedStoreFile);
  } catch {
    // ignore non-fatal cache persistence errors
  }
}

export function getCachedSliceSummary(
  relPath: string,
  startLine: number,
  endLine: number,
  sliceContent: string,
  options?: { bypassCache?: boolean }
): CachedSliceSummary | null {
  if (options?.bypassCache) return null;
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  if (!loaded.config.scope.sliceSummaries) return null;

  const entry = loaded.doc.files[relPath];
  if (!entry) return null;

  const check = validateFileEntryAgainstDisk(relPath, entry, loaded.config);
  if (!check.valid) return null;

  const sliceHash = hashText(sliceContent);
  const match = entry.slices.find(
    (s) =>
      s.sliceHash === sliceHash &&
      s.startLine <= startLine &&
      s.endLine >= endLine
  );
  if (!match) return null;

  const now = Date.now();
  match.lastHitAt = now;
  entry.lastHitAt = now;
  getMetrics(loaded.workspaceHash).hits++;
  return match;
}

export function listValidCachedSlicesForFile(
  relPath: string,
  options?: { bypassCache?: boolean }
): CachedSliceSummary[] {
  if (options?.bypassCache) return [];
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  if (!loaded.config.scope.sliceSummaries) return [];

  const entry = loaded.doc.files[relPath];
  if (!entry || entry.slices.length === 0) return [];

  const check = validateFileEntryAgainstDisk(relPath, entry, loaded.config);
  if (!check.valid) return [];

  return [...entry.slices].sort((a, b) => a.startLine - b.startLine);
}

export function upsertCachedSliceSummary(
  relPath: string,
  params: {
    startLine: number;
    endLine: number;
    sliceContent: string;
    summary: string;
    model: string;
    outline?: StoredFileOutline;
  }
): void {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  if (!loaded.writable || !loaded.config.scope.sliceSummaries) return;

  let absPath: string;
  let stat: fs.Stats;
  let fullRaw: string;
  try {
    absPath = resolveSafePath(relPath);
    stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > loaded.config.limits.maxFileSizeKb * 1024) return;
    fullRaw = fs.readFileSync(absPath, 'utf8');
  } catch {
    return;
  }

  const sha256 = hashText(fullRaw);
  const sliceHash = hashText(params.sliceContent);
  const now = Date.now();

  let entry = loaded.doc.files[relPath];
  if (!entry || entry.sha256 !== sha256) {
    entry = {
      path: relPath,
      sha256,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      totalLines: params.outline?.totalLines ?? fullRaw.split('\n').length,
      language:
        params.outline?.language ??
        (path.extname(relPath).replace(/^\./, '').toLowerCase() || 'text'),
      outline: loaded.config.scope.astOutlines ? params.outline : undefined,
      slices: [],
      updatedAt: now,
      lastHitAt: now,
    };
    loaded.doc.files[relPath] = entry;
  } else if (loaded.config.scope.astOutlines && params.outline && !entry.outline) {
    entry.outline = params.outline;
  }

  const existingIdx = entry.slices.findIndex(
    (s) => s.startLine === params.startLine && s.endLine === params.endLine
  );
  const newSlice: CachedSliceSummary = {
    startLine: params.startLine,
    endLine: params.endLine,
    sliceHash,
    summary: params.summary.trim().slice(0, 2200),
    model: params.model,
    updatedAt: now,
    lastHitAt: now,
  };
  if (existingIdx >= 0) {
    entry.slices[existingIdx] = newSlice;
  } else {
    entry.slices.push(newSlice);
  }
  entry.updatedAt = now;
  entry.lastHitAt = now;

  try {
    enforceLimitsAndSave(loaded.doc, loaded.config, loaded.resolvedDir, loaded.resolvedStoreFile);
  } catch {
    // ignore
  }
}

export function invalidateCachedFiles(relPaths: string[]): void {
  if (!relPaths || relPaths.length === 0) return;
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  let changed = false;

  for (const rawPath of relPaths) {
    const clean = rawPath.replace(/^\/+/, '');
    if (loaded.doc.files[clean]) {
      delete loaded.doc.files[clean];
      changed = true;
    }
  }

  if (changed && loaded.writable) {
    try {
      enforceLimitsAndSave(loaded.doc, loaded.config, loaded.resolvedDir, loaded.resolvedStoreFile);
    } catch {
      // ignore
    }
  }
}

export function recordTurnArtifact(record: TurnArtifactRecord): void {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  if (!loaded.writable || !loaded.config.scope.turnArtifacts) return;

  loaded.doc.turnLedger.push(record);
  if (loaded.doc.turnLedger.length > 40) {
    loaded.doc.turnLedger = loaded.doc.turnLedger.slice(-40);
  }

  try {
    enforceLimitsAndSave(loaded.doc, loaded.config, loaded.resolvedDir, loaded.resolvedStoreFile);
  } catch {
    // ignore
  }
}

export function getRecentTurnArtifacts(sessionId?: string, limit = 6): TurnArtifactRecord[] {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  const all = loaded.doc.turnLedger;
  if (!all.length) return [];

  const filtered = sessionId ? all.filter((r) => r.sessionId === sessionId) : all;
  const source = filtered.length > 0 ? filtered : all;
  return source.slice(-limit);
}

export function buildFreshWorkspaceDirectorySnapshot(maxEntries = 220): DirSnapshotEntry[] {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);
  const ignoreDirs = getActiveIgnoreDirs(WORKSPACE_ROOT);
  const results: DirSnapshotEntry[] = [];
  const queue: Array<{ abs: string; rel: string; depth: number }> = [
    { abs: WORKSPACE_ROOT, rel: '', depth: 0 },
  ];

  while (queue.length > 0 && results.length < maxEntries) {
    const curr = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(curr.abs, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (results.length >= maxEntries) break;
      if (ignoreDirs.has(entry.name) || entry.name.startsWith('.')) continue;

      const relPath = curr.rel ? `${curr.rel}/${entry.name}` : entry.name;
      const absPath = path.join(curr.abs, entry.name);

      if (entry.isDirectory()) {
        results.push({ path: `${relPath}/`, type: 'dir' });
        if (curr.depth < 3) {
          queue.push({ abs: absPath, rel: relPath, depth: curr.depth + 1 });
        }
      } else if (entry.isFile()) {
        let size: number | undefined;
        try {
          size = fs.statSync(absPath).size;
        } catch {
          size = undefined;
        }
        results.push({ path: relPath, type: 'file', size });
      }
    }
  }

  if (loaded.writable && loaded.config.scope.dirSnapshot) {
    loaded.doc.dirSnapshot = results;
    loaded.doc.dirSnapshotUpdatedAt = Date.now();
    try {
      enforceLimitsAndSave(loaded.doc, loaded.config, loaded.resolvedDir, loaded.resolvedStoreFile);
    } catch {
      // ignore
    }
  }

  return results;
}

export function checkPathsExistenceInWorkspace(
  candidatePaths: string[],
  snapshot?: DirSnapshotEntry[]
): PathExistenceCheckResult[] {
  const entries = snapshot ?? buildFreshWorkspaceDirectorySnapshot(240);
  const allEntryPaths = entries.map((e) => e.path.replace(/\/+$/, ''));

  return candidatePaths.map((raw) => {
    const clean = raw.trim().replace(/^\/+|\/+$/g, '');
    if (!clean) {
      return {
        queryPath: raw,
        exists: true,
        type: 'directory',
        nearestExistingParent: '.',
        similarEntries: [],
      };
    }

    let exists = false;
    let type: 'directory' | 'file' | 'missing' = 'missing';
    try {
      const abs = resolveSafePath(clean);
      if (fs.existsSync(abs)) {
        const stat = fs.statSync(abs);
        exists = true;
        type = stat.isDirectory() ? 'directory' : 'file';
      }
    } catch {
      exists = false;
    }

    let nearestExistingParent: string | null = null;
    if (!exists) {
      const parts = clean.split('/').filter(Boolean);
      for (let len = parts.length - 1; len >= 1; len--) {
        const parentRel = parts.slice(0, len).join('/');
        try {
          const absParent = resolveSafePath(parentRel);
          if (fs.existsSync(absParent) && fs.statSync(absParent).isDirectory()) {
            nearestExistingParent = parentRel + '/';
            break;
          }
        } catch {
          // ignore
        }
      }
    }

    const leafName = path.basename(clean).toLowerCase();
    const firstDir = clean.split('/')[0]?.toLowerCase() ?? '';
    const similarEntries = allEntryPaths
      .filter((p) => {
        const lp = p.toLowerCase();
        return (leafName && lp.includes(leafName)) || (firstDir && lp.startsWith(firstDir));
      })
      .slice(0, 12);

    return {
      queryPath: raw,
      exists,
      type,
      nearestExistingParent,
      similarEntries,
    };
  });
}

export function getStorageStatusSnapshot(workspaceRoot = WORKSPACE_ROOT): StorageStatusSnapshot {
  const loaded = loadStoreDocument(workspaceRoot);
  const metrics = getMetrics(loaded.workspaceHash);

  let totalBytes = 0;
  try {
    if (fs.existsSync(loaded.resolvedStoreFile)) {
      totalBytes = fs.statSync(loaded.resolvedStoreFile).size;
    }
  } catch {
    totalBytes = 0;
  }

  let sliceCount = 0;
  const files: StorageFileOverview[] = [];
  for (const [relPath, entry] of Object.entries(loaded.doc.files)) {
    const check = validateFileEntryAgainstDisk(relPath, entry, loaded.config);
    sliceCount += entry.slices.length;
    const approxBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    files.push({
      path: relPath,
      sha256Short: entry.sha256 ? entry.sha256.slice(0, 8) : '-',
      valid: check.valid,
      staleReason: check.staleReason,
      totalLines: entry.totalLines,
      symbolCount: entry.outline?.symbols.length ?? 0,
      sliceCount: entry.slices.length,
      approxBytes,
      updatedAt: entry.updatedAt,
      lastHitAt: entry.lastHitAt,
      slices: entry.slices.map((s) => ({
        startLine: s.startLine,
        endLine: s.endLine,
        summary: s.summary,
        model: s.model,
        updatedAt: s.updatedAt,
      })),
    });
  }

  files.sort((a, b) => b.lastHitAt - a.lastHitAt);

  return {
    workspaceRoot: path.resolve(workspaceRoot),
    workspaceHash: loaded.workspaceHash,
    config: loaded.config,
    isWorkspaceOverride: loaded.isWorkspaceOverride,
    resolvedDir: loaded.resolvedDir,
    resolvedStoreFile: loaded.resolvedStoreFile,
    writable: loaded.writable,
    error: loaded.error,
    totalBytes,
    fileCount: files.length,
    sliceCount,
    ledgerTurnCount: loaded.doc.turnLedger.length,
    dirSnapshotCount: loaded.doc.dirSnapshot.length,
    sessionHits: metrics.hits,
    sessionMisses: metrics.misses,
    lastUpdatedAt: loaded.doc.updatedAt,
    files,
  };
}

export function updateStorageConfig(params: {
  config: Partial<StorageConfig>;
  applyAsDefault?: boolean;
  migrateExisting?: boolean;
}): StorageStatusSnapshot {
  const prevLoaded = loadStoreDocument(WORKSPACE_ROOT);
  const prevStoreFile = prevLoaded.resolvedStoreFile;
  const prevDoc = prevLoaded.doc;

  const nextConfig = sanitizeStorageConfig({
    ...prevLoaded.config,
    ...params.config,
    scope: {
      ...prevLoaded.config.scope,
      ...(params.config.scope ?? {}),
    },
    limits: {
      ...prevLoaded.config.limits,
      ...(params.config.limits ?? {}),
    },
    ignoreDirs: params.config.ignoreDirs ?? prevLoaded.config.ignoreDirs,
  });

  const nextPaths = resolveStoragePaths(nextConfig, WORKSPACE_ROOT);
  if (nextPaths.configError) {
    throw new Error(nextPaths.configError);
  }
  const writeCheck = checkDirWritable(nextPaths.resolvedDir);
  if (!writeCheck.writable) {
    throw new Error(`存储目录不可写 (${nextPaths.resolvedDir})：${writeCheck.error}`);
  }

  const settings = readSettingsFile();
  const wsKey = path.resolve(WORKSPACE_ROOT);
  settings.workspaceOverrides[wsKey] = nextConfig;
  if (params.applyAsDefault) {
    settings.defaultConfig = nextConfig;
  }
  writeSettingsFile(settings);

  if (params.migrateExisting && prevStoreFile !== nextPaths.resolvedStoreFile) {
    try {
      enforceLimitsAndSave(prevDoc, nextConfig, nextPaths.resolvedDir, nextPaths.resolvedStoreFile);
      if (fs.existsSync(prevStoreFile)) {
        fs.rmSync(prevStoreFile, { force: true });
        storeMemoryCache.delete(prevStoreFile);
      }
    } catch {
      // ignore migration cleanup errors
    }
  } else {
    const newLoaded = loadStoreDocument(WORKSPACE_ROOT);
    enforceLimitsAndSave(
      newLoaded.doc,
      nextConfig,
      newLoaded.resolvedDir,
      newLoaded.resolvedStoreFile
    );
  }

  return getStorageStatusSnapshot(WORKSPACE_ROOT);
}

export function resetWorkspaceStorageConfig(): StorageStatusSnapshot {
  const settings = readSettingsFile();
  const wsKey = path.resolve(WORKSPACE_ROOT);
  delete settings.workspaceOverrides[wsKey];
  writeSettingsFile(settings);
  return getStorageStatusSnapshot(WORKSPACE_ROOT);
}

export function clearKnowledgeStore(
  mode: 'all' | 'expired' | 'file' = 'all',
  targetPath?: string
): StorageStatusSnapshot {
  const loaded = loadStoreDocument(WORKSPACE_ROOT);

  if (mode === 'all') {
    const empty = createEmptyDocument(WORKSPACE_ROOT, loaded.workspaceHash);
    storeMemoryCache.set(loaded.resolvedStoreFile, empty);
    try {
      if (fs.existsSync(loaded.resolvedStoreFile)) {
        fs.rmSync(loaded.resolvedStoreFile, { force: true });
      }
    } catch {
      // ignore
    }
    const metrics = getMetrics(loaded.workspaceHash);
    metrics.hits = 0;
    metrics.misses = 0;
    return getStorageStatusSnapshot(WORKSPACE_ROOT);
  }

  if (mode === 'file' && targetPath) {
    delete loaded.doc.files[targetPath];
  } else if (mode === 'expired') {
    for (const [relPath, entry] of Object.entries(loaded.doc.files)) {
      const check = validateFileEntryAgainstDisk(relPath, entry, loaded.config);
      if (!check.valid) {
        delete loaded.doc.files[relPath];
      }
    }
  }

  if (loaded.writable) {
    enforceLimitsAndSave(loaded.doc, loaded.config, loaded.resolvedDir, loaded.resolvedStoreFile);
  }
  return getStorageStatusSnapshot(WORKSPACE_ROOT);
}
