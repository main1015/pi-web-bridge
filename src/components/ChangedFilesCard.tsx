import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitCompareArrows,
  RotateCcw,
} from 'lucide-react';
import type { CheckpointRecord, ToolCallEvent } from '../types/pi';

interface ChangedFilesCardProps {
  checkpoint?: CheckpointRecord;
  toolCalls?: ToolCallEvent[];
  isTurnStreaming?: boolean;
  rollingBack?: boolean;
  onOpenFile: (path: string) => void;
  onOpenDiff?: (checkpoint: CheckpointRecord, filePath?: string) => void;
  onRollbackAll?: (checkpointId: string) => void;
  onRollbackFile?: (checkpointId: string, filePath: string) => void;
}

interface NormalizedChangedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
}

function splitFilePath(fullPath: string): { baseName: string; dirName: string } {
  const normalized = fullPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { baseName: normalized, dirName: '' };
  return {
    baseName: normalized.slice(idx + 1),
    dirName: normalized.slice(0, idx),
  };
}

function getStatusBadge(status: NormalizedChangedFile['status']): {
  letter: string;
  title: string;
  className: string;
} {
  if (status === 'added') {
    return {
      letter: 'A',
      title: '新增文件',
      className: 'text-emerald-600 dark:text-emerald-400',
    };
  }
  if (status === 'deleted') {
    return {
      letter: 'D',
      title: '删除文件',
      className: 'text-rose-600 dark:text-rose-400',
    };
  }
  return {
    letter: 'M',
    title: '修改文件',
    className: 'text-sky-600 dark:text-sky-400',
  };
}

export function ChangedFilesCard({
  checkpoint,
  toolCalls,
  isTurnStreaming = false,
  rollingBack = false,
  onOpenFile,
  onOpenDiff,
  onRollbackAll,
  onRollbackFile,
}: ChangedFilesCardProps) {
  const [expanded, setExpanded] = useState(true);

  const files = useMemo<NormalizedChangedFile[]>(() => {
    if (checkpoint && checkpoint.changedFiles.length > 0) {
      return checkpoint.changedFiles.map((f) => ({
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      }));
    }

    if (!toolCalls || toolCalls.length === 0) return [];
    const byPath = new Map<string, NormalizedChangedFile>();

    for (const tc of toolCalls) {
      if (tc.status !== 'done') continue;
      if (tc.name !== 'write' && tc.name !== 'edit') continue;
      const relPath = typeof tc.args?.path === 'string' ? tc.args.path.trim() : '';
      if (!relPath) continue;

      let addCount = 0;
      let delCount = 0;
      if (Array.isArray(tc.diff) && tc.diff.length > 0) {
        for (const d of tc.diff) {
          if (d.type === 'add') addCount++;
          else if (d.type === 'remove') delCount++;
        }
      } else if (tc.name === 'write' && typeof tc.args?.content === 'string') {
        addCount = tc.args.content.split('\n').length;
      } else if (tc.name === 'edit') {
        if (typeof tc.args?.newText === 'string') {
          addCount = tc.args.newText.split('\n').length;
        }
        if (typeof tc.args?.oldText === 'string') {
          delCount = tc.args.oldText.split('\n').length;
        }
      }

      const prev = byPath.get(relPath);
      if (!prev) {
        byPath.set(relPath, {
          path: relPath,
          status: tc.name === 'write' ? 'added' : 'modified',
          additions: addCount,
          deletions: delCount,
        });
      } else {
        byPath.set(relPath, {
          path: relPath,
          status: 'modified',
          additions: prev.additions + addCount,
          deletions: prev.deletions + delCount,
        });
      }
    }

    return Array.from(byPath.values());
  }, [checkpoint, toolCalls]);

  if (files.length === 0) return null;

  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
  const isRolledBack = Boolean(checkpoint?.rolledBack);

  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-slate-100 dark:border-slate-800/80">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 min-w-0 font-mono text-[11px] text-slate-700 dark:text-slate-200 hover:text-slate-950 dark:hover:text-white transition-colors tabular-nums"
        >
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <GitCompareArrows
            className={`w-3.5 h-3.5 shrink-0 ${
              isRolledBack
                ? 'text-slate-400 dark:text-slate-500'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          />
          <span className="truncate">
            {isTurnStreaming && !checkpoint ? '已修改文件' : '本轮修改文件'} · {files.length} 个
            {isRolledBack ? '（已回滚）' : ''}
          </span>
          {(totalAdditions > 0 || totalDeletions > 0) && (
            <span className="flex items-center gap-1.5 ml-1 shrink-0">
              {totalAdditions > 0 && (
                <span className="text-emerald-600 dark:text-emerald-400">+{totalAdditions}</span>
              )}
              {totalDeletions > 0 && (
                <span className="text-rose-600 dark:text-rose-400">-{totalDeletions}</span>
              )}
            </span>
          )}
        </button>

        {checkpoint && (
          <div className="flex items-center gap-1.5 shrink-0">
            {onOpenDiff && (
              <button
                type="button"
                onClick={() => onOpenDiff(checkpoint)}
                className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-medium transition-colors"
              >
                Diff 审阅
              </button>
            )}
            {!isRolledBack && onRollbackAll && (
              <button
                type="button"
                disabled={rollingBack}
                onClick={() => onRollbackAll(checkpoint.id)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/70 text-[11px] font-medium transition-colors disabled:opacity-50"
              >
                <RotateCcw className="w-3 h-3" />
                <span>一键回滚</span>
              </button>
            )}
          </div>
        )}
      </div>

      {expanded && (
        <div className="divide-y divide-slate-100 dark:divide-slate-800/70 max-h-56 overflow-y-auto">
          {files.map((file) => {
            const badge = getStatusBadge(file.status);
            const { baseName, dirName } = splitFilePath(file.path);
            const primaryAction = () => {
              if (checkpoint && onOpenDiff) {
                onOpenDiff(checkpoint, file.path);
              } else if (file.status !== 'deleted') {
                onOpenFile(file.path);
              }
            };

            return (
              <div
                key={file.path}
                className="group flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-800/45 transition-colors"
              >
                <button
                  type="button"
                  onClick={primaryAction}
                  title={
                    checkpoint && onOpenDiff
                      ? `${file.path} · 点击查看 Diff`
                      : `${file.path} · 点击打开文件`
                  }
                  className="flex items-center gap-2 min-w-0 flex-1 text-left"
                >
                  <span
                    title={badge.title}
                    className={`font-mono text-[11px] font-semibold w-3.5 text-center shrink-0 ${badge.className}`}
                  >
                    {badge.letter}
                  </span>
                  <span
                    className={`font-mono text-[12px] font-medium truncate ${
                      file.status === 'deleted' || isRolledBack
                        ? 'line-through text-slate-400 dark:text-slate-500'
                        : 'text-slate-800 dark:text-slate-100 group-hover:underline'
                    }`}
                  >
                    {baseName}
                  </span>
                  {dirName && (
                    <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500 truncate">
                      {dirName}
                    </span>
                  )}
                </button>

                <div className="flex items-center gap-2 shrink-0">
                  {(file.additions > 0 || file.deletions > 0) && (
                    <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums">
                      {file.additions > 0 && (
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{file.additions}
                        </span>
                      )}
                      {file.deletions > 0 && (
                        <span className="text-rose-600 dark:text-rose-400">
                          -{file.deletions}
                        </span>
                      )}
                    </span>
                  )}

                  {file.status !== 'deleted' && (
                    <button
                      type="button"
                      onClick={() => onOpenFile(file.path)}
                      title={`在编辑器中打开 ${file.path}`}
                      className="p-1 rounded text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-700/60 transition-colors"
                    >
                      <FileCode2 className="w-3.5 h-3.5" />
                    </button>
                  )}

                  {checkpoint && !isRolledBack && onRollbackFile && files.length > 1 && (
                    <button
                      type="button"
                      disabled={rollingBack}
                      onClick={() => onRollbackFile(checkpoint.id, file.path)}
                      title={`仅回滚 ${file.path}`}
                      className="p-1 rounded text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/50 transition-colors disabled:opacity-40"
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
