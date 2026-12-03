import { useEffect, useMemo, useRef, useState } from 'react';
import { FileCode2, Search, X } from 'lucide-react';

interface QuickOpenModalProps {
  open: boolean;
  files: string[];
  onClose: () => void;
  onSelectFile: (path: string) => void;
}

function fuzzyScore(query: string, target: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (t === q) return 1000;
  const idx = t.indexOf(q);
  if (idx !== -1) return 500 - idx - target.length * 0.1;

  // Subsequence match
  let qi = 0;
  let gaps = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
    } else if (qi > 0) {
      gaps++;
    }
  }
  if (qi === q.length) {
    return Math.max(10, 200 - gaps);
  }
  return -1;
}

export function QuickOpenModal({
  open,
  files,
  onClose,
  onSelectFile,
}: QuickOpenModalProps) {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const matched = useMemo(() => {
    const q = query.trim();
    if (!q) return files.slice(0, 24);
    return files
      .map((f) => ({ path: f, score: fuzzyScore(q, f) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 24)
      .map((item) => item.path);
  }, [files, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (matched.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => (i + 1) % matched.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => (i - 1 + matched.length) % matched.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = matched[selectedIdx];
      if (target) {
        onSelectFile(target);
        onClose();
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 bg-slate-950/40 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 px-3.5 py-2.5 border-b border-slate-200 dark:border-slate-800">
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入文件名或路径快速跳转 (↑↓ 选择，Enter 打开)..."
            className="flex-1 bg-transparent text-sm font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭快速打开"
            className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto py-1">
          {matched.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
              未找到匹配的工作区文件
            </div>
          ) : (
            matched.map((filePath, idx) => {
              const active = idx === selectedIdx;
              const parts = filePath.split('/');
              const fileName = parts.pop() || filePath;
              const dir = parts.join('/');
              return (
                <button
                  key={filePath}
                  type="button"
                  onClick={() => {
                    onSelectFile(filePath);
                    onClose();
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-3.5 py-2 text-xs font-mono text-left transition-colors ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-70" />
                    <span className="font-semibold truncate">{fileName}</span>
                  </span>
                  {dir && (
                    <span
                      className={`text-[11px] truncate ${
                        active ? 'opacity-80' : 'text-slate-400 dark:text-slate-500'
                      }`}
                    >
                      {dir}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
