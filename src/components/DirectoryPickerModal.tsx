import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowUp,
  Check,
  Folder,
  FolderOpen,
  History,
  Home,
  Loader2,
  RotateCcw,
  X,
} from 'lucide-react';
import type { WorkspaceBrowseResult } from '../types/pi';

interface DirectoryPickerModalProps {
  open: boolean;
  currentWorkspaceRoot: string;
  recentWorkspaces: string[];
  onClose: () => void;
  onSelectWorkspace: (dirPath: string) => Promise<string | null>;
}

export function DirectoryPickerModal({
  open,
  currentWorkspaceRoot,
  recentWorkspaces,
  onClose,
  onSelectWorkspace,
}: DirectoryPickerModalProps) {
  const [browseData, setBrowseData] = useState<WorkspaceBrowseResult | null>(null);
  const [pathInput, setPathInput] = useState(currentWorkspaceRoot);
  const [loading, setLoading] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDir = useCallback(async (dir?: string) => {
    setLoading(true);
    setError(null);
    try {
      const q = dir ? `?dir=${encodeURIComponent(dir)}` : '';
      const res = await fetch(`/api/workspace/browse${q}`);
      const data = (await res.json()) as WorkspaceBrowseResult & { error?: string };
      if (!res.ok) {
        setError(data.error || '无法读取该目录');
        return;
      }
      setBrowseData(data);
      setPathInput(data.currentDir);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取目录失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setError(null);
      void loadDir(currentWorkspaceRoot || undefined);
    }
  }, [open, currentWorkspaceRoot, loadDir]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleConfirmPath = async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed || selecting) return;
    setSelecting(true);
    setError(null);
    try {
      const errMsg = await onSelectWorkspace(trimmed);
      if (errMsg) {
        setError(errMsg);
      } else {
        onClose();
      }
    } finally {
      setSelecting(false);
    }
  };

  const handlePathFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pathInput.trim()) return;
    void loadDir(pathInput.trim());
  };

  const otherRecent = recentWorkspaces.filter((d) => d && d !== currentWorkspaceRoot);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/45 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="选择本地工作区目录"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 shadow-xl flex flex-col max-h-[82vh] overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              选择本地工作区目录
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              切换后，文件树、Web 终端及 Pi Agent 都将在该目录内执行，不会修改原有文件。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭目录选择器"
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Direct Path Input + Quick Navigation */}
        <div className="p-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 space-y-2.5">
          <form onSubmit={handlePathFormSubmit} className="flex items-center gap-2">
            <input
              type="text"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              placeholder="输入本地目录路径（支持 ~，例如 ~/projects/my-app）"
              className="flex-1 min-w-0 px-3 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
            />
            <button
              type="submit"
              disabled={loading || !pathInput.trim()}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              前往目录
            </button>
            <button
              type="button"
              disabled={selecting || !pathInput.trim()}
              onClick={() => void handleConfirmPath(pathInput)}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              直接打开
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!browseData?.parentDir || loading}
              onClick={() => browseData?.parentDir && void loadDir(browseData.parentDir)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors"
            >
              <ArrowUp className="w-3 h-3" />
              <span>上级目录</span>
            </button>
            <button
              type="button"
              disabled={!browseData?.homeDir || loading}
              onClick={() => browseData?.homeDir && void loadDir(browseData.homeDir)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors"
            >
              <Home className="w-3 h-3" />
              <span>主目录 (~)</span>
            </button>
            {browseData?.defaultWorkspaceRoot && (
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadDir(browseData.defaultWorkspaceRoot)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors"
              >
                <RotateCcw className="w-3 h-3" />
                <span>默认沙盒</span>
              </button>
            )}
          </div>
        </div>

        {/* Error Alert */}
        {error && (
          <div className="mx-3.5 mt-3 flex items-start gap-2 p-2.5 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="break-all">{error}</span>
          </div>
        )}

        {/* Recent Workspaces */}
        {otherRecent.length > 0 && (
          <div className="px-3.5 pt-3 pb-1">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1.5">
              <History className="w-3 h-3" />
              <span>最近打开的目录</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {otherRecent.slice(0, 5).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  onClick={() => void handleConfirmPath(dir)}
                  title={dir}
                  className="max-w-full px-2.5 py-1 text-[11px] font-mono rounded-md border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 truncate transition-colors"
                >
                  {dir}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Directory List */}
        <div className="flex-1 min-h-[220px] overflow-y-auto p-3.5 space-y-1">
          {browseData && (
            <div className="flex items-center justify-between gap-2 pb-2 mb-1 border-b border-slate-100 dark:border-slate-800/80 text-xs">
              <div className="flex items-center gap-1.5 min-w-0 font-mono text-slate-700 dark:text-slate-300">
                <FolderOpen className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <span className="truncate">{browseData.currentDir}</span>
              </div>
              <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                {browseData.entries.length} 个子目录
              </span>
            </div>
          )}

          {loading ? (
            <div className="py-12 flex items-center justify-center text-xs text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin mr-2" />
              <span>正在读取本地目录...</span>
            </div>
          ) : browseData && browseData.entries.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              当前目录下没有子文件夹，可直接点击下方按钮选择此目录。
            </div>
          ) : (
            browseData?.entries.map((entry) => {
              const isHidden = entry.name.startsWith('.');
              return (
                <div
                  key={entry.path}
                  className="group flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => void loadDir(entry.path)}
                    onDoubleClick={() => void handleConfirmPath(entry.path)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left text-xs"
                  >
                    <Folder
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isHidden
                          ? 'text-slate-400 dark:text-slate-600'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    />
                    <span
                      className={`font-mono truncate ${
                        isHidden
                          ? 'text-slate-500 dark:text-slate-500'
                          : 'text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      {entry.name}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={selecting}
                    onClick={() => void handleConfirmPath(entry.path)}
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 px-2 py-0.5 text-[11px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-900 hover:text-white dark:hover:bg-slate-100 dark:hover:text-slate-950 transition-all shrink-0"
                  >
                    设为工作区
                  </button>
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40">
          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
            当前浏览：{browseData?.currentDir || pathInput}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              取消
            </button>
            <button
              type="button"
              disabled={selecting || !(browseData?.currentDir || pathInput.trim())}
              onClick={() => void handleConfirmPath(browseData?.currentDir || pathInput)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              {selecting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Check className="w-3.5 h-3.5" />
              )}
              <span>选择当前目录</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
