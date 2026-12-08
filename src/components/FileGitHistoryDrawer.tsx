import { useCallback, useEffect, useState } from 'react';
import {
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  History,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import type { GitCommitSummary, GitDiffFileEntry } from '../types/pi';

interface FileGitHistoryDrawerProps {
  filePath: string;
  activeCommitHash?: string;
  activeDiffMode?: 'working' | 'commit' | 'commit-vs-working';
  onClose: () => void;
  onOpenWorkingDiff: (file: GitDiffFileEntry) => void;
  onOpenCommitDiff: (
    commit: GitCommitSummary,
    filePath: string,
    mode: 'commit' | 'commit-vs-working'
  ) => void;
  onOpenFile: (path: string) => void;
}

function formatDateTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(
    d.getMinutes()
  ).padStart(2, '0')}`;
}

function getFileStatusLabel(status?: GitDiffFileEntry['status']) {
  if (status === 'added') return { text: 'A', cls: 'text-emerald-600 dark:text-emerald-400' };
  if (status === 'deleted') return { text: 'D', cls: 'text-rose-600 dark:text-rose-400' };
  if (status === 'renamed') return { text: 'R', cls: 'text-violet-600 dark:text-violet-400' };
  if (status === 'untracked') return { text: 'U', cls: 'text-amber-600 dark:text-amber-400' };
  return { text: 'M', cls: 'text-sky-600 dark:text-sky-400' };
}

export function FileGitHistoryDrawer({
  filePath,
  activeCommitHash,
  activeDiffMode,
  onClose,
  onOpenWorkingDiff,
  onOpenCommitDiff,
  onOpenFile,
}: FileGitHistoryDrawerProps) {
  const [loading, setLoading] = useState(true);
  const [isGitRepo, setIsGitRepo] = useState(true);
  const [workingEntry, setWorkingEntry] = useState<GitDiffFileEntry | null>(null);
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [statusRes, logRes] = await Promise.all([
        fetch('/api/git/status'),
        fetch(
          `/api/git/commits?${new URLSearchParams({
            path: filePath,
            limit: '30',
            skip: '0',
          }).toString()}`
        ),
      ]);
      if (!statusRes.ok || !logRes.ok) {
        setErrorMsg('无法加载该文件的 Git 历史');
        return;
      }
      const statusData = (await statusRes.json()) as {
        isGitRepo: boolean;
        workingChanges?: GitDiffFileEntry[];
      };
      const logData = (await logRes.json()) as {
        isGitRepo: boolean;
        commits: GitCommitSummary[];
        hasMore: boolean;
      };

      setIsGitRepo(Boolean(logData.isGitRepo));
      const matchedWorking =
        statusData.workingChanges?.find((item) => item.path === filePath) ?? null;
      setWorkingEntry(matchedWorking);
      setCommits(logData.commits ?? []);
      setHasMore(Boolean(logData.hasMore));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载 Git 历史失败');
    } finally {
      setLoading(false);
    }
  }, [filePath]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const res = await fetch(
        `/api/git/commits?${new URLSearchParams({
          path: filePath,
          limit: '30',
          skip: String(commits.length),
        }).toString()}`
      );
      if (res.ok) {
        const data = (await res.json()) as {
          commits: GitCommitSummary[];
          hasMore: boolean;
        };
        setCommits((prev) => [...prev, ...(data.commits ?? [])]);
        setHasMore(Boolean(data.hasMore));
      }
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <aside className="w-80 shrink-0 border-l border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-900/70 flex flex-col min-h-0">
      {/* Drawer Header */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
        <div className="flex items-center gap-1.5 min-w-0">
          <History className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300 shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              单文件 Git 历史
            </div>
            <div
              title={filePath}
              className="font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate"
            >
              {filePath}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            title="打开文件编辑器"
            onClick={() => onOpenFile(filePath)}
            className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <FileCode2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            title="刷新文件历史"
            onClick={() => void loadHistory()}
            className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            title="关闭文件历史"
            onClick={onClose}
            className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
        {loading && commits.length === 0 ? (
          <div className="flex items-center justify-center py-8 text-xs text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin mr-2" />
            <span>查询文件历史中...</span>
          </div>
        ) : !isGitRepo ? (
          <div className="p-4 text-center text-xs text-slate-500 dark:text-slate-400 space-y-1.5">
            <GitBranch className="w-6 h-6 mx-auto text-slate-300 dark:text-slate-700" />
            <p className="font-medium text-slate-700 dark:text-slate-300">
              当前工作区不是 Git 仓库
            </p>
            <p className="text-[11px] leading-relaxed">
              请在支持 Git 的仓库目录中使用单文件提交历史查看功能。
            </p>
          </div>
        ) : errorMsg ? (
          <div className="p-2.5 rounded border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
            {errorMsg}
          </div>
        ) : (
          <>
            {workingEntry && (
              <div
                className={`rounded-lg border p-2.5 space-y-1.5 transition-colors ${
                  activeDiffMode === 'working'
                    ? 'border-slate-900 dark:border-slate-100 bg-white dark:bg-slate-950'
                    : 'border-amber-200 dark:border-amber-900/70 bg-amber-50/60 dark:bg-amber-950/20'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-amber-800 dark:text-amber-300">
                    工作区未提交修改
                  </span>
                  <span className="font-mono text-[10px] tabular-nums text-amber-700 dark:text-amber-400">
                    {workingEntry.additions > 0 ? `+${workingEntry.additions}` : ''}
                    {workingEntry.additions > 0 && workingEntry.deletions > 0 ? ' / ' : ''}
                    {workingEntry.deletions > 0 ? `-${workingEntry.deletions}` : ''}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenWorkingDiff(workingEntry)}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-2 py-1 rounded border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-[11px] font-medium text-amber-900 dark:text-amber-200 hover:bg-amber-100/70 dark:hover:bg-amber-950/60 transition-colors"
                >
                  <GitCompareArrows className="w-3 h-3" />
                  <span>对比 HEAD 与工作区</span>
                </button>
              </div>
            )}

            {commits.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400 dark:text-slate-500">
                该文件暂无 Git 提交记录
              </div>
            ) : (
              commits.map((c) => {
                const isSelectedCommit =
                  activeCommitHash === c.hash && activeDiffMode === 'commit';
                const isSelectedVsWorking =
                  activeCommitHash === c.hash && activeDiffMode === 'commit-vs-working';
                const st = getFileStatusLabel(c.fileStatus);

                return (
                  <div
                    key={c.hash}
                    className={`rounded-lg border p-2.5 space-y-1.5 transition-colors ${
                      isSelectedCommit || isSelectedVsWorking
                        ? 'border-slate-900 dark:border-slate-100 bg-white dark:bg-slate-950 shadow-xs'
                        : 'border-slate-200 dark:border-slate-800 bg-white/85 dark:bg-slate-950/60 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onOpenCommitDiff(c, filePath, 'commit')}
                      className="w-full text-left space-y-1"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-1.5 min-w-0">
                          <GitCommitHorizontal className="w-3.5 h-3.5 mt-0.5 text-slate-400 shrink-0" />
                          <span className="text-xs font-medium text-slate-800 dark:text-slate-100 leading-snug">
                            {c.subject || '(无提交说明)'}
                          </span>
                        </div>
                        <span className={`font-mono text-[10px] font-semibold shrink-0 ${st.cls}`}>
                          {st.text}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <span className="text-slate-700 dark:text-slate-300">{c.shortHash}</span>
                        <span className="font-sans">{c.authorName}</span>
                        {(typeof c.additions === 'number' || typeof c.deletions === 'number') && (
                          <span>
                            <span className="text-emerald-600 dark:text-emerald-400">
                              +{c.additions ?? 0}
                            </span>{' '}
                            <span className="text-rose-600 dark:text-rose-400">
                              -{c.deletions ?? 0}
                            </span>
                          </span>
                        )}
                      </div>

                      <div className="pl-5 font-mono text-[10px] text-slate-400 dark:text-slate-500 tabular-nums">
                        {formatDateTime(c.timestamp)}
                      </div>

                      {c.oldFilePathAtCommit &&
                        c.filePathAtCommit &&
                        c.oldFilePathAtCommit !== c.filePathAtCommit && (
                          <div className="pl-5 font-mono text-[10px] text-violet-600 dark:text-violet-400 truncate">
                            {c.oldFilePathAtCommit} → {c.filePathAtCommit}
                          </div>
                        )}
                    </button>

                    <div className="flex items-center gap-1.5 pl-5 pt-0.5">
                      <button
                        type="button"
                        onClick={() => onOpenCommitDiff(c, filePath, 'commit')}
                        className={`px-2 py-0.5 rounded border text-[10px] font-medium transition-colors ${
                          isSelectedCommit
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950 border-slate-900 dark:border-slate-100'
                            : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        对比此提交前/后
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenCommitDiff(c, filePath, 'commit-vs-working')}
                        className={`px-2 py-0.5 rounded border text-[10px] font-medium transition-colors ${
                          isSelectedVsWorking
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950 border-slate-900 dark:border-slate-100'
                            : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        与当前对比
                      </button>
                    </div>
                  </div>
                );
              })
            )}

            {hasMore && (
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
                className="w-full py-1.5 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors"
              >
                {loadingMore ? '加载中...' : '加载更多记录'}
              </button>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
