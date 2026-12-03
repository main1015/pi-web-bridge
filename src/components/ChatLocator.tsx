import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  LocateFixed,
  Search,
  X,
} from 'lucide-react';
import type { ChatMessage } from '../types/pi';

interface ChatLocatorProps {
  open: boolean;
  messages: ChatMessage[];
  activeTargetId: string | null;
  onClose: () => void;
  onJumpToMessage: (messageId: string) => void;
  onJumpToTop: () => void;
  onJumpToBottom: () => void;
}

interface SearchHit {
  messageId: string;
  role: ChatMessage['role'];
  turnNumber: number;
  snippet: string;
}

interface TurnAnchor {
  turnNumber: number;
  userMessage: ChatMessage;
  assistantMessage?: ChatMessage;
  toolCount: number;
  hasCheckpoint: boolean;
}

function buildMessageSearchText(msg: ChatMessage): string {
  const parts: string[] = [msg.content];
  if (msg.attachedFiles?.length) {
    parts.push(msg.attachedFiles.join(' '));
  }
  if (msg.attachedImages?.length) {
    parts.push(`图片 ${msg.attachedImages.map((img) => img.name).join(' ')}`);
  }
  if (msg.toolCalls?.length) {
    for (const tc of msg.toolCalls) {
      parts.push(tc.name);
      if (tc.args) {
        parts.push(JSON.stringify(tc.args));
      }
      if (tc.result) {
        parts.push(tc.result.slice(0, 800));
      }
    }
  }
  if (msg.checkpoint?.changedFiles?.length) {
    parts.push(msg.checkpoint.changedFiles.map((f) => f.path).join(' '));
  }
  if (msg.thinking) {
    parts.push(msg.thinking.slice(0, 1200));
  }
  return parts.join('\n');
}

function extractSnippet(text: string, query: string): string {
  const lower = text.toLowerCase();
  const qLower = query.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx === -1) return text.replace(/\s+/g, ' ').trim().slice(0, 90);
  const start = Math.max(0, idx - 24);
  const end = Math.min(text.length, idx + query.length + 56);
  const slice = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`;
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>;
  const qLower = query.toLowerCase();
  const lower = text.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx === -1) return <>{text}</>;
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + query.length);
  const after = text.slice(idx + query.length);
  return (
    <>
      {before}
      <mark className="bg-amber-200/80 dark:bg-amber-500/35 text-slate-950 dark:text-amber-100 rounded-xs px-0.5">
        {match}
      </mark>
      {after}
    </>
  );
}

function formatClock(ts: number): string {
  try {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

export function ChatLocator({
  open,
  messages,
  activeTargetId,
  onClose,
  onJumpToMessage,
  onJumpToTop,
  onJumpToBottom,
}: ChatLocatorProps) {
  const [query, setQuery] = useState('');
  const [matchCursor, setMatchCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const turns = useMemo<TurnAnchor[]>(() => {
    const list: TurnAnchor[] = [];
    let counter = 0;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role !== 'user') continue;
      counter++;
      const next = messages[i + 1];
      const assistantMessage = next && next.role === 'assistant' ? next : undefined;
      list.push({
        turnNumber: counter,
        userMessage: m,
        assistantMessage,
        toolCount: assistantMessage?.toolCalls?.length ?? 0,
        hasCheckpoint: Boolean(assistantMessage?.checkpoint?.changedFiles.length),
      });
    }
    return list;
  }, [messages]);

  const searchHits = useMemo<SearchHit[]>(() => {
    const q = query.trim();
    if (!q) return [];
    const qLower = q.toLowerCase();
    const hits: SearchHit[] = [];
    let turnNum = 0;
    for (const m of messages) {
      if (m.role === 'user') turnNum++;
      const corpus = buildMessageSearchText(m);
      if (corpus.toLowerCase().includes(qLower)) {
        hits.push({
          messageId: m.id,
          role: m.role,
          turnNumber: Math.max(1, turnNum),
          snippet: extractSnippet(corpus, q),
        });
      }
    }
    return hits;
  }, [messages, query]);

  useEffect(() => {
    setMatchCursor(0);
  }, [query]);

  if (!open) return null;

  const trimmedQuery = query.trim();

  const stepMatch = (delta: number) => {
    if (searchHits.length === 0) return;
    const nextIdx = (matchCursor + delta + searchHits.length) % searchHits.length;
    setMatchCursor(nextIdx);
    onJumpToMessage(searchHits[nextIdx].messageId);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Enter' && trimmedQuery && searchHits.length > 0) {
      e.preventDefault();
      stepMatch(e.shiftKey ? -1 : 1);
    }
  };

  return (
    <div className="shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/95 z-10">
      {/* Search & Quick Jump Controls */}
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-slate-100 dark:border-slate-800/80">
        <div className="flex-1 flex items-center gap-1.5 min-w-0 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus-within:border-slate-400 dark:focus-within:border-slate-500">
          <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="定位当前会话内容、文件名或命令..."
            className="flex-1 min-w-0 bg-transparent text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
          />
          {trimmedQuery && (
            <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
              {searchHits.length > 0 ? `${matchCursor + 1}/${searchHits.length}` : '0 匹配'}
            </span>
          )}
        </div>

        {trimmedQuery ? (
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              disabled={searchHits.length === 0}
              onClick={() => stepMatch(-1)}
              title="上一条匹配 (Shift+Enter)"
              className="p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 transition-colors"
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={searchHits.length === 0}
              onClick={() => stepMatch(1)}
              title="下一条匹配 (Enter)"
              className="p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 transition-colors"
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onJumpToTop}
              title="跳到会话顶部"
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <ArrowUpToLine className="w-3 h-3" />
              <span>顶部</span>
            </button>
            <button
              type="button"
              onClick={onJumpToBottom}
              title="跳到会话底部"
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <ArrowDownToLine className="w-3 h-3" />
              <span>底部</span>
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={onClose}
          aria-label="关闭会话定位"
          className="p-1 rounded text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Turn Anchors or Search Matches List */}
      <div className="max-h-52 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/70">
        {trimmedQuery ? (
          searchHits.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400">
              当前会话中未找到包含「{trimmedQuery}」的消息
            </div>
          ) : (
            searchHits.map((hit, idx) => {
              const isSelected = idx === matchCursor || hit.messageId === activeTargetId;
              return (
                <button
                  key={`${hit.messageId}_${idx}`}
                  type="button"
                  onClick={() => {
                    setMatchCursor(idx);
                    onJumpToMessage(hit.messageId);
                  }}
                  className={`w-full flex items-start gap-2.5 px-3 py-2 text-left text-xs transition-colors ${
                    isSelected
                      ? 'bg-slate-100 dark:bg-slate-800/80'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <span className="font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500 shrink-0 mt-0.5">
                    #{String(hit.turnNumber).padStart(2, '0')} · {hit.role === 'user' ? '提问' : 'Pi'}
                  </span>
                  <span className="text-slate-700 dark:text-slate-300 line-clamp-2 break-all leading-relaxed">
                    <HighlightedText text={hit.snippet} query={trimmedQuery} />
                  </span>
                </button>
              );
            })
          )
        ) : turns.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400">
            暂无会话轮次记录
          </div>
        ) : (
          turns.map((turn) => {
            const isUserHighlighted = activeTargetId === turn.userMessage.id;
            const isAssistantHighlighted =
              turn.assistantMessage && activeTargetId === turn.assistantMessage.id;
            return (
              <div
                key={turn.userMessage.id}
                className={`flex items-center justify-between gap-2 px-3 py-1.5 text-xs transition-colors ${
                  isUserHighlighted || isAssistantHighlighted
                    ? 'bg-slate-100 dark:bg-slate-800/80'
                    : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onJumpToMessage(turn.userMessage.id)}
                  className="flex items-center gap-2 min-w-0 flex-1 text-left"
                >
                  <LocateFixed className="w-3 h-3 text-slate-400 shrink-0" />
                  <span className="font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500 shrink-0">
                    #{String(turn.turnNumber).padStart(2, '0')}
                  </span>
                  <span className="truncate text-slate-800 dark:text-slate-200 font-medium">
                    {turn.userMessage.content.replace(/\s+/g, ' ').trim()}
                  </span>
                </button>

                <div className="flex items-center gap-2 shrink-0 text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                  {(turn.userMessage.attachedImages?.length ?? 0) > 0 && (
                    <span>{turn.userMessage.attachedImages!.length} 图</span>
                  )}
                  {turn.toolCount > 0 && <span>{turn.toolCount} 工具</span>}
                  {turn.hasCheckpoint && (
                    <span className="text-emerald-600 dark:text-emerald-400">检查点</span>
                  )}
                  <span>{formatClock(turn.userMessage.timestamp)}</span>
                  {turn.assistantMessage && (
                    <button
                      type="button"
                      onClick={() => onJumpToMessage(turn.assistantMessage!.id)}
                      className="font-sans text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white underline underline-offset-2"
                    >
                      看回答
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
