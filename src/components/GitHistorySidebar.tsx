import { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  History,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type {
  GitCommitDetail,
  GitCommitSummary,
  GitDiffFileEntry,
  GitStatusSnapshot,
} from '../types/pi';

interface GitHistorySidebarProps {
  workspaceRoot: string;
  refreshTrigger: number;
  activeDiffPath?: string;
  activeDiffCommitHash?: string;
  onOpenWorkingDiff: (file: GitDiffFileEntry) => void;
  onOpenCommitFileDiff: (commit: GitCommitDetail, file: GitDiffFileEntry) => void;
  onOpenFile: (path: string) => void;
  onOpenFileHistory: (path: string) => void;
}

function formatGitRelativeTime(ts: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays} 天前`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

function formatFullDateTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(
    d.getMinutes()
  ).padStart(2, '0')}`;
}

function getStatusMeta(status: GitDiffFileEntry['status']): {
  letter: string;
  className: string;
  title: string;
} {
  switch (status) {
    case 'added':
      return {
        letter: 'A',
        className: 'text-emerald-600 dark:text-emerald-400',
        title: '新增',
      };
    case 'deleted':
      return {
        letter: 'D',
        className: 'text-rose-600 dark:text-rose-400',
        title: '删除',
      };
    case 'renamed':
      return {
        letter: 'R',
        className: 'text-violet-600 dark:text-violet-400',
        title: '重命名',
      };
    case 'untracked':
      return {
        letter: 'U',
        className: 'text-amber-600 dark:text-amber-400',
        title: '未追踪',
      };
    default:
      return {
        letter: 'M',
        className: 'text-sky-600 dark:text-sky-400',
        title: '修改',
      };
  }
}

function splitPathName(fullPath: string): { base: string; dir: string } {
  const norm = fullPath.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  if (idx === -1) return { base: norm, dir: '' };
  return { base: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

export function GitHistorySidebar({
  workspaceRoot,
  refreshTrigger,
  activeDiffPath,
  activeDiffCommitHash,
  onOpenWorkingDiff,
  onOpenCommitFileDiff,
  onOpenFile,
  onOpenFileHistory,
}: GitHistorySidebarProps) {
  const [loading, setLoading] = useState(true);
  const [statusSnapshot, setStatusSnapshot] = useState<GitStatusSnapshot | null>(null);
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [searchText, setSearchText] = useState('');
  const [activeSearch, setActiveSearch] = useState('');

  const [workingOpen, setWorkingOpen] = useState(true);
  const [expandedCommitHash, setExpandedCommitHash] = useState<string | null>(null);
  const [commitDetails, setCommitDetails] = useState<Record<string, GitCommitDetail>>({});
  const [loadingCommitHash, setLoadingCommitHash] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadInitialGitData = useCallback(
    async (searchQuery: string) => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const params = new URLSearchParams({ limit: '30', skip: '0' });
        if (searchQuery.trim()) {
          params.set('search', searchQuery.trim());
        }
        const [stRes, logRes] = await Promise.all([
          fetch('/api/git/status'),
          fetch(`/api/git/commits?${params.toString()}`),
        ]);
        if (!stRes.ok || !logRes.ok) {
          setErrorMsg('读取 Git 仓库记录失败');
          return;
        }
        const stData = (await stRes.json()) as GitStatusSnapshot;
        const logData = (await logRes.json()) as {
          isGitRepo: boolean;
          commits: GitCommitSummary[];
          hasMore: boolean;
        };
        setStatusSnapshot(stData);
        setCommits(logData.commits ?? []);
        setHasMore(Boolean(logData.hasMore));
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : '读取 Git 数据失败');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    setExpandedCommitHash(null);
    setCommitDetails({});
    void loadInitialGitData(activeSearch);
  }, [workspaceRoot, refreshTrigger, activeSearch, loadInitialGitData]);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({
        limit: '30',
        skip: String(commits.length),
      });
      if (activeSearch.trim()) {
        params.set('search', activeSearch.trim());
      }
      const res = await fetch(`/api/git/commits?${params.toString()}`);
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

  const handleToggleCommit = async (hash: string) => {
    if (expandedCommitHash === hash) {
      setExpandedCommitHash(null);
      return;
    }
    setExpandedCommitHash(hash);
    if (commitDetails[hash]) return;

    setLoadingCommitHash(hash);
    try {
      const res = await fetch(`/api/git/commit/${encodeURIComponent(hash)}`);
      if (res.ok) {
        const data = (await res.json()) as { commit: GitCommitDetail };
        if (data.commit) {
          setCommitDetails((prev) => ({ ...prev, [hash]: data.commit }));
        }
      }
    } finally {
      setLoadingCommitHash((curr) => (curr === hash ? null : curr));
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setActiveSearch(searchText.trim());
  };

  if (loading && !statusSnapshot) {
    return (
      <div className="flex-1 flex items-center justify-center p-4 text-xs text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin mr-2" />
        <span>正在加载 Git 历史...</span>
      </div>
    );
  }

  if (statusSnapshot && !statusSnapshot.isGitRepo) {
    return (
      <div className="flex-1 flex flex-col min-h-0 p-3">
        <div className="flex items-center justify-between mb-3 px-1">
          <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">
            Git 修改记录
          </span>
          <button
            type="button"
            title="刷新 Git 状态"
            onClick={() => void loadInitialGitData(activeSearch)}
            className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center text-center px-3 py-6 rounded-lg border border-dashed border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-950/40">
          <GitBranch className="w-7 h-7 text-slate-300 dark:text-slate-700 mb-2" />
          <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
            当前工作区不是 Git 仓库
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            切换到包含 `.git` 的项目目录后，即可在此查看工作区变更与完整提交历史。
          </p>
        </div>
      </div>
    );
  }

  const workingChanges = statusSnapshot?.workingChanges ?? [];

  return (
    <div className="flex-1 flex flex-col min-h-0 p-3">
      {/* Header & Branch */}
      <div className="flex items-center justify-between gap-2 mb-2 px-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <GitBranch className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
          <span className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
            {statusSnapshot?.branch || 'HEAD'}
          </span>
          {((statusSnapshot?.ahead ?? 0) > 0 || (statusSnapshot?.behind ?? 0) > 0) && (
            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
              {statusSnapshot?.ahead ? `↑${statusSnapshot.ahead}` : ''}
              {statusSnapshot?.behind ? `↓${statusSnapshot.behind}` : ''}
            </span>
          )}
        </div>
        <button
          type="button"
          title="刷新 Git 记录"
          onClick={() => void loadInitialGitData(activeSearch)}
          className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Commit Filter Input */}
      <form onSubmit={handleSearchSubmit} className="mb-2.5">
        <div className="flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 focus-within:border-slate-400 dark:focus-within:border-slate-500">
          <Search className="w-3 h-3 text-slate-400 shrink-0" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="筛选提交消息或关键词..."
            className="flex-1 min-w-0 bg-transparent text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
          />
          {(searchText || activeSearch) && (
            <button
              type="button"
              title="清除筛选"
              onClick={() => {
                setSearchText('');
                setActiveSearch('');
              }}
              className="p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </form>

      {errorMsg && (
        <div className="mb-2 px-2 py-1.5 rounded border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-[11px] text-red-700 dark:text-red-300">
          {errorMsg}
        </div>
      )}

      <div className="flex-1 overflow-y-auto space-y-3 pr-0.5">
        {/* Section 1: Working Tree Uncommitted Changes */}
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-950/60 overflow-hidden">
          <button
            type="button"
            onClick={() => setWorkingOpen((v) => !v)}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-900/70 transition-colors"
          >
            <span className="flex items-center gap-1.5 min-w-0">
              {workingOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
              <span className="truncate">工作区未提交修改</span>
            </span>
            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
              {workingChanges.length}
            </span>
          </button>

          {workingOpen && (
            <div className="border-t border-slate-100 dark:border-slate-800/80 divide-y divide-slate-100 dark:divide-slate-800/60">
              {workingChanges.length === 0 ? (
                <div className="px-2.5 py-2 text-[11px] text-slate-400 dark:text-slate-500">
                  工作区干净，暂无未提交改动
                </div>
              ) : (
                workingChanges.map((file) => {
                  const st = getStatusMeta(file.status);
                  const { base, dir } = splitPathName(file.path);
                  const isSelected = !activeDiffCommitHash && activeDiffPath === file.path;

                  return (
                    <div
                      key={file.path}
                      className={`group flex items-center justify-between gap-1.5 px-2 py-1.5 text-xs transition-colors ${
                        isSelected
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                          : 'hover:bg-slate-100/80 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onOpenWorkingDiff(file)}
                        title={`${file.path} · 点击对比 HEAD Diff`}
                        className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                      >
                        <span
                          title={st.title}
                          className={`font-mono text-[11px] font-semibold w-3 text-center shrink-0 ${
                            isSelected ? '' : st.className
                          }`}
                        >
                          {st.letter}
                        </span>
                        <span className="font-mono text-[11px] truncate">{base}</span>
                        {dir && (
                          <span
                            className={`font-mono text-[10px] truncate ${
                              isSelected ? 'opacity-70' : 'text-slate-400 dark:text-slate-500'
                            }`}
                          >
                            {dir}
                          </span>
                        )}
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        {(file.additions > 0 || file.deletions > 0) && (
                          <span className="font-mono text-[10px] tabular-nums opacity-85">
                            {file.additions > 0 ? `+${file.additions}` : ''}
                            {file.additions > 0 && file.deletions > 0 ? '/' : ''}
                            {file.deletions > 0 ? `-${file.deletions}` : ''}
                          </span>
                        )}
                        <button
                          type="button"
                          title="查看此文件 Git 提交历史"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenFileHistory(file.path);
                          }}
                          className="hidden group-hover:block p-0.5 rounded hover:bg-slate-200/80 dark:hover:bg-slate-700"
                        >
                          <History className="w-3 h-3" />
                        </button>
                        {file.status !== 'deleted' && (
                          <button
                            type="button"
                            title="在编辑器中打开"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenFile(file.path);
                            }}
                            className="hidden group-hover:block p-0.5 rounded hover:bg-slate-200/80 dark:hover:bg-slate-700"
                          >
                            <FileCode2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* Section 2: Repository Commit History */}
        <div>
          <div className="flex items-center justify-between px-1 mb-1.5">
            <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
              整体提交历史
            </span>
            {activeSearch && (
              <span className="text-[10px] font-mono text-slate-400 truncate max-w-[120px]">
                筛选: {activeSearch}
              </span>
            )}
          </div>

          {commits.length === 0 ? (
            <div className="px-2 py-4 text-center text-xs text-slate-400 dark:text-slate-500">
              {activeSearch ? '没有匹配的提交记录' : '暂无提交历史'}
            </div>
          ) : (
            <div className="space-y-1">
              {commits.map((c) => {
                const isExpanded = expandedCommitHash === c.hash;
                const detail = commitDetails[c.hash];
                const isLoadingDetail = loadingCommitHash === c.hash;

                return (
                  <div
                    key={c.hash}
                    className={`rounded-lg border transition-colors ${
                      isExpanded
                        ? 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950'
                        : 'border-slate-200/80 dark:border-slate-800/80 bg-white/70 dark:bg-slate-950/40 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void handleToggleCommit(c.hash)}
                      className="w-full text-left px-2.5 py-2 space-y-1"
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <div className="flex items-start gap-1.5 min-w-0">
                          <GitCommitHorizontal className="w-3.5 h-3.5 mt-0.5 text-slate-400 shrink-0" />
                          <span className="text-xs font-medium text-slate-800 dark:text-slate-100 line-clamp-2 leading-snug">
                            {c.subject || '(无提交说明)'}
                          </span>
                        </div>
                        {isExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        <span className="text-slate-700 dark:text-slate-300">{c.shortHash}</span>
                        <span className="font-sans truncate max-w-[90px]">{c.authorName}</span>
                        <span title={formatFullDateTime(c.timestamp)}>
                          {formatGitRelativeTime(c.timestamp)}
                        </span>
                      </div>

                      {c.refs.length > 0 && (
                        <div className="flex flex-wrap gap-1 pl-5 pt-0.5">
                          {c.refs.slice(0, 3).map((refName) => (
                            <span
                              key={refName}
                              className="px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 font-mono text-[10px] text-slate-700 dark:text-slate-300 truncate max-w-[160px]"
                            >
                              {refName}
                            </span>
                          ))}
                        </div>
                      )}
                    </button>

                    {isExpanded && (
                      <div className="border-t border-slate-100 dark:border-slate-800/80 px-2 py-2 space-y-2 bg-slate-50/70 dark:bg-slate-900/40">
                        {isLoadingDetail && !detail ? (
                          <div className="flex items-center justify-center py-3 text-[11px] text-slate-500">
                            <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                            <span>加载提交改动文件...</span>
                          </div>
                        ) : detail ? (
                          <>
                            {detail.body && (
                              <div className="px-1.5 py-1 rounded bg-white dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300 whitespace-pre-wrap leading-relaxed max-h-28 overflow-y-auto">
                                {detail.body}
                              </div>
                            )}

                            <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 px-1 tabular-nums">
                              本次共改动 {detail.files.length} 个文件
                            </div>

                            <div className="space-y-0.5 max-h-60 overflow-y-auto">
                              {detail.files.map((f) => {
                                const st = getStatusMeta(f.status);
                                const { base, dir } = splitPathName(f.path);
                                const selected =
                                  activeDiffCommitHash === detail.hash && activeDiffPath === f.path;
                                return (
                                  <div
                                    key={`${detail.hash}:${f.path}`}
                                    className={`group flex items-center justify-between gap-1.5 px-1.5 py-1 rounded text-xs transition-colors ${
                                      selected
                                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                                        : 'hover:bg-white dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                                    }`}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => onOpenCommitFileDiff(detail, f)}
                                      title={`${f.path} · 点击查看本次提交 Diff`}
                                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                                    >
                                      <span
                                        className={`font-mono text-[10px] font-semibold w-3 text-center shrink-0 ${
                                          selected ? '' : st.className
                                        }`}
                                      >
                                        {st.letter}
                                      </span>
                                      <span className="font-mono text-[11px] truncate">{base}</span>
                                      {dir && (
                                        <span
                                          className={`font-mono text-[10px] truncate ${
                                            selected
                                              ? 'opacity-70'
                                              : 'text-slate-400 dark:text-slate-500'
                                          }`}
                                        >
                                          {dir}
                                        </span>
                                      )}
                                    </button>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <span className="font-mono text-[10px] tabular-nums opacity-80">
                                        {f.additions > 0 ? `+${f.additions}` : ''}
                                        {f.additions > 0 && f.deletions > 0 ? '/' : ''}
                                        {f.deletions > 0 ? `-${f.deletions}` : ''}
                                      </span>
                                      <button
                                        type="button"
                                        title="查看此文件完整 Git 历史"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onOpenFileHistory(f.path);
                                        }}
                                        className="hidden group-hover:block p-0.5 rounded hover:bg-slate-200/80 dark:hover:bg-slate-700"
                                      >
                                        <History className="w-3 h-3" />
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </>
                        ) : (
                          <div className="text-[11px] text-slate-400 px-1 py-1">无法加载提交详情</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {hasMore && (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                  className="w-full py-1.5 mt-1 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors"
                >
                  {loadingMore ? '加载中...' : '加载更多提交'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
