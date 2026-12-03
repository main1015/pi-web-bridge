import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  FolderCog,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import type {
  StorageConfig,
  StorageMode,
  StorageStatusSnapshot,
  StorageValidationMode,
} from '../types/pi';

interface StoragePanelProps {
  status: StorageStatusSnapshot | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onSaveConfig: (params: {
    config: Partial<StorageConfig>;
    applyAsDefault: boolean;
    migrateExisting: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onResetConfig: () => Promise<void>;
  onRebuildIndex: (targetPath?: string) => Promise<void>;
  onClearCache: (mode: 'all' | 'expired' | 'file', targetPath?: string) => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ts: number | null): string {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(
      d.getHours()
    ).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return '—';
  }
}

export function StoragePanel({
  status,
  loading,
  onRefresh,
  onSaveConfig,
  onResetConfig,
  onRebuildIndex,
  onClearCache,
}: StoragePanelProps) {
  const [draft, setDraft] = useState<StorageConfig | null>(null);
  const [ignoreInput, setIgnoreInput] = useState('');
  const [applyAsDefault, setApplyAsDefault] = useState(false);
  const [migrateExisting, setMigrateExisting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [fileQuery, setFileQuery] = useState('');
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [busyFile, setBusyFile] = useState<string | null>(null);

  useEffect(() => {
    if (!status) return;
    setDraft(status.config);
    setIgnoreInput(status.config.ignoreDirs.join(', '));
  }, [status]);

  const filteredFiles = useMemo(() => {
    if (!status) return [];
    const q = fileQuery.trim().toLowerCase();
    if (!q) return status.files;
    return status.files.filter((f) => f.path.toLowerCase().includes(q));
  }, [fileQuery, status]);

  const isDirty = useMemo(() => {
    if (!status || !draft) return false;
    const normalizedIgnore = ignoreInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const candidate: StorageConfig = {
      ...draft,
      ignoreDirs: normalizedIgnore,
    };
    return JSON.stringify(candidate) !== JSON.stringify(status.config);
  }, [draft, ignoreInput, status]);

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    setFeedback(null);
    const ignoreDirs = ignoreInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await onSaveConfig({
      config: { ...draft, ignoreDirs },
      applyAsDefault,
      migrateExisting,
    });
    setSaving(false);
    setFeedback(
      res.ok
        ? { ok: true, text: '存储配置已保存并生效' }
        : { ok: false, text: res.error || '保存失败' }
    );
  };

  const handleRebuildAll = async () => {
    setRebuilding(true);
    setFeedback(null);
    try {
      await onRebuildIndex();
      setFeedback({ ok: true, text: '工作区代码知识索引已更新' });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : '重建索引失败',
      });
    } finally {
      setRebuilding(false);
    }
  };

  const handleClear = async (mode: 'all' | 'expired') => {
    setClearing(true);
    setFeedback(null);
    try {
      await onClearCache(mode);
      setFeedback({
        ok: true,
        text: mode === 'all' ? '已清空当前工作区缓存' : '已清理过期或失效缓存条目',
      });
    } finally {
      setClearing(false);
    }
  };

  if (!status || !draft) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 text-xs text-slate-500 dark:text-slate-400">
        {loading ? (
          <span className="inline-flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>正在读取存储状态与配置...</span>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>加载存储状态</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-4 space-y-5">
      {/* Section 1: Storage Runtime Status & Quick Actions */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
            <Database className="w-4 h-4 text-slate-500" />
            <span>代码知识存储状态</span>
          </h3>
          <button
            type="button"
            disabled={loading}
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>

        {/* Metrics Grid */}
        <div className="grid grid-cols-2 gap-px bg-slate-200 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="bg-white dark:bg-slate-900/70 px-3 py-2">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">已存文件 / 摘要</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {status.fileCount} 文件 · {status.sliceCount} 段
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900/70 px-3 py-2">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">占用空间 / 账本</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {formatBytes(status.totalBytes)} · {status.ledgerTurnCount} 轮
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900/70 px-3 py-2">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">本次服务命中 / 未命中</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              <span className="text-emerald-700 dark:text-emerald-400">{status.sessionHits} 命中</span>
              {' / '}
              <span>{status.sessionMisses} 重读</span>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900/70 px-3 py-2">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">最近更新</div>
            <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
              {formatTime(status.lastUpdatedAt)}
            </div>
          </div>
        </div>

        {/* Resolved Path & Write Health */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900/50 px-3 py-2.5 space-y-1.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500 dark:text-slate-400">当前生效存储文件</span>
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                status.writable
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
              }`}
            >
              {status.writable ? (
                <>
                  <CheckCircle2 className="w-3 h-3" />
                  <span>可读写</span>
                </>
              ) : (
                <>
                  <AlertCircle className="w-3 h-3" />
                  <span>不可写</span>
                </>
              )}
            </span>
          </div>
          <div
            title={status.resolvedStoreFile}
            className="font-mono text-[11px] text-slate-700 dark:text-slate-300 break-all leading-relaxed"
          >
            {status.resolvedStoreFile}
          </div>
          {status.error && (
            <div className="text-[11px] text-red-600 dark:text-red-400">{status.error}</div>
          )}
        </div>

        {/* Action Strip */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={rebuilding}
            onClick={() => void handleRebuildAll()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
          >
            {rebuilding ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" />
            )}
            <span>重建索引</span>
          </button>

          <button
            type="button"
            disabled={clearing || status.fileCount === 0}
            onClick={() => void handleClear('expired')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            <Clock className="w-3.5 h-3.5" />
            <span>清理过期</span>
          </button>

          <button
            type="button"
            disabled={clearing || (status.fileCount === 0 && status.ledgerTurnCount === 0)}
            onClick={() => void handleClear('all')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>清空缓存</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs ${
              feedback.ok
                ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                : 'border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
            }`}
          >
            {feedback.ok ? (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </section>

      {/* Section 2: Configurable Storage Settings */}
      <section className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
            <FolderCog className="w-4 h-4 text-slate-500" />
            <span>可配置存储策略</span>
          </h3>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            {status.isWorkspaceOverride ? '当前工作区独立配置' : '继承全局默认配置'}
          </span>
        </div>

        {/* Storage Mode */}
        <div className="space-y-2">
          <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
            存储位置模式
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {(
              [
                { id: 'central', label: '集中索引库' },
                { id: 'workspace-local', label: '项目内目录' },
                { id: 'custom', label: '自定义路径' },
              ] as Array<{ id: StorageMode; label: string }>
            ).map((opt) => {
              const active = draft.storageMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDraft({ ...draft, storageMode: opt.id })}
                  className={`px-2 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                    active
                      ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {draft.storageMode === 'workspace-local' && (
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                项目内相对目录名（自动排除源码检索）
              </label>
              <input
                type="text"
                value={draft.workspaceSubdir}
                onChange={(e) => setDraft({ ...draft, workspaceSubdir: e.target.value })}
                placeholder=".pi-cache"
                className="w-full px-2.5 py-1.5 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-slate-400"
              />
            </div>
          )}

          {draft.storageMode === 'custom' && (
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                自定义本地存储根目录（支持 ~/ 或绝对路径）
              </label>
              <input
                type="text"
                value={draft.customDir}
                onChange={(e) => setDraft({ ...draft, customDir: e.target.value })}
                placeholder="例如：~/.cache/pi-web-knowledge"
                className="w-full px-2.5 py-1.5 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-slate-400"
              />
            </div>
          )}
        </div>

        {/* Scope Toggles */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
            持久化内容粒度
          </div>
          <div className="grid grid-cols-2 gap-1.5 text-xs">
            {(
              [
                { key: 'astOutlines', label: 'AST 符号大纲' },
                { key: 'sliceSummaries', label: '代码片段精读摘要' },
                { key: 'dirSnapshot', label: '工作区目录快照' },
                { key: 'turnArtifacts', label: '会话产物账本' },
              ] as const
            ).map((item) => (
              <label
                key={item.key}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50 text-slate-700 dark:text-slate-300 cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={draft.scope[item.key]}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      scope: { ...draft.scope, [item.key]: e.target.checked },
                    })
                  }
                  className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100"
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Validation Strategy */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
            失效校验策略
          </div>
          <select
            value={draft.validationMode}
            onChange={(e) =>
              setDraft({ ...draft, validationMode: e.target.value as StorageValidationMode })
            }
            className="w-full px-2.5 py-1.5 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-slate-400"
          >
            <option value="sha256">SHA-256 内容 Hash 自动失效（推荐）</option>
            <option value="mtime-size">仅修改时间 + 文件大小快速校验</option>
            <option value="manual">手动锁定（仅通过刷新或强制重读更新）</option>
          </select>
        </div>

        {/* Capacity Limits */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
            容量上限与保留周期
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                最大缓存文件数
              </label>
              <input
                type="number"
                min={10}
                max={5000}
                value={draft.limits.maxFiles}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    limits: { ...draft.limits, maxFiles: Number(e.target.value) || 200 },
                  })
                }
                className="w-full px-2.5 py-1 text-xs font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                单文件最大片段数
              </label>
              <input
                type="number"
                min={2}
                max={200}
                value={draft.limits.maxSlicesPerFile}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    limits: {
                      ...draft.limits,
                      maxSlicesPerFile: Number(e.target.value) || 24,
                    },
                  })
                }
                className="w-full px-2.5 py-1 text-xs font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                单文件扫描上限 (KB)
              </label>
              <input
                type="number"
                min={32}
                max={8192}
                value={draft.limits.maxFileSizeKb}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    limits: {
                      ...draft.limits,
                      maxFileSizeKb: Number(e.target.value) || 512,
                    },
                  })
                }
                className="w-full px-2.5 py-1 text-xs font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                总配额 (MB) / 有效期 (天)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={512}
                  value={draft.limits.maxTotalStorageMb}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      limits: {
                        ...draft.limits,
                        maxTotalStorageMb: Number(e.target.value) || 32,
                      },
                    })
                  }
                  className="w-1/2 px-2 py-1 text-xs font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  title="最大总空间 (MB)"
                />
                <input
                  type="number"
                  min={0}
                  max={3650}
                  value={draft.limits.ttlDays}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      limits: {
                        ...draft.limits,
                        ttlDays: Math.max(0, Number(e.target.value) || 0),
                      },
                    })
                  }
                  className="w-1/2 px-2 py-1 text-xs font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  title="保留天数 (0 表示永不过期)"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Ignore Dirs */}
        <div>
          <label className="block text-xs font-medium text-slate-800 dark:text-slate-200 mb-1">
            忽略目录（逗号分隔）
          </label>
          <textarea
            rows={2}
            value={ignoreInput}
            onChange={(e) => setIgnoreInput(e.target.value)}
            className="w-full px-2.5 py-1.5 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-slate-400"
          />
        </div>

        {/* Save options */}
        <div className="space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={migrateExisting}
              onChange={(e) => setMigrateExisting(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100"
            />
            <span>更换存储路径时自动迁移当前工作区已有索引与摘要</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={applyAsDefault}
              onChange={(e) => setApplyAsDefault(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100"
            />
            <span>同时设为所有新工作区的全局默认配置</span>
          </label>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving || !isDirty}
            onClick={() => void handleSave()}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 transition-colors whitespace-nowrap"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{isDirty ? '保存存储配置' : '配置已同步'}</span>
          </button>

          {status.isWorkspaceOverride && (
            <button
              type="button"
              onClick={async () => {
                setFeedback(null);
                await onResetConfig();
                setFeedback({ ok: true, text: '已恢复继承全局默认存储配置' });
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              <span>恢复默认</span>
            </button>
          )}
        </div>
      </section>

      {/* Section 3: Cached Files Browser */}
      <section className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            已存储文件明细
          </h3>
          <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {filteredFiles.length} / {status.files.length}
          </span>
        </div>

        {status.files.length > 0 && (
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
            <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <input
              type="text"
              value={fileQuery}
              onChange={(e) => setFileQuery(e.target.value)}
              placeholder="过滤已缓存文件路径..."
              className="flex-1 min-w-0 bg-transparent text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
            />
          </div>
        )}

        {status.files.length === 0 ? (
          <div className="border border-dashed border-slate-200 dark:border-slate-800 rounded-lg px-4 py-5 text-center space-y-2">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              当前工作区尚无已存储的代码 AST 或摘要记录。提问或点击「重建索引」后将自动持久化到此存储库。
            </p>
            <button
              type="button"
              disabled={rebuilding}
              onClick={() => void handleRebuildAll()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`w-3 h-3 ${rebuilding ? 'animate-spin' : ''}`} />
              <span>立即扫描建立索引</span>
            </button>
          </div>
        ) : filteredFiles.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500 dark:text-slate-400">
            未找到匹配「{fileQuery}」的已缓存文件
          </div>
        ) : (
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-200 dark:divide-slate-800 bg-white dark:bg-slate-900/50">
            {filteredFiles.map((file) => {
              const isExpanded = expandedFile === file.path;
              const isBusy = busyFile === file.path;
              return (
                <div key={file.path} className="text-xs">
                  <div className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-900/80">
                    <button
                      type="button"
                      onClick={() => setExpandedFile(isExpanded ? null : file.path)}
                      className="flex-1 flex items-center gap-1.5 min-w-0 text-left"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="font-mono text-slate-900 dark:text-slate-100 truncate">
                          {file.path}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          <span
                            className={
                              file.valid
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }
                          >
                            {file.valid ? '有效' : file.staleReason || '已失效'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{file.totalLines} 行</span>
                          <span aria-hidden="true">·</span>
                          <span>{file.symbolCount} 符号</span>
                          <span aria-hidden="true">·</span>
                          <span>{file.sliceCount} 摘要</span>
                          <span aria-hidden="true">·</span>
                          <span>#{file.sha256Short}</span>
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy}
                        title="重新索引该文件"
                        onClick={async () => {
                          setBusyFile(file.path);
                          try {
                            await onRebuildIndex(file.path);
                          } finally {
                            setBusyFile(null);
                          }
                        }}
                        className="p-1 rounded text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        title="删除该文件缓存"
                        onClick={async () => {
                          setBusyFile(file.path);
                          try {
                            await onClearCache('file', file.path);
                          } finally {
                            setBusyFile(null);
                          }
                        }}
                        className="p-1 rounded text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="px-3 pb-2.5 pt-1 pl-8 border-t border-slate-100 dark:border-slate-800/70 space-y-2 bg-slate-50/70 dark:bg-slate-950/40">
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        存储体积 {formatBytes(file.approxBytes)} · 上次命中 {formatTime(file.lastHitAt)}
                      </div>
                      {file.slices.length === 0 ? (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          仅已缓存 AST 符号大纲，尚未沉淀行段精读摘要。
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {file.slices.map((sl) => (
                            <div
                              key={`${sl.startLine}-${sl.endLine}`}
                              className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 space-y-1"
                            >
                              <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                <span className="font-semibold text-slate-700 dark:text-slate-300">
                                  L{sl.startLine}-{sl.endLine}
                                </span>
                                <span>{sl.model}</span>
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-3 leading-relaxed">
                                {sl.summary}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
