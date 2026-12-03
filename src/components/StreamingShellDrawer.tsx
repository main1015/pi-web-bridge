import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  Loader2,
  Play,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { ShellHistoryEntry } from '../types/pi';

interface StreamingShellDrawerProps {
  open: boolean;
  history: ShellHistoryEntry[];
  runningRunId: string | null;
  onClose: () => void;
  onStartCommand: (command: string) => Promise<void>;
  onAbortCommand: (runId: string) => Promise<void>;
  onClearHistory: () => void;
  onSendErrorToPi: (command: string, output: string) => void;
}

export function StreamingShellDrawer({
  open,
  history,
  runningRunId,
  onClose,
  onStartCommand,
  onAbortCommand,
  onClearHistory,
  onSendErrorToPi,
}: StreamingShellDrawerProps) {
  const [input, setInput] = useState('');
  const [cmdIdx, setCmdIdx] = useState(-1);
  const [elapsedMs, setElapsedMs] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);

  const runningEntry = history.find((h) => h.runId === runningRunId);

  useEffect(() => {
    if (!runningEntry) {
      setElapsedMs(0);
      return;
    }
    const timer = setInterval(() => {
      setElapsedMs(Date.now() - runningEntry.timestamp);
    }, 100);
    return () => clearInterval(timer);
  }, [runningEntry]);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [history, open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = input.trim();
    if (!cmd || runningRunId) return;
    setInput('');
    setCmdIdx(-1);
    await onStartCommand(cmd);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const cmds = history.map((h) => h.command);
    if (e.key === 'ArrowUp' && cmds.length > 0) {
      e.preventDefault();
      const next = cmdIdx < cmds.length - 1 ? cmdIdx + 1 : cmds.length - 1;
      setCmdIdx(next);
      setInput(cmds[cmds.length - 1 - next]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (cmdIdx <= 0) {
        setCmdIdx(-1);
        setInput('');
      } else {
        const next = cmdIdx - 1;
        setCmdIdx(next);
        setInput(cmds[cmds.length - 1 - next]);
      }
    }
  };

  return (
    <div className="h-56 shrink-0 flex flex-col border-t border-slate-200 dark:border-slate-800 bg-slate-950 text-slate-200">
      {/* Terminal Toolbar */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-800 bg-slate-900/90 text-xs">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 font-medium text-slate-100">
            <Terminal className="w-3.5 h-3.5 text-emerald-400" />
            <span>流式运行终端</span>
          </span>
          {runningRunId && (
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-amber-400 tabular-nums">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>运行中 · {(elapsedMs / 1000).toFixed(1)}s</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={Boolean(runningRunId)}
            onClick={() => void onStartCommand('npm test')}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-40 transition-colors"
          >
            <Play className="w-2.5 h-2.5" />
            <span>npm test</span>
          </button>
          <button
            type="button"
            disabled={Boolean(runningRunId)}
            onClick={() => void onStartCommand('git status -s')}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-40 transition-colors"
          >
            <span>git status</span>
          </button>

          {runningRunId && (
            <button
              type="button"
              onClick={() => void onAbortCommand(runningRunId)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600 text-white hover:bg-red-700 text-[11px] font-medium transition-colors"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              <span>停止运行</span>
            </button>
          )}

          {history.length > 0 && !runningRunId && (
            <button
              type="button"
              onClick={onClearHistory}
              title="清空输出"
              className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-800"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            title="收起终端面板"
            className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-800"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Streaming Output Log */}
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2.5 font-mono text-xs">
        {history.length === 0 ? (
          <div className="text-slate-500 py-3 leading-relaxed">
            输入任意命令（如 <code className="text-slate-300">npm test</code>、<code className="text-slate-300">python3 -m pytest</code>、<code className="text-slate-300">ls -la</code>），输出将通过 SSE 实时流式推送并支持随时中断。
          </div>
        ) : (
          history.map((entry) => {
            const isFailed =
              entry.status === 'error' ||
              (entry.status !== 'running' && entry.exitCode !== null && entry.exitCode !== 0);
            const combinedOutput = [entry.stdout, entry.stderr].filter(Boolean).join('\n');
            return (
              <div
                key={entry.id}
                className="space-y-1 pb-2 border-b border-slate-800/70 last:border-b-0"
              >
                <div className="flex items-center justify-between gap-2 text-slate-400">
                  <div className="text-slate-100 font-semibold break-all">
                    <span className="text-emerald-400 mr-1.5">$</span>
                    {entry.command}
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-[11px] tabular-nums">
                    {isFailed && combinedOutput.trim() && (
                      <button
                        type="button"
                        onClick={() => onSendErrorToPi(entry.command, combinedOutput)}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-emerald-400 font-sans transition-colors"
                      >
                        <Sparkles className="w-3 h-3" />
                        <span>交给 Pi 排查</span>
                      </button>
                    )}
                    <span
                      className={
                        entry.status === 'running'
                          ? 'text-amber-400'
                          : entry.status === 'aborted'
                          ? 'text-amber-500'
                          : isFailed
                          ? 'text-red-400'
                          : 'text-emerald-400'
                      }
                    >
                      {entry.status === 'running'
                        ? '运行中'
                        : entry.status === 'aborted'
                        ? '已中止'
                        : `exit ${entry.exitCode ?? '?'}`}
                      {entry.status !== 'running' ? ` · ${entry.durationMs}ms` : ''}
                    </span>
                  </div>
                </div>
                {entry.stdout && (
                  <pre className="whitespace-pre-wrap break-words text-slate-300 leading-relaxed">
                    {entry.stdout}
                  </pre>
                )}
                {entry.stderr && (
                  <pre className="whitespace-pre-wrap break-words text-red-400 leading-relaxed">
                    {entry.stderr}
                  </pre>
                )}
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {/* Command Input */}
      <form
        onSubmit={handleSubmit}
        className="shrink-0 flex items-center gap-2 px-3 py-2 border-t border-slate-800 bg-slate-900"
      >
        <span className="font-mono text-xs text-emerald-400 font-semibold select-none">$</span>
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={runningRunId ? '命令运行中，可点击右上角「停止运行」中断...' : '输入命令并按 Enter 执行...'}
          className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
      </form>
    </div>
  );
}
