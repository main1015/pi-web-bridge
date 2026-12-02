import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  FileCode2,
  GitBranch,
  Loader2,
  Moon,
  PanelLeft,
  PanelRight,
  Plus,
  Sun,
} from 'lucide-react';
import { DirectoryPickerModal } from './components/DirectoryPickerModal';
import { InspectorPanel, type InspectorTab } from './components/InspectorPanel';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { PromptComposer } from './components/PromptComposer';
import { Sidebar } from './components/Sidebar';
import { ToolCallBlock } from './components/ToolCallBlock';
import type {
  ChatMessage,
  DecomposedStep,
  EngineStatus,
  EngineTrace,
  ExecutionMode,
  ModelSettings,
  SessionRecord,
  SessionSummary,
  ShellHistoryEntry,
  ToolCallEvent,
  ToolName,
  WorkspaceFileNode,
  WorkspaceTemplate,
} from './types/pi';

const ALL_TOOLS: ToolName[] = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'];
const COMPACT_TOOLS: ToolName[] = ['read', 'write', 'edit', 'bash'];
const READONLY_TOOLS: ToolName[] = ['read', 'grep', 'find', 'ls'];

const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  engine: 'gemini',
  model: 'gemini-4-hydrogen',
  thinkingLevel: 'HIGH',
  maxSteps: 12,
  baseUrl: 'http://localhost:11434/v1',
  piCommand: 'pi',
  piProvider: '',
  piSlimMode: true,
  contextBudget: 0,
};

function loadSavedModelSettings(): ModelSettings {
  try {
    const raw = localStorage.getItem('pi_model_settings');
    if (raw) {
      return { ...DEFAULT_MODEL_SETTINGS, ...JSON.parse(raw) };
    }
  } catch {
    // ignore
  }
  return DEFAULT_MODEL_SETTINGS;
}

const STARTER_PROMPTS = [
  {
    title: '探索项目并运行测试',
    prompt: '先查看当前工作区的所有文件，读一下核心代码并运行现有单元测试。',
  },
  {
    title: '新增统计函数并测试',
    prompt: '在 src/math.mjs 中新增 median（中位数）函数，并在 tests/math.test.mjs 中补充测试，最后运行测试验证。',
  },
  {
    title: '创建并运行脚本',
    prompt: '在 src/ 目录下创建一个 CLI 工具脚本，统计工作区所有文件的行数并输出结果。',
  },
  {
    title: '代码质量审查',
    prompt: '检查当前工作区全部代码，指出潜在边界条件问题和改进建议。',
  },
];

function createEmptySession(settings: ModelSettings): SessionRecord {
  const now = Date.now();
  return {
    id: `sess_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: '新会话',
    createdAt: now,
    updatedAt: now,
    engine: settings.engine,
    model: settings.model,
    thinkingLevel: settings.thinkingLevel,
    maxSteps: settings.maxSteps,
    baseUrl: settings.baseUrl,
    piCommand: settings.piCommand,
    piProvider: settings.piProvider,
    enabledTools: [...ALL_TOOLS],
    messages: [],
  };
}

function ThoughtSection({ thinking, streaming }: { thinking: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mb-2 border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-50/80 dark:bg-slate-900/50 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-colors"
      >
        <span className="inline-flex items-center gap-1.5 font-medium">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <span>{streaming ? '正在推理思考...' : '查看推理过程'}</span>
        </span>
        <span className="font-mono text-[11px] tabular-nums opacity-70">
          {thinking.length} 字符
        </span>
      </button>
      {open && (
        <div className="px-3 py-2.5 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400 whitespace-pre-wrap leading-relaxed font-mono max-h-64 overflow-y-auto">
          {thinking}
        </div>
      )}
    </div>
  );
}

function DecomposedStepsPanel({ steps }: { steps: DecomposedStep[] }) {
  const [open, setOpen] = useState(true);
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null);
  const doneCount = steps.filter((s) => s.status === 'done').length;
  const activeStep = steps.find((s) => s.status === 'running');

  return (
    <div className="mb-2 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900/60 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-900 transition-colors"
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <GitBranch className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span className="font-medium truncate">
            {activeStep
              ? `多步拆解执行 (${doneCount}/${steps.length}) · ${activeStep.title}`
              : `多步拆解完成 (${doneCount}/${steps.length} 步)`}
          </span>
        </span>
        <span className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500 shrink-0">
          独立微上下文
        </span>
      </button>

      {open && (
        <div className="border-t border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800/80">
          {steps.map((step) => {
            const isExpanded = expandedStepId === step.id;
            return (
              <div key={step.id} className="text-xs">
                <button
                  type="button"
                  onClick={() =>
                    step.summary ? setExpandedStepId(isExpanded ? null : step.id) : undefined
                  }
                  className={`w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left ${
                    step.summary
                      ? 'hover:bg-slate-50 dark:hover:bg-slate-900/80 cursor-pointer'
                      : 'cursor-default'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {step.status === 'running' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-600 dark:text-amber-400 shrink-0" />
                    ) : step.status === 'done' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : step.status === 'error' ? (
                      <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                    ) : (
                      <CircleDashed className="w-3.5 h-3.5 text-slate-300 dark:text-slate-600 shrink-0" />
                    )}
                    <span className="font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500 shrink-0">
                      {String(step.index).padStart(2, '0')}
                    </span>
                    <span
                      className={`truncate ${
                        step.status === 'pending'
                          ? 'text-slate-400 dark:text-slate-500'
                          : 'text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      {step.title}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500 shrink-0">
                    {step.estimatedTokens ? <span>~{step.estimatedTokens} tok</span> : null}
                    {step.durationMs !== undefined ? (
                      <span>{(step.durationMs / 1000).toFixed(1)}s</span>
                    ) : null}
                  </div>
                </button>
                {isExpanded && step.summary && (
                  <div className="px-3 pb-2 pl-9 text-[11px] text-slate-600 dark:text-slate-400 whitespace-pre-wrap leading-relaxed font-mono">
                    {step.summary}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function EngineTraceStrip({ trace, model }: { trace: EngineTrace; model?: string }) {
  const [open, setOpen] = useState(false);

  if (trace.engine !== 'pi-rpc') {
    const label =
      trace.engine === 'openai-compat'
        ? `OpenAI 兼容接口${trace.command ? ` · ${trace.command}` : ''}`
        : '直连内置 Gemini API';
    const resolved = trace.resolvedModel || model;
    return (
      <div className="text-[11px] text-slate-400 dark:text-slate-500 font-mono tabular-nums pt-0.5 break-all">
        {label}
        {resolved ? ` · ${resolved}` : ''}
        {trace.subRunsCount && trace.subRunsCount > 1
          ? ` · 多步拆解 ${trace.subRunsCount} 次`
          : ''}
      </div>
    );
  }

  return (
    <div className="mt-1 border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-50/60 dark:bg-slate-900/40 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] font-mono text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-colors"
      >
        <span className="inline-flex items-center gap-1.5 min-w-0 truncate tabular-nums">
          {open ? (
            <ChevronDown className="w-3 h-3 shrink-0" />
          ) : (
            <ChevronRight className="w-3 h-3 shrink-0" />
          )}
          <span className="text-emerald-700 dark:text-emerald-400 font-medium">
            经由本地 pi CLI
          </span>
          {trace.subRunsCount && trace.subRunsCount > 1 && (
            <>
              <span aria-hidden="true">·</span>
              <span>拆解 {trace.subRunsCount} 步调用</span>
            </>
          )}
          {trace.pid && (
            <>
              <span aria-hidden="true">·</span>
              <span>PID {trace.pid}</span>
            </>
          )}
          {(trace.resolvedModel || model) && (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate">{trace.resolvedModel || model}</span>
            </>
          )}
        </span>
        <span className="shrink-0 text-[11px] opacity-70 tabular-nums">
          {trace.rpcEvents && trace.rpcEvents.length > 0
            ? `${trace.rpcEvents.length} 步 RPC 事件`
            : 'RPC 链路'}
        </span>
      </button>

      {open && (
        <div className="px-3 py-2 border-t border-slate-200 dark:border-slate-800 text-[11px] font-mono text-slate-600 dark:text-slate-400 space-y-1">
          {trace.piPath && (
            <div className="break-all">
              <span className="text-slate-400 dark:text-slate-500">可执行文件：</span>
              {trace.piPath}
            </div>
          )}
          {trace.command && (
            <div className="break-all">
              <span className="text-slate-400 dark:text-slate-500">启动命令：</span>
              {trace.command}
            </div>
          )}
          {trace.cwd && (
            <div className="break-all">
              <span className="text-slate-400 dark:text-slate-500">工作目录：</span>
              {trace.cwd}
            </div>
          )}
          {trace.rpcEvents && trace.rpcEvents.length > 0 && (
            <div className="break-words leading-relaxed">
              <span className="text-slate-400 dark:text-slate-500">JSONL 事件流：</span>
              {trace.rpcEvents.join(' → ')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('pi_theme') === 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
    localStorage.setItem('pi_theme', isDark ? 'dark' : 'light');
  }, [isDark]);

  const [showSidebar, setShowSidebar] = useState(true);
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('file');

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('pi_sidebar_width'));
      if (Number.isFinite(saved) && saved >= 180 && saved <= 520) return saved;
    } catch {
      // ignore
    }
    return 256;
  });
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('pi_inspector_width'));
      if (Number.isFinite(saved) && saved >= 300 && saved <= 820) return saved;
    } catch {
      // ignore
    }
    return 460;
  });
  const [resizingSide, setResizingSide] = useState<'left' | 'right' | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  const startResize = useCallback(
    (side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      resizeCleanupRef.current?.();

      const startX = e.clientX;
      const startWidth = side === 'left' ? sidebarWidth : inspectorWidth;
      let latestWidth = startWidth;

      setResizingSide(side);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMove = (ev: PointerEvent) => {
        const minCenter = 280;
        if (side === 'left') {
          const maxAllowed = Math.max(
            220,
            Math.min(520, window.innerWidth - (showInspector ? inspectorWidth : 0) - minCenter)
          );
          latestWidth = Math.round(
            Math.min(maxAllowed, Math.max(180, startWidth + (ev.clientX - startX)))
          );
          setSidebarWidth(latestWidth);
        } else {
          const maxAllowed = Math.max(
            320,
            Math.min(820, window.innerWidth - (showSidebar ? sidebarWidth : 0) - minCenter)
          );
          latestWidth = Math.round(
            Math.min(maxAllowed, Math.max(300, startWidth + (startX - ev.clientX)))
          );
          setInspectorWidth(latestWidth);
        }
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        setResizingSide(null);
        resizeCleanupRef.current = null;
      };

      const onUp = () => {
        try {
          localStorage.setItem(
            side === 'left' ? 'pi_sidebar_width' : 'pi_inspector_width',
            String(latestWidth)
          );
        } catch {
          // ignore
        }
        cleanup();
      };

      resizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [inspectorWidth, showInspector, showSidebar, sidebarWidth]
  );

  const resetPanelWidth = useCallback((side: 'left' | 'right') => {
    const def = side === 'left' ? 256 : 460;
    if (side === 'left') {
      setSidebarWidth(def);
    } else {
      setInspectorWidth(def);
    }
    try {
      localStorage.setItem(side === 'left' ? 'pi_sidebar_width' : 'pi_inspector_width', String(def));
    } catch {
      // ignore
    }
  }, []);

  const [modelSettings, setModelSettings] = useState<ModelSettings>(() => loadSavedModelSettings());
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<SessionRecord>(() =>
    createEmptySession(loadSavedModelSettings())
  );

  const [workspaceRoot, setWorkspaceRoot] = useState('');
  const [isDefaultWorkspace, setIsDefaultWorkspace] = useState(true);
  const [showDirPicker, setShowDirPicker] = useState(false);
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('pi_recent_workspaces');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((s) => typeof s === 'string');
      }
    } catch {
      // ignore
    }
    return [];
  });

  const [fileTree, setFileTree] = useState<WorkspaceFileNode[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [activeFileContent, setActiveFileContent] = useState('');
  const [activeFileMeta, setActiveFileMeta] = useState<{ totalLines: number; size: number } | null>(
    null
  );
  const [fileLoading, setFileLoading] = useState(false);

  const [input, setInput] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [customInstruction, setCustomInstruction] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [shellHistory, setShellHistory] = useState<ShellHistoryEntry[]>([]);
  const [shellRunning, setShellRunning] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const handleChangeModelSettings = useCallback((patch: Partial<ModelSettings>) => {
    setModelSettings((prev) => {
      const next = { ...prev, ...patch };
      localStorage.setItem('pi_model_settings', JSON.stringify(next));
      setActiveSession((s) => ({
        ...s,
        engine: next.engine,
        model: next.model,
        thinkingLevel: next.thinkingLevel,
        maxSteps: next.maxSteps,
        baseUrl: next.baseUrl,
        piCommand: next.piCommand,
        piProvider: next.piProvider,
        piSlimMode: next.piSlimMode,
        contextBudget: next.contextBudget,
      }));
      return next;
    });
  }, []);

  const refreshEngineStatus = useCallback(async (piCmd?: string) => {
    try {
      const q = piCmd ? `?piCommand=${encodeURIComponent(piCmd)}` : '';
      const res = await fetch(`/api/engines/status${q}`);
      if (res.ok) {
        const data = (await res.json()) as EngineStatus;
        setEngineStatus(data);
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions');
      if (res.ok) {
        const data = (await res.json()) as { sessions: SessionSummary[] };
        setSessions(data.sessions || []);
      }
    } catch {
      // ignore
    }
  }, []);

  const openFile = useCallback(async (relPath: string, openPanel = true) => {
    setActiveFilePath(relPath);
    if (openPanel) {
      setShowInspector(true);
      setInspectorTab('file');
    }
    setFileLoading(true);
    try {
      const res = await fetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`);
      if (res.ok) {
        const data = (await res.json()) as {
          content: string;
          totalLines: number;
          size: number;
        };
        setActiveFileContent(data.content);
        setActiveFileMeta({ totalLines: data.totalLines, size: data.size });
      }
    } finally {
      setFileLoading(false);
    }
  }, []);

  const refreshWorkspaceTree = useCallback(
    async (keepOpenPath?: string | null) => {
      try {
        const res = await fetch('/api/workspace/tree');
        if (res.ok) {
          const data = (await res.json()) as {
            workspaceRoot?: string;
            isDefaultWorkspace?: boolean;
            tree: WorkspaceFileNode[];
            files: string[];
          };
          if (data.workspaceRoot) {
            setWorkspaceRoot(data.workspaceRoot);
          }
          if (typeof data.isDefaultWorkspace === 'boolean') {
            setIsDefaultWorkspace(data.isDefaultWorkspace);
          }
          setFileTree(data.tree || []);
          setWorkspaceFiles(data.files || []);
          const target = keepOpenPath ?? activeFilePath;
          if (target && data.files.includes(target)) {
            await openFile(target, false);
          } else if (!target && data.files.length > 0) {
            const preferred =
              data.files.find((f) => f === 'src/math.mjs') ||
              data.files.find((f) => f === 'README.md') ||
              data.files[0];
            if (preferred) {
              await openFile(preferred, false);
            }
          }
        }
      } catch {
        // ignore
      }
    },
    [activeFilePath, openFile]
  );

  useEffect(() => {
    refreshSessions();
    refreshWorkspaceTree();
    refreshEngineStatus(modelSettings.piCommand);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeSession.messages]);

  const persistSession = useCallback(
    async (session: SessionRecord) => {
      if (session.messages.length === 0) return;
      try {
        await fetch('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(session),
        });
        refreshSessions();
      } catch {
        // ignore
      }
    },
    [refreshSessions]
  );

  const handleAbort = useCallback(async () => {
    const runId = activeRunIdRef.current;
    abortControllerRef.current?.abort();
    if (runId) {
      try {
        await fetch('/api/agent/abort', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId }),
        });
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isStreaming) {
        handleAbort();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isStreaming, handleAbort]);

  const runAgentTurn = useCallback(
    async (sessionSnapshot: SessionRecord, overrideSettings?: ModelSettings) => {
      const effectiveSettings = overrideSettings ?? modelSettings;
      setIsStreaming(true);
      setErrorBanner(null);

      const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      activeRunIdRef.current = runId;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const assistantId = `msg_${Date.now()}_assistant`;
      const initialAssistant: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        thinking: '',
        toolCalls: [],
        timestamp: Date.now(),
        model: effectiveSettings.model,
        engine: effectiveSettings.engine,
      };

      const messagesWithPlaceholder = [...sessionSnapshot.messages, initialAssistant];
      let latestSession: SessionRecord = {
        ...sessionSnapshot,
        updatedAt: Date.now(),
        messages: messagesWithPlaceholder,
      };
      setActiveSession(latestSession);

      const updateAssistant = (updater: (msg: ChatMessage) => ChatMessage) => {
        setActiveSession((prev) => {
          const nextMsgs = prev.messages.map((m) => (m.id === assistantId ? updater(m) : m));
          const updated: SessionRecord = {
            ...prev,
            updatedAt: Date.now(),
            messages: nextMsgs,
          };
          latestSession = updated;
          return updated;
        });
      };

      try {
        const response = await fetch('/api/agent/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            runId,
            engine: effectiveSettings.engine,
            executionMode:
              effectiveSettings.executionMode ??
              (effectiveSettings.engine === 'gemini' ? 'single' : 'decomposed'),
            messages: sessionSnapshot.messages,
            model: effectiveSettings.model,
            thinkingLevel: effectiveSettings.thinkingLevel,
            maxSteps: effectiveSettings.maxSteps,
            baseUrl: effectiveSettings.baseUrl,
            piCommand: effectiveSettings.piCommand,
            piProvider: effectiveSettings.piProvider,
            piSlimMode: effectiveSettings.piSlimMode ?? true,
            contextBudget: effectiveSettings.contextBudget ?? 0,
            enabledTools: sessionSnapshot.enabledTools,
            customInstruction: customInstruction.trim() || undefined,
          }),
        });

        if (!response.ok || !response.body) {
          const errText = await response.text();
          throw new Error(errText || `HTTP ${response.status}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            if (!frame.trim()) continue;
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length === 0) continue;

            let payload: Record<string, unknown> = {};
            try {
              payload = JSON.parse(dataLines.join('\n'));
            } catch {
              continue;
            }

            if (eventName === 'thought_delta') {
              const delta = String(payload.text ?? '');
              updateAssistant((m) => ({
                ...m,
                thinking: (m.thinking ?? '') + delta,
              }));
            } else if (eventName === 'text_delta') {
              const delta = String(payload.text ?? '');
              updateAssistant((m) => ({
                ...m,
                content: m.content + delta,
              }));
            } else if (eventName === 'tool_start') {
              const tc: ToolCallEvent = {
                id: String(payload.id),
                name: payload.name as ToolName,
                args: (payload.args as Record<string, unknown>) ?? {},
                status: 'running',
              };
              updateAssistant((m) => ({
                ...m,
                toolCalls: [...(m.toolCalls ?? []), tc],
              }));
            } else if (eventName === 'tool_end') {
              const callId = String(payload.id);
              updateAssistant((m) => ({
                ...m,
                toolCalls: (m.toolCalls ?? []).map((tc) =>
                  tc.id === callId
                    ? {
                        ...tc,
                        status: payload.status as 'done' | 'error',
                        result: String(payload.result ?? ''),
                        diff: payload.diff as ToolCallEvent['diff'],
                        durationMs:
                          typeof payload.durationMs === 'number' ? payload.durationMs : undefined,
                      }
                    : tc
                ),
              }));
            } else if (eventName === 'workspace_changed') {
              refreshWorkspaceTree();
            } else if (eventName === 'plan_update') {
              const planSteps = (payload.steps ?? []) as DecomposedStep[];
              updateAssistant((m) => ({ ...m, planSteps }));
            } else if (eventName === 'engine_trace') {
              const trace = payload as unknown as EngineTrace;
              updateAssistant((m) => ({ ...m, trace }));
            } else if (eventName === 'turn_done') {
              const usage = payload.usage as ChatMessage['usage'];
              updateAssistant((m) => ({ ...m, usage }));
            } else if (eventName === 'error') {
              setErrorBanner(String(payload.message ?? '请求处理失败'));
            } else if (eventName === 'done') {
              if (payload.aborted) {
                updateAssistant((m) => ({ ...m, aborted: true }));
              }
            }
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          updateAssistant((m) => ({ ...m, aborted: true }));
        } else {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        }
      } finally {
        activeRunIdRef.current = null;
        abortControllerRef.current = null;
        setIsStreaming(false);
        await persistSession(latestSession);
      }
    },
    [customInstruction, modelSettings, persistSession, refreshWorkspaceTree]
  );

  const handleSend = useCallback(
    async (overrideText?: string) => {
      if (isStreaming) return;
      const text = (overrideText ?? input).trim();
      if (!text && attachedFiles.length === 0) return;

      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}_user`,
        role: 'user',
        content: text || '请查看我引用的文件。',
        attachedFiles: attachedFiles.length > 0 ? [...attachedFiles] : undefined,
        timestamp: Date.now(),
      };

      const isFirst = activeSession.messages.length === 0;
      const nextTitle = isFirst
        ? text.slice(0, 32) || attachedFiles[0] || '新会话'
        : activeSession.title;

      const nextSession: SessionRecord = {
        ...activeSession,
        title: nextTitle,
        updatedAt: Date.now(),
        messages: [...activeSession.messages, userMsg],
      };

      setInput('');
      setAttachedFiles([]);
      setActiveSession(nextSession);
      await runAgentTurn(nextSession);
    },
    [activeSession, attachedFiles, input, isStreaming, runAgentTurn]
  );

  const handleSteer = useCallback(async () => {
    const steerText = input.trim();
    if (!steerText && attachedFiles.length === 0) return;
    await handleAbort();
    setTimeout(() => {
      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}_steer`,
        role: 'user',
        content: steerText,
        attachedFiles: attachedFiles.length > 0 ? [...attachedFiles] : undefined,
        timestamp: Date.now(),
      };
      setInput('');
      setAttachedFiles([]);
      setActiveSession((prev) => {
        const next: SessionRecord = {
          ...prev,
          updatedAt: Date.now(),
          messages: [...prev.messages, userMsg],
        };
        void runAgentTurn(next);
        return next;
      });
    }, 120);
  }, [attachedFiles, handleAbort, input, runAgentTurn]);

  const handleNewSession = useCallback(() => {
    if (isStreaming) {
      void handleAbort();
    }
    setActiveSession(createEmptySession(modelSettings));
    setAttachedFiles([]);
    setErrorBanner(null);
  }, [handleAbort, isStreaming, modelSettings]);

  const handleSelectSession = useCallback(
    async (id: string) => {
      if (isStreaming) {
        await handleAbort();
      }
      const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`);
      if (res.ok) {
        const data = (await res.json()) as { session: SessionRecord };
        setActiveSession(data.session);
        setErrorBanner(null);
      }
    },
    [handleAbort, isStreaming]
  );

  const handleDeleteSession = useCallback(
    async (id: string) => {
      await fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (activeSession.id === id) {
        setActiveSession(createEmptySession(modelSettings));
      }
      refreshSessions();
    },
    [activeSession.id, modelSettings, refreshSessions]
  );

  const handleRunSlashCommand = useCallback(
    (command: string) => {
      setInput('');
      switch (command) {
        case '/new':
          handleNewSession();
          break;
        case '/clear':
          setActiveSession((prev) => ({ ...prev, messages: [], updatedAt: Date.now() }));
          break;
        case '/model':
          setShowInspector(true);
          setInspectorTab('model');
          break;
        case '/readonly':
          setActiveSession((prev) => ({ ...prev, enabledTools: [...READONLY_TOOLS] }));
          break;
        case '/full':
          setActiveSession((prev) => ({ ...prev, enabledTools: [...ALL_TOOLS] }));
          break;
        case '/test':
          void handleSend('请使用 bash 运行工作区中的测试并告诉我结果；如有失败请修复。');
          break;
        case '/review':
          void handleSend('请使用只读检索工具全面审查当前工作区代码，指出潜在问题与优化点。');
          break;
      }
    },
    [handleNewSession, handleSend]
  );

  const handleAttachFile = useCallback((path: string) => {
    setAttachedFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, []);

  const handleCreateFile = useCallback(
    async (path: string, type: 'file' | 'directory') => {
      await fetch('/api/workspace/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, type, content: '' }),
      });
      await refreshWorkspaceTree(path);
      if (type === 'file') {
        await openFile(path, true);
      }
    },
    [openFile, refreshWorkspaceTree]
  );

  const handleDeleteFile = useCallback(
    async (path: string) => {
      await fetch(`/api/workspace/file?path=${encodeURIComponent(path)}`, {
        method: 'DELETE',
      });
      if (activeFilePath === path) {
        setActiveFilePath(null);
        setActiveFileContent('');
        setActiveFileMeta(null);
      }
      await refreshWorkspaceTree();
    },
    [activeFilePath, refreshWorkspaceTree]
  );

  const handleSaveFile = useCallback(
    async (path: string, content: string) => {
      await fetch('/api/workspace/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content }),
      });
      await openFile(path, false);
      await refreshWorkspaceTree(path);
    },
    [openFile, refreshWorkspaceTree]
  );

  const handleResetWorkspace = useCallback(
    async (template: WorkspaceTemplate) => {
      const res = await fetch('/api/workspace/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template }),
      });
      if (!res.ok) {
        const errData = (await res.json()) as { error?: string };
        setErrorBanner(errData.error || '无法重置当前工作区');
        return;
      }
      setActiveFilePath(null);
      setActiveFileContent('');
      setActiveFileMeta(null);
      await refreshWorkspaceTree(null);
    },
    [refreshWorkspaceTree]
  );

  const handleSelectWorkspace = useCallback(
    async (dirPath: string): Promise<string | null> => {
      try {
        const res = await fetch('/api/workspace/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: dirPath }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          workspaceRoot?: string;
          isDefaultWorkspace?: boolean;
          tree?: WorkspaceFileNode[];
          files?: string[];
          error?: string;
        };
        if (!res.ok || !data.ok) {
          return data.error || '切换本地目录失败';
        }

        const nextRoot = data.workspaceRoot || dirPath;
        const nextFiles = data.files || [];
        setWorkspaceRoot(nextRoot);
        setIsDefaultWorkspace(Boolean(data.isDefaultWorkspace));
        setFileTree(data.tree || []);
        setWorkspaceFiles(nextFiles);
        setAttachedFiles([]);
        setActiveFilePath(null);
        setActiveFileContent('');
        setActiveFileMeta(null);
        setErrorBanner(null);

        setRecentWorkspaces((prev) => {
          const updated = [nextRoot, ...prev.filter((p) => p !== nextRoot)].slice(0, 8);
          try {
            localStorage.setItem('pi_recent_workspaces', JSON.stringify(updated));
          } catch {
            // ignore
          }
          return updated;
        });

        if (nextFiles.length > 0) {
          const preferred =
            nextFiles.find((f) => f === 'README.md') ||
            nextFiles.find((f) => f === 'package.json') ||
            nextFiles[0];
          if (preferred) {
            await openFile(preferred, false);
          }
        }
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : '网络请求失败';
      }
    },
    [openFile]
  );

  const handleRunShell = useCallback(
    async (command: string) => {
      setShellRunning(true);
      try {
        const res = await fetch('/api/shell', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command }),
        });
        const data = (await res.json()) as {
          stdout?: string;
          stderr?: string;
          exitCode?: number | null;
          durationMs?: number;
          error?: string;
        };
        setShellHistory((prev) => [
          ...prev,
          {
            id: `sh_${Date.now()}`,
            command,
            stdout: data.stdout ?? '',
            stderr: data.stderr ?? data.error ?? '',
            exitCode: data.exitCode ?? null,
            durationMs: data.durationMs ?? 0,
            timestamp: Date.now(),
          },
        ]);
        await refreshWorkspaceTree();
      } finally {
        setShellRunning(false);
      }
    },
    [refreshWorkspaceTree]
  );

  const handleToggleTool = useCallback((tool: ToolName) => {
    setActiveSession((prev) => {
      const exists = prev.enabledTools.includes(tool);
      const nextTools = exists
        ? prev.enabledTools.filter((t) => t !== tool)
        : [...prev.enabledTools, tool];
      return { ...prev, enabledTools: nextTools };
    });
  }, []);

  const handleApplyToolPreset = useCallback(
    (preset: 'full' | 'compact' | 'readonly' | 'chat') => {
      setActiveSession((prev) => ({
        ...prev,
        enabledTools:
          preset === 'full'
            ? [...ALL_TOOLS]
            : preset === 'compact'
            ? [...COMPACT_TOOLS]
            : preset === 'readonly'
            ? [...READONLY_TOOLS]
            : [],
      }));
    },
    []
  );

  const detectedContextLimit = (() => {
    if (!errorBanner) return null;
    if (
      !/exceed_context_size_error|n_ctx|context_length_exceeded|exceeds the available context size|context size has been exceeded|maximum context length|context_size/i.test(
        errorBanner
      )
    ) {
      return null;
    }
    const match =
      /"n_ctx"\s*:\s*(\d+)/i.exec(errorBanner) ||
      /available context size\s*\(\s*(\d+)\s*tokens/i.exec(errorBanner) ||
      /maximum context length is\s*(\d+)/i.exec(errorBanner);
    return match ? Number(match[1]) : 8192;
  })();

  const handleRetryWithCompactBudget = useCallback(
    async (targetBudget: number, useCompactTools: boolean) => {
      if (isStreaming) return;
      const nextSettings: ModelSettings = {
        ...modelSettings,
        piSlimMode: true,
        executionMode: 'decomposed',
        contextBudget: targetBudget,
        thinkingLevel: modelSettings.thinkingLevel === 'HIGH' ? 'LOW' : modelSettings.thinkingLevel,
      };
      handleChangeModelSettings(nextSettings);

      // Strip trailing empty assistant placeholder(s) before retrying
      const cleanedMessages = [...activeSession.messages];
      while (
        cleanedMessages.length > 0 &&
        cleanedMessages[cleanedMessages.length - 1].role === 'assistant' &&
        !cleanedMessages[cleanedMessages.length - 1].content.trim() &&
        !(cleanedMessages[cleanedMessages.length - 1].toolCalls?.length)
      ) {
        cleanedMessages.pop();
      }
      if (cleanedMessages.length === 0) return;

      const nextSession: SessionRecord = {
        ...activeSession,
        ...nextSettings,
        enabledTools: useCompactTools ? [...COMPACT_TOOLS] : activeSession.enabledTools,
        messages: cleanedMessages,
        updatedAt: Date.now(),
      };
      setActiveSession(nextSession);
      await runAgentTurn(nextSession, nextSettings);
    },
    [activeSession, handleChangeModelSettings, isStreaming, modelSettings, runAgentTurn]
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 overflow-hidden">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="h-13 shrink-0 flex items-center justify-between gap-8 px-4 lg:px-6 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            handleNewSession();
          }}
          className="font-display text-base font-bold tracking-tight text-slate-950 dark:text-white whitespace-nowrap shrink-0"
        >
          pi.web
        </a>

        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600 dark:text-slate-400">
          <button
            type="button"
            onClick={() => {
              setShowInspector(true);
              setInspectorTab('file');
            }}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              showInspector && inspectorTab === 'file'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            文件检查
          </button>
          <button
            type="button"
            onClick={() => {
              setShowInspector(true);
              setInspectorTab('shell');
            }}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              showInspector && inspectorTab === 'shell'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            Web 终端
          </button>
          <button
            type="button"
            onClick={() => {
              setShowInspector(true);
              setInspectorTab('model');
            }}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              showInspector && inspectorTab === 'model'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            模型设置
          </button>
          <button
            type="button"
            onClick={() => {
              setShowInspector(true);
              setInspectorTab('tools');
            }}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              showInspector && inspectorTab === 'tools'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            工具权限
          </button>
        </nav>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setIsDark((d) => !d)}
            aria-label={isDark ? '切换到浅色模式' : '切换到深色模式'}
            className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={handleNewSession}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新建会话</span>
          </button>
        </div>
      </header>

      {/* Main 3-Pane Workspace */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {showSidebar && (
          <>
            <Sidebar
              sessions={sessions}
              activeSessionId={activeSession.id}
              onSelectSession={handleSelectSession}
              onNewSession={handleNewSession}
              onDeleteSession={handleDeleteSession}
              workspaceRoot={workspaceRoot}
              isDefaultWorkspace={isDefaultWorkspace}
              onOpenDirectoryPicker={() => setShowDirPicker(true)}
              fileTree={fileTree}
              activeFilePath={activeFilePath}
              onOpenFile={(p) => openFile(p, true)}
              onAttachFile={handleAttachFile}
              onCreateFile={handleCreateFile}
              onDeleteFile={handleDeleteFile}
              onRefreshTree={() => refreshWorkspaceTree()}
              onResetWorkspace={handleResetWorkspace}
              width={sidebarWidth}
            />
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整左侧边栏宽度"
              title="拖动调整宽度，双击恢复默认"
              onPointerDown={(e) => startResize('left', e)}
              onDoubleClick={() => resetPanelWidth('left')}
              className={`hidden md:flex relative w-1.5 -ml-[3px] -mr-[2px] shrink-0 cursor-col-resize z-20 items-center justify-center group select-none transition-colors ${
                resizingSide === 'left' ? 'bg-slate-400/25 dark:bg-slate-500/25' : ''
              }`}
            >
              <div
                className={`w-[2px] h-8 rounded-full transition-colors ${
                  resizingSide === 'left'
                    ? 'bg-slate-700 dark:bg-slate-200'
                    : 'bg-transparent group-hover:bg-slate-400 dark:group-hover:bg-slate-500'
                }`}
              />
            </div>
          </>
        )}

        <main className="flex-1 flex flex-col min-w-0 bg-slate-50 dark:bg-slate-950">
          <div className="h-10 shrink-0 flex items-center justify-between px-4 border-b border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setShowSidebar((v) => !v)}
                aria-label="切换侧边栏"
                className="p-1 rounded hover:bg-slate-200/70 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white transition-colors"
              >
                <PanelLeft className="w-3.5 h-3.5" />
              </button>
              <span className="truncate font-medium text-slate-700 dark:text-slate-300">
                {activeSession.title || '新会话'}
              </span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => {
                  setShowInspector(true);
                  setInspectorTab('model');
                }}
                className="font-mono text-[11px] truncate hover:text-slate-900 dark:hover:text-white underline-offset-2 hover:underline"
              >
                {modelSettings.engine} / {modelSettings.model}
              </button>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isStreaming && (
                <span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400 font-medium">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>实时执行中</span>
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowInspector((v) => !v)}
                aria-label="切换右侧检查面板"
                className="p-1 rounded hover:bg-slate-200/70 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white transition-colors"
              >
                <PanelRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6">
            <div className="max-w-3xl mx-auto space-y-6">
              {activeSession.messages.length === 0 ? (
                <div className="py-10 sm:py-16">
                  <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-slate-950 dark:text-white text-balance">
                    Pi 编码工作台
                  </h1>
                  <p className="mt-2.5 text-sm sm:text-[15px] text-slate-600 dark:text-slate-400 leading-relaxed max-w-2xl">
                    支持内置 Gemini、OpenAI 兼容 / 本地 Ollama，以及直接桥接本机{' '}
                    <span className="font-mono text-slate-800 dark:text-slate-200">
                      pi --mode rpc
                    </span>
                    。可在右侧「模型设置」自由修改引擎与模型参数。
                  </p>

                  <div className="mt-7 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {STARTER_PROMPTS.map((item) => (
                      <button
                        key={item.title}
                        type="button"
                        onClick={() => void handleSend(item.prompt)}
                        className="p-4 text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 hover:border-slate-400 dark:hover:border-slate-600 transition-colors"
                      >
                        <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </div>
                        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed line-clamp-2">
                          {item.prompt}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                activeSession.messages.map((msg) => (
                  <div key={msg.id} className="space-y-2.5">
                    {msg.role === 'user' ? (
                      <div className="flex justify-end">
                        <div className="max-w-[85%] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3 text-sm text-slate-900 dark:text-slate-100 shadow-2xs">
                          {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 mb-2 pb-2 border-b border-slate-100 dark:border-slate-800">
                              {msg.attachedFiles.map((f) => (
                                <button
                                  key={f}
                                  type="button"
                                  onClick={() => openFile(f, true)}
                                  className="inline-flex items-center gap-1 text-xs font-mono text-slate-600 dark:text-slate-300 hover:underline"
                                >
                                  <FileCode2 className="w-3 h-3" />
                                  <span>{f}</span>
                                </button>
                              ))}
                            </div>
                          )}
                          <div className="whitespace-pre-wrap leading-relaxed">{msg.content}</div>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {msg.planSteps && msg.planSteps.length > 0 && (
                          <DecomposedStepsPanel steps={msg.planSteps} />
                        )}

                        {msg.thinking && (
                          <ThoughtSection
                            thinking={msg.thinking}
                            streaming={isStreaming && !msg.content}
                          />
                        )}

                        {msg.toolCalls && msg.toolCalls.length > 0 && (
                          <div className="space-y-2">
                            {msg.toolCalls.map((tc) => (
                              <ToolCallBlock
                                key={tc.id}
                                toolCall={tc}
                                onOpenFile={(p) => openFile(p, true)}
                              />
                            ))}
                          </div>
                        )}

                        {msg.content && <MarkdownRenderer content={msg.content} />}

                        {msg.aborted && (
                          <div className="text-xs text-amber-600 dark:text-amber-400">
                            已由用户中断当前执行
                          </div>
                        )}

                        {msg.trace && <EngineTraceStrip trace={msg.trace} model={msg.model} />}

                        {msg.usage && (msg.usage.inputTokens || msg.usage.outputTokens) ? (
                          <div className="text-[11px] text-slate-400 dark:text-slate-500 font-mono tabular-nums pt-1">
                            输入 {msg.usage.inputTokens ?? 0} tokens · 输出{' '}
                            {msg.usage.outputTokens ?? 0} tokens
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                ))
              )}

              {errorBanner && (
                <div className="flex items-start gap-2.5 p-3.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-xs text-red-700 dark:text-red-300">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0 space-y-2.5">
                    <div className="whitespace-pre-wrap break-words leading-relaxed">
                      {errorBanner}
                    </div>
                    {detectedContextLimit !== null && (
                      <div className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-red-200/70 dark:border-red-900/50">
                        <span className="text-[11px] opacity-90">
                          可在当前 {detectedContextLimit} 上下文内自动适配：
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleRetryWithCompactBudget(detectedContextLimit, false)}
                          className="px-2.5 py-1 rounded-md bg-red-700 text-white hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500 text-[11px] font-medium transition-colors"
                        >
                          启用 {detectedContextLimit} 精简预算并重试
                        </button>
                        {activeSession.enabledTools.length > 4 && (
                          <button
                            type="button"
                            onClick={() => void handleRetryWithCompactBudget(detectedContextLimit, true)}
                            className="px-2.5 py-1 rounded-md border border-red-300 dark:border-red-800 bg-white/80 dark:bg-slate-900/70 text-red-800 dark:text-red-200 hover:bg-white dark:hover:bg-slate-900 text-[11px] font-medium transition-colors"
                          >
                            精简为 4 工具代理并重试
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          </div>

          <div className="shrink-0 px-4 sm:px-8 pb-4 pt-2 bg-gradient-to-t from-slate-50 via-slate-50 dark:from-slate-950 dark:via-slate-950 to-transparent">
            <div className="max-w-3xl mx-auto">
              <PromptComposer
                input={input}
                onChangeInput={setInput}
                attachedFiles={attachedFiles}
                onRemoveAttachedFile={(p) =>
                  setAttachedFiles((prev) => prev.filter((item) => item !== p))
                }
                onAttachFile={handleAttachFile}
                workspaceFiles={workspaceFiles}
                isStreaming={isStreaming}
                onSend={handleSend}
                onAbort={handleAbort}
                onSteer={handleSteer}
                onRunSlashCommand={handleRunSlashCommand}
                engine={modelSettings.engine}
                model={modelSettings.model}
                thinkingLevel={modelSettings.thinkingLevel}
                onChangeThinkingLevel={(thinkingLevel) =>
                  handleChangeModelSettings({ thinkingLevel })
                }
                executionMode={
                  (modelSettings.executionMode ??
                    (modelSettings.engine === 'gemini' ? 'single' : 'decomposed')) as ExecutionMode
                }
                onChangeExecutionMode={(executionMode) =>
                  handleChangeModelSettings({ executionMode })
                }
                enabledTools={activeSession.enabledTools}
                onOpenModelTab={() => {
                  setShowInspector(true);
                  setInspectorTab('model');
                }}
                onOpenToolsTab={() => {
                  setShowInspector(true);
                  setInspectorTab('tools');
                }}
              />
            </div>
          </div>
        </main>

        {showInspector && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整右侧面板宽度"
              title="拖动调整宽度，双击恢复默认"
              onPointerDown={(e) => startResize('right', e)}
              onDoubleClick={() => resetPanelWidth('right')}
              className={`hidden md:flex relative w-1.5 -ml-[2px] -mr-[3px] shrink-0 cursor-col-resize z-20 items-center justify-center group select-none transition-colors ${
                resizingSide === 'right' ? 'bg-slate-400/25 dark:bg-slate-500/25' : ''
              }`}
            >
              <div
                className={`w-[2px] h-8 rounded-full transition-colors ${
                  resizingSide === 'right'
                    ? 'bg-slate-700 dark:bg-slate-200'
                    : 'bg-transparent group-hover:bg-slate-400 dark:group-hover:bg-slate-500'
                }`}
              />
            </div>
            <InspectorPanel
              activeTab={inspectorTab}
              onChangeTab={setInspectorTab}
              onClose={() => setShowInspector(false)}
              filePath={activeFilePath}
              fileContent={activeFileContent}
              fileMeta={activeFileMeta}
              fileLoading={fileLoading}
              onSaveFile={handleSaveFile}
              onAttachFile={handleAttachFile}
              shellHistory={shellHistory}
              shellRunning={shellRunning}
              onRunShell={handleRunShell}
              onClearShell={() => setShellHistory([])}
              modelSettings={modelSettings}
              onChangeModelSettings={handleChangeModelSettings}
              engineStatus={engineStatus}
              onRefreshEngineStatus={refreshEngineStatus}
              enabledTools={activeSession.enabledTools}
              onToggleTool={handleToggleTool}
              onApplyToolPreset={handleApplyToolPreset}
              customInstruction={customInstruction}
              onChangeCustomInstruction={setCustomInstruction}
              width={inspectorWidth}
            />
          </>
        )}
      </div>

      <DirectoryPickerModal
        open={showDirPicker}
        currentWorkspaceRoot={workspaceRoot}
        recentWorkspaces={recentWorkspaces}
        onClose={() => setShowDirPicker(false)}
        onSelectWorkspace={handleSelectWorkspace}
      />
    </div>
  );
}
