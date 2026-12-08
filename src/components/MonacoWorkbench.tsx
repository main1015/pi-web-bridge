import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import { DiffEditor, Editor, loader, type Monaco } from '@monaco-editor/react';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import {
  AtSign,
  Check,
  Columns2,
  FileCode2,
  GitCommitHorizontal,
  GitCompareArrows,
  History,
  Loader2,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { FileGitHistoryDrawer } from './FileGitHistoryDrawer';
import type {
  CheckpointRecord,
  DiffReviewState,
  EditorTab,
  GitCommitSummary,
  GitDiffFileEntry,
} from '../types/pi';

if (typeof window !== 'undefined') {
  const globalWithMonaco = window as unknown as {
    MonacoEnvironment?: {
      getWorker: (_moduleId: string, label: string) => Worker;
    };
  };
  if (!globalWithMonaco.MonacoEnvironment) {
    globalWithMonaco.MonacoEnvironment = {
      getWorker(_moduleId: string, label: string) {
        if (label === 'json') return new jsonWorker();
        if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
        if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
        if (label === 'typescript' || label === 'javascript') return new tsWorker();
        return new editorWorker();
      },
    };
  }
  loader.config({ monaco });
}

export function detectMonacoLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'py':
      return 'python';
    case 'json':
      return 'json';
    case 'md':
    case 'markdown':
      return 'markdown';
    case 'css':
    case 'scss':
      return 'css';
    case 'html':
    case 'htm':
      return 'html';
    case 'sh':
    case 'bash':
    case 'zsh':
      return 'shell';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'sql':
      return 'sql';
    case 'go':
      return 'go';
    case 'rs':
      return 'rust';
    case 'java':
      return 'java';
    case 'c':
    case 'cpp':
    case 'cc':
    case 'h':
    case 'hpp':
      return 'cpp';
    default:
      return 'plaintext';
  }
}

function registerPiThemes(m: Monaco) {
  m.editor.defineTheme('pi-light', {
    base: 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#ffffff',
      'editor.lineHighlightBackground': '#f8fafc',
      'editorLineNumber.foreground': '#94a3b8',
      'editorLineNumber.activeForeground': '#0f172a',
      'editor.selectionBackground': '#cbd5e180',
      'editorGutter.background': '#ffffff',
    },
  });
  m.editor.defineTheme('pi-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#020617',
      'editor.lineHighlightBackground': '#0f172a',
      'editorLineNumber.foreground': '#475569',
      'editorLineNumber.activeForeground': '#e2e8f0',
      'editor.selectionBackground': '#33415590',
      'editorGutter.background': '#020617',
    },
  });
}

interface MonacoWorkbenchProps {
  tabs: EditorTab[];
  activeTabPath: string | null;
  isDark: boolean;
  diffReview: DiffReviewState | null;
  activeCheckpoint: CheckpointRecord | null;
  rollingBack: boolean;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onCloseOtherTabs: (keepPath: string) => void;
  onChangeTabContent: (path: string, value: string) => void;
  onSaveTab: (path: string) => Promise<void>;
  onAttachFile: (path: string) => void;
  onReferenceSelection: (
    path: string,
    startLine: number,
    endLine: number,
    snippet: string
  ) => void;
  onOpenQuickOpen: () => void;
  onToggleTerminal: () => void;
  onCloseDiffReview: () => void;
  onSelectDiffFile: (checkpoint: CheckpointRecord, filePath: string) => void;
  onSelectGitDiffFile: (file: GitDiffFileEntry) => void;
  onOpenFileFromDiff: (path: string) => void;
  onRollbackFile: (checkpointId: string, filePath: string) => Promise<void>;
  onRollbackAll: (checkpointId: string) => Promise<void>;
  fileHistoryPath: string | null;
  onOpenFileHistory: (path: string) => void;
  onCloseFileHistory: () => void;
  onOpenWorkingDiff: (file: GitDiffFileEntry) => void;
  onOpenFileCommitDiff: (
    commit: GitCommitSummary,
    filePath: string,
    mode: 'commit' | 'commit-vs-working'
  ) => void;
}

export function MonacoWorkbench({
  tabs,
  activeTabPath,
  isDark,
  diffReview,
  activeCheckpoint,
  rollingBack,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onChangeTabContent,
  onSaveTab,
  onAttachFile,
  onReferenceSelection,
  onOpenQuickOpen,
  onToggleTerminal,
  onCloseDiffReview,
  onSelectDiffFile,
  onSelectGitDiffFile,
  onOpenFileFromDiff,
  onRollbackFile,
  onRollbackAll,
  fileHistoryPath,
  onOpenFileHistory,
  onCloseFileHistory,
  onOpenWorkingDiff,
  onOpenFileCommitDiff,
}: MonacoWorkbenchProps) {
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const activeTabPathRef = useRef<string | null>(activeTabPath);
  const onSaveTabRef = useRef(onSaveTab);

  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [selectionInfo, setSelectionInfo] = useState<{
    startLine: number;
    endLine: number;
    text: string;
  } | null>(null);
  const [savingPath, setSavingPath] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [inlineDiff, setInlineDiff] = useState(false);

  activeTabPathRef.current = activeTabPath;
  onSaveTabRef.current = onSaveTab;

  const activeTab = tabs.find((t) => t.path === activeTabPath) ?? null;

  const triggerSave = async (path: string) => {
    setSavingPath(path);
    try {
      await onSaveTabRef.current(path);
      setSavedPath(path);
      setTimeout(() => {
        setSavedPath((curr) => (curr === path ? null : curr));
      }, 1600);
    } finally {
      setSavingPath((curr) => (curr === path ? null : curr));
    }
  };

  useEffect(() => {
    if (!activeTab?.revealLine || !editorRef.current) return;
    const line = activeTab.revealLine;
    const timer = setTimeout(() => {
      editorRef.current?.revealLineInCenter(line);
      editorRef.current?.setPosition({ lineNumber: line, column: 1 });
      editorRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [activeTab?.path, activeTab?.revealLine]);

  // Diff Review Mode (Checkpoint or Git Diff)
  if (diffReview) {
    const checkpointFiles = activeCheckpoint?.changedFiles ?? [];
    const activeDiffEntry = checkpointFiles.find((f) => f.path === diffReview.path);
    const gitFiles = diffReview.gitFiles ?? [];
    const activeGitEntry = gitFiles.find((f) => f.path === diffReview.path);
    const isGitDiff = Boolean(diffReview.kind && diffReview.kind !== 'checkpoint');
    const diffModeForHistory: 'working' | 'commit' | 'commit-vs-working' | undefined =
      diffReview.kind === 'git-working'
        ? 'working'
        : diffReview.modifiedLabel === '当前工作区' && diffReview.commitHash
        ? 'commit-vs-working'
        : diffReview.commitHash
        ? 'commit'
        : undefined;

    return (
      <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-white dark:bg-slate-950">
        {/* Diff Header */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            {isGitDiff ? (
              <GitCommitHorizontal className="w-4 h-4 text-slate-700 dark:text-slate-300 shrink-0" />
            ) : (
              <GitCompareArrows className="w-4 h-4 text-slate-700 dark:text-slate-300 shrink-0" />
            )}
            <span className="font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
              {diffReview.kind === 'git-working'
                ? 'Git 工作区变更'
                : diffReview.kind === 'git-commit' || diffReview.kind === 'git-file'
                ? `Git 提交对比${diffReview.commitHash ? ` · ${diffReview.commitHash.slice(0, 7)}` : ''}`
                : '变更 Diff 审阅'}
            </span>
            <span aria-hidden="true" className="text-slate-400">
              ·
            </span>
            <span className="font-mono text-slate-600 dark:text-slate-300 truncate">
              {diffReview.path}
            </span>
            {diffReview.originalLabel && diffReview.modifiedLabel && (
              <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-[10px] text-slate-500 dark:text-slate-400 shrink-0">
                <span>{diffReview.originalLabel}</span>
                <span>→</span>
                <span className="text-slate-800 dark:text-slate-200">
                  {diffReview.modifiedLabel}
                </span>
              </span>
            )}
            {(activeDiffEntry || activeGitEntry) && (
              <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                +{(activeDiffEntry ?? activeGitEntry)!.additions} / -
                {(activeDiffEntry ?? activeGitEntry)!.deletions}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setInlineDiff((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <Columns2 className="w-3 h-3" />
              <span>{inlineDiff ? '并排对比' : '内联对比'}</span>
            </button>

            {isGitDiff && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    fileHistoryPath === diffReview.path
                      ? onCloseFileHistory()
                      : onOpenFileHistory(diffReview.path)
                  }
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded border transition-colors ${
                    fileHistoryPath === diffReview.path
                      ? 'border-slate-900 dark:border-slate-100 bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950'
                      : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <History className="w-3 h-3" />
                  <span>文件历史</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenFileFromDiff(diffReview.path)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  <FileCode2 className="w-3 h-3" />
                  <span>打开文件</span>
                </button>
              </>
            )}

            {diffReview.checkpointId && !activeCheckpoint?.rolledBack && (
              <>
                <button
                  type="button"
                  disabled={rollingBack}
                  onClick={() =>
                    void onRollbackFile(diffReview.checkpointId!, diffReview.path)
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/70 transition-colors disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>回滚此文件</span>
                </button>
                {checkpointFiles.length > 1 && (
                  <button
                    type="button"
                    disabled={rollingBack}
                    onClick={() => void onRollbackAll(diffReview.checkpointId!)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-red-600 text-white hover:bg-red-700 transition-colors disabled:opacity-50"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>回滚本轮全部 ({checkpointFiles.length})</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={onCloseDiffReview}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white transition-colors"
            >
              <X className="w-3 h-3" />
              <span>返回编辑器</span>
            </button>
          </div>
        </div>

        {/* Commit subject banner when viewing Git Commit */}
        {diffReview.commitSubject && (
          <div className="shrink-0 px-3 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 text-[11px] text-slate-600 dark:text-slate-300 truncate">
            <span className="font-semibold text-slate-800 dark:text-slate-100 mr-2">
              提交说明:
            </span>
            <span>{diffReview.commitSubject}</span>
          </div>
        )}

        {/* Multi-file tabs within checkpoint */}
        {activeCheckpoint && checkpointFiles.length > 1 && (
          <div className="shrink-0 flex items-center gap-1 px-2 py-1 border-b border-slate-200 dark:border-slate-800 bg-slate-100/60 dark:bg-slate-900/40 overflow-x-auto">
            {checkpointFiles.map((f) => {
              const selected = f.path === diffReview.path;
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => onSelectDiffFile(activeCheckpoint, f.path)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono whitespace-nowrap transition-colors ${
                    selected
                      ? 'bg-white dark:bg-slate-800 text-slate-950 dark:text-white border border-slate-200 dark:border-slate-700'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  <span>{f.path}</span>
                  <span className="text-[10px] opacity-70 tabular-nums">
                    {f.status === 'added' ? 'A' : f.status === 'deleted' ? 'D' : 'M'}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Multi-file tabs within Git Commit / Working Changes */}
        {isGitDiff && gitFiles.length > 1 && (
          <div className="shrink-0 flex items-center gap-1 px-2 py-1 border-b border-slate-200 dark:border-slate-800 bg-slate-100/60 dark:bg-slate-900/40 overflow-x-auto">
            {gitFiles.map((f) => {
              const selected = f.path === diffReview.path;
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => onSelectGitDiffFile(f)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono whitespace-nowrap transition-colors ${
                    selected
                      ? 'bg-white dark:bg-slate-800 text-slate-950 dark:text-white border border-slate-200 dark:border-slate-700'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  <span>{f.path}</span>
                  <span className="text-[10px] opacity-70 tabular-nums">
                    {f.status === 'added'
                      ? 'A'
                      : f.status === 'deleted'
                      ? 'D'
                      : f.status === 'renamed'
                      ? 'R'
                      : f.status === 'untracked'
                      ? 'U'
                      : 'M'}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="flex-1 flex min-h-0">
          <div className="flex-1 min-w-0 min-h-0">
            {diffReview.isBinary ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
                二进制文件，暂不支持文本 Diff 对比
              </div>
            ) : (
              <DiffEditor
                original={diffReview.originalContent}
                modified={diffReview.modifiedContent}
                language={detectMonacoLanguage(diffReview.path)}
                theme={isDark ? 'pi-dark' : 'pi-light'}
                beforeMount={registerPiThemes}
                options={{
                  readOnly: true,
                  renderSideBySide: !inlineDiff,
                  minimap: { enabled: false },
                  fontSize: 13,
                  fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
                  scrollBeyondLastLine: false,
                  automaticLayout: true,
                }}
              />
            )}
          </div>

          {fileHistoryPath && (
            <FileGitHistoryDrawer
              filePath={fileHistoryPath}
              activeCommitHash={diffReview.commitHash}
              activeDiffMode={diffModeForHistory}
              onClose={onCloseFileHistory}
              onOpenWorkingDiff={onOpenWorkingDiff}
              onOpenCommitDiff={onOpenFileCommitDiff}
              onOpenFile={onOpenFileFromDiff}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-white dark:bg-slate-950">
      {/* Multi-Tab Bar */}
      <div className="h-9 shrink-0 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-slate-900/60 overflow-x-auto">
        <div className="flex items-center h-full min-w-0">
          {tabs.map((tab) => {
            const isActive = tab.path === activeTabPath;
            const isDirty = tab.content !== tab.savedContent;
            const fileName = tab.path.split('/').pop() || tab.path;
            return (
              <div
                key={tab.path}
                className={`group h-full flex items-center gap-1.5 pl-3 pr-2 border-r border-slate-200 dark:border-slate-800 text-xs transition-colors shrink-0 ${
                  isActive
                    ? 'bg-white dark:bg-slate-950 text-slate-950 dark:text-white font-medium border-t-2 border-t-slate-900 dark:border-t-slate-100'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/50 dark:hover:bg-slate-800/60'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectTab(tab.path)}
                  title={tab.path}
                  className="flex items-center gap-1.5 max-w-[170px]"
                >
                  <FileCode2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="font-mono truncate">{fileName}</span>
                  {isDirty && (
                    <span
                      title="未保存"
                      className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                    />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`关闭 ${tab.path}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.path);
                  }}
                  className="p-0.5 rounded text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800 opacity-70 group-hover:opacity-100"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>

        {tabs.length > 1 && activeTabPath && (
          <button
            type="button"
            onClick={() => onCloseOtherTabs(activeTabPath)}
            className="px-2.5 text-[11px] text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white whitespace-nowrap shrink-0"
          >
            关闭其他
          </button>
        )}
      </div>

      {/* Empty State or Active Editor */}
      {!activeTab ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <FileCode2 className="w-10 h-10 text-slate-300 dark:text-slate-700 mb-3" />
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            Monaco 代码工作区
          </h2>
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-sm leading-relaxed">
            从左侧文件树选择文件，或使用快捷跳转打开代码文件。选中任意代码段可直接附带行号发送给 Pi Agent。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={onOpenQuickOpen}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <Search className="w-3.5 h-3.5" />
              <span>快速打开文件</span>
              <kbd className="ml-1 font-mono text-[10px] text-slate-400">⌘P</kbd>
            </button>
            <button
              type="button"
              onClick={onToggleTerminal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-900 transition-colors"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>流式命令终端</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Breadcrumb & Contextual Editor Action Bar */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950 text-xs">
            <div className="flex items-center gap-1.5 min-w-0 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              <span className="text-slate-800 dark:text-slate-200 truncate">{activeTab.path}</span>
              <span aria-hidden="true">·</span>
              <span>{activeTab.language}</span>
              <span aria-hidden="true">·</span>
              <span>
                Ln {cursorPos.line}, Col {cursorPos.col}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {selectionInfo && (
                <button
                  type="button"
                  onClick={() =>
                    onReferenceSelection(
                      activeTab.path,
                      selectionInfo.startLine,
                      selectionInfo.endLine,
                      selectionInfo.text
                    )
                  }
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 text-[11px] font-medium transition-colors"
                >
                  <Sparkles className="w-3 h-3" />
                  <span className="tabular-nums">
                    引用选区到 Pi (L{selectionInfo.startLine}-L{selectionInfo.endLine})
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  fileHistoryPath === activeTab.path
                    ? onCloseFileHistory()
                    : onOpenFileHistory(activeTab.path)
                }
                className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] transition-colors ${
                  fileHistoryPath === activeTab.path
                    ? 'border-slate-900 dark:border-slate-100 bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <History className="w-3 h-3" />
                <span>Git 历史</span>
              </button>

              <button
                type="button"
                onClick={() => onAttachFile(activeTab.path)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] transition-colors"
              >
                <AtSign className="w-3 h-3" />
                <span>引用文件</span>
              </button>

              {(activeTab.content !== activeTab.savedContent || savedPath === activeTab.path) && (
                <button
                  type="button"
                  disabled={
                    savingPath === activeTab.path ||
                    activeTab.content === activeTab.savedContent
                  }
                  onClick={() => void triggerSave(activeTab.path)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white text-[11px] font-medium transition-colors disabled:opacity-60"
                >
                  {savingPath === activeTab.path ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : savedPath === activeTab.path ? (
                    <Check className="w-3 h-3" />
                  ) : (
                    <Save className="w-3 h-3" />
                  )}
                  <span>
                    {savedPath === activeTab.path ? '已保存' : '保存 (⌘S)'}
                  </span>
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 flex min-h-0 relative">
            <div className="flex-1 min-w-0 min-h-0 relative">
              {activeTab.loading ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin mr-2" />
                  <span>正在加载文件...</span>
                </div>
              ) : (
                <Editor
                  path={activeTab.path}
                  value={activeTab.content}
                  language={activeTab.language}
                  theme={isDark ? 'pi-dark' : 'pi-light'}
                  beforeMount={registerPiThemes}
                  onMount={(editor, m) => {
                    editorRef.current = editor;
                    monacoRef.current = m;

                    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
                      const currPath = activeTabPathRef.current;
                      if (currPath) {
                        void triggerSave(currPath);
                      }
                    });

                    editor.onDidChangeCursorPosition((ev) => {
                      setCursorPos({ line: ev.position.lineNumber, col: ev.position.column });
                    });

                    editor.onDidChangeCursorSelection(() => {
                      const sel = editor.getSelection();
                      const model = editor.getModel();
                      if (!sel || !model || sel.isEmpty()) {
                        setSelectionInfo(null);
                        return;
                      }
                      const selectedText = model.getValueInRange(sel);
                      if (!selectedText.trim()) {
                        setSelectionInfo(null);
                        return;
                      }
                      setSelectionInfo({
                        startLine: sel.startLineNumber,
                        endLine: sel.endLineNumber,
                        text: selectedText,
                      });
                    });

                    if (activeTab.revealLine) {
                      editor.revealLineInCenter(activeTab.revealLine);
                      editor.setPosition({ lineNumber: activeTab.revealLine, column: 1 });
                    }
                  }}
                  onChange={(val) => {
                    onChangeTabContent(activeTab.path, val ?? '');
                  }}
                  options={{
                    minimap: { enabled: false },
                    fontSize: 13,
                    lineHeight: 21,
                    fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
                    fontLigatures: false,
                    tabSize: 2,
                    scrollBeyondLastLine: false,
                    smoothScrolling: true,
                    wordWrap: 'off',
                    automaticLayout: true,
                    padding: { top: 10, bottom: 16 },
                  }}
                />
              )}
            </div>

            {fileHistoryPath && (
              <FileGitHistoryDrawer
                filePath={fileHistoryPath}
                onClose={onCloseFileHistory}
                onOpenWorkingDiff={onOpenWorkingDiff}
                onOpenCommitDiff={onOpenFileCommitDiff}
                onOpenFile={onOpenFileFromDiff}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
