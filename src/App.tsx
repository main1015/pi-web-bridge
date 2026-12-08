import { Suspense, lazy, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Columns2,
  Cpu,
  Database,
  FileCode2,
  GitBranch,
  Loader2,
  LocateFixed,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { ChangedFilesCard } from './components/ChangedFilesCard';
import { ChatLocator } from './components/ChatLocator';
import { DirectoryPickerModal } from './components/DirectoryPickerModal';
import { InspectorPanel, type InspectorTab } from './components/InspectorPanel';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { PromptComposer } from './components/PromptComposer';
import { QuickOpenModal } from './components/QuickOpenModal';
import { Sidebar } from './components/Sidebar';
import { StreamingShellDrawer } from './components/StreamingShellDrawer';
import { ToolCallBlock } from './components/ToolCallBlock';
import type {
  ChatImageAttachment,
  ChatMessage,
  CheckpointRecord,
  DecomposedStep,
  DiffReviewState,
  EditorTab,
  EngineStatus,
  EngineTrace,
  ExecutionMode,
  GitCommitDetail,
  GitCommitSummary,
  GitDiffFileEntry,
  ModelSettings,
  SessionRecord,
  SessionSummary,
  ShellHistoryEntry,
  StorageConfig,
  StorageStatusSnapshot,
  ToolCallEvent,
  ToolName,
  WorkbenchLayoutMode,
  WorkspaceFileNode,
  WorkspaceTemplate,
} from './types/pi';

const MonacoWorkbench = lazy(() =>
  import('./components/MonacoWorkbench').then((m) => ({ default: m.MonacoWorkbench }))
);

const MAX_CHAT_IMAGES = 6;

async function readImageAttachmentFromFile(file: File): Promise<ChatImageAttachment> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`读取图片失败: ${file.name}`));
    reader.readAsDataURL(file);
  });

  const base64Original = dataUrl.split(',')[1] || '';
  const dims = await new Promise<{ width: number; height: number } | null>((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });

  const mimeType = file.type || 'image/png';
  const needsResize =
    file.size > 2 * 1024 * 1024 ||
    (dims !== null && (dims.width > 2200 || dims.height > 2200));

  if (needsResize && dims && mimeType !== 'image/gif') {
    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(dims.width, dims.height));
    const targetW = Math.max(1, Math.round(dims.width * scale));
    const targetH = Math.max(1, Math.round(dims.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('图片解码失败'));
        el.src = dataUrl;
      });
      ctx.drawImage(imgEl, 0, 0, targetW, targetH);
      const outMime = mimeType === 'image/webp' ? 'image/webp' : 'image/jpeg';
      const compressedUrl = canvas.toDataURL(outMime, 0.88);
      const compressedBase64 = compressedUrl.split(',')[1] || base64Original;
      return {
        id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || `screenshot_${Date.now()}.jpg`,
        mimeType: outMime,
        data: compressedBase64,
        sizeBytes: Math.floor((compressedBase64.length * 3) / 4),
        width: targetW,
        height: targetH,
      };
    }
  }

  return {
    id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: file.name || `image_${Date.now()}.png`,
    mimeType,
    data: base64Original,
    sizeBytes: file.size || Math.floor((base64Original.length * 3) / 4),
    width: dims?.width,
    height: dims?.height,
  };
}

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

function detectLanguage(filePath: string): string {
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

function formatCacheRouteHint(trace: EngineTrace): string {
  const parts: string[] = [];
  if (trace.bypassedCache) {
    parts.push('已绕过缓存强制重读');
  } else if (trace.routeKind === 'dir-check') {
    parts.push('目录/产物直答 · 0 源码精读');
  } else if (trace.routeKind === 'follow-up') {
    parts.push('会话上文直答 · 跳过重读');
  } else if (trace.routeKind === 'cache-hit') {
    parts.push(
      `命中本地存储 ${trace.cacheHitFiles ?? 0} 文件 / ${trace.cacheHitSlices ?? 0} 摘要`
    );
  } else if (trace.cacheHitSlices && trace.cacheHitSlices > 0) {
    parts.push(`增量复用 ${trace.cacheHitSlices} 摘要 · 新读 ${trace.freshlyReadSlices ?? 0}`);
  }
  if (trace.skippedSubCalls && trace.skippedSubCalls > 0) {
    parts.push(`节省 ${trace.skippedSubCalls} 次调用`);
  }
  return parts.join(' · ');
}

function EngineTraceStrip({ trace, model }: { trace: EngineTrace; model?: string }) {
  const [open, setOpen] = useState(false);
  const cacheHint = formatCacheRouteHint(trace);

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
        {cacheHint ? ` · ${cacheHint}` : ''}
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
            {trace.pooled ? 'Pi 长驻会话池' : '经由本地 pi CLI'}
          </span>
          {trace.subRunsCount && trace.subRunsCount > 1 && (
            <>
              <span aria-hidden="true">·</span>
              <span>拆解 {trace.subRunsCount} 步</span>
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
            ? `${trace.rpcEvents.length} 步 RPC`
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
          {cacheHint && (
            <div className="break-words text-emerald-700 dark:text-emerald-400">
              <span className="text-slate-400 dark:text-slate-500">知识存储命中：</span>
              {cacheHint}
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

type RightDrawerTab = 'chat' | InspectorTab;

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
  const [layoutMode, setLayoutMode] = useState<WorkbenchLayoutMode>('split');
  const [rightTab, setRightTab] = useState<RightDrawerTab>('chat');
  const [showTerminal, setShowTerminal] = useState(false);
  const [showQuickOpen, setShowQuickOpen] = useState(false);

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('pi_sidebar_width'));
      if (Number.isFinite(saved) && saved >= 180 && saved <= 480) return saved;
    } catch {
      // ignore
    }
    return 248;
  });
  const [agentWidth, setAgentWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('pi_agent_width'));
      if (Number.isFinite(saved) && saved >= 340 && saved <= 860) return saved;
    } catch {
      // ignore
    }
    return 480;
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
      const startWidth = side === 'left' ? sidebarWidth : agentWidth;
      let latestWidth = startWidth;

      setResizingSide(side);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMove = (ev: PointerEvent) => {
        const minCenter = 300;
        if (side === 'left') {
          const maxAllowed = Math.max(
            200,
            Math.min(480, window.innerWidth - (layoutMode === 'split' ? agentWidth : 0) - minCenter)
          );
          latestWidth = Math.round(
            Math.min(maxAllowed, Math.max(180, startWidth + (ev.clientX - startX)))
          );
          setSidebarWidth(latestWidth);
        } else {
          const maxAllowed = Math.max(
            340,
            Math.min(860, window.innerWidth - (showSidebar ? sidebarWidth : 0) - minCenter)
          );
          latestWidth = Math.round(
            Math.min(maxAllowed, Math.max(340, startWidth + (startX - ev.clientX)))
          );
          setAgentWidth(latestWidth);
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
            side === 'left' ? 'pi_sidebar_width' : 'pi_agent_width',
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
    [agentWidth, layoutMode, showSidebar, sidebarWidth]
  );

  const resetPanelWidth = useCallback((side: 'left' | 'right') => {
    const def = side === 'left' ? 248 : 480;
    if (side === 'left') {
      setSidebarWidth(def);
    } else {
      setAgentWidth(def);
    }
    try {
      localStorage.setItem(side === 'left' ? 'pi_sidebar_width' : 'pi_agent_width', String(def));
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

  // Multi-tab Monaco Editor State
  const [openTabs, setOpenTabs] = useState<EditorTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const openTabsRef = useRef<EditorTab[]>([]);
  openTabsRef.current = openTabs;

  // Visual Diff Review, Git History & Checkpoint Rollback State
  const [diffReview, setDiffReview] = useState<DiffReviewState | null>(null);
  const [activeDiffCheckpoint, setActiveDiffCheckpoint] = useState<CheckpointRecord | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [fileHistoryPath, setFileHistoryPath] = useState<string | null>(null);
  const [gitRefreshTrigger, setGitRefreshTrigger] = useState(0);

  const [input, setInput] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [attachedImages, setAttachedImages] = useState<ChatImageAttachment[]>([]);
  const [previewImage, setPreviewImage] = useState<{
    src: string;
    name: string;
    sizeBytes?: number;
    width?: number;
    height?: number;
  } | null>(null);
  const [customInstruction, setCustomInstruction] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Streaming Shell Drawer State
  const [shellHistory, setShellHistory] = useState<ShellHistoryEntry[]>([]);
  const [runningShellRunId, setRunningShellRunId] = useState<string | null>(null);
  const shellEventSourceRef = useRef<EventSource | null>(null);

  const activeRunIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const messageNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const shouldAutoScrollRef = useRef(true);
  const highlightTimerRef = useRef<number | null>(null);

  const [isNearBottom, setIsNearBottom] = useState(true);
  const [showChatLocator, setShowChatLocator] = useState(false);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  const [storageStatus, setStorageStatus] = useState<StorageStatusSnapshot | null>(null);
  const [loadingStorage, setLoadingStorage] = useState(false);
  const [bypassCache, setBypassCache] = useState(false);

  useEffect(() => {
    return () => {
      shellEventSourceRef.current?.close();
      if (highlightTimerRef.current) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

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

  const refreshStorageStatus = useCallback(async () => {
    setLoadingStorage(true);
    try {
      const res = await fetch('/api/storage/status');
      if (res.ok) {
        const data = (await res.json()) as { status?: StorageStatusSnapshot };
        if (data.status) setStorageStatus(data.status);
      }
    } catch {
      // ignore
    } finally {
      setLoadingStorage(false);
    }
  }, []);

  const handleSaveStorageConfig = useCallback(
    async (params: {
      config: Partial<StorageConfig>;
      applyAsDefault: boolean;
      migrateExisting: boolean;
    }): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/storage/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const data = (await res.json()) as { ok?: boolean; status?: StorageStatusSnapshot; error?: string };
        if (!res.ok) {
          return { ok: false, error: data.error || '保存配置失败' };
        }
        if (data.status) setStorageStatus(data.status);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '网络请求失败' };
      }
    },
    []
  );

  const handleResetStorageConfig = useCallback(async () => {
    const res = await fetch('/api/storage/config/reset', { method: 'POST' });
    if (res.ok) {
      const data = (await res.json()) as { status?: StorageStatusSnapshot };
      if (data.status) setStorageStatus(data.status);
    }
  }, []);

  const handleRebuildStorageIndex = useCallback(async (targetPath?: string) => {
    const res = await fetch('/api/storage/rebuild', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: targetPath }),
    });
    if (!res.ok) {
      const err = (await res.json()) as { error?: string };
      throw new Error(err.error || '重建索引失败');
    }
    const data = (await res.json()) as { status?: StorageStatusSnapshot };
    if (data.status) setStorageStatus(data.status);
  }, []);

  const handleClearStorageCache = useCallback(
    async (mode: 'all' | 'expired' | 'file', targetPath?: string) => {
      const res = await fetch('/api/storage/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, path: targetPath }),
      });
      if (res.ok) {
        const data = (await res.json()) as { status?: StorageStatusSnapshot };
        if (data.status) setStorageStatus(data.status);
      }
    },
    []
  );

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

  const openFile = useCallback(
    async (relPath: string, options?: { line?: number; focusEditor?: boolean }) => {
      if (options?.focusEditor !== false) {
        setDiffReview(null);
        setActiveDiffCheckpoint(null);
        setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
      }

      const existing = openTabsRef.current.find((t) => t.path === relPath);
      setActiveTabPath(relPath);

      if (existing) {
        if (options?.line) {
          setOpenTabs((prev) =>
            prev.map((t) => (t.path === relPath ? { ...t, revealLine: options.line } : t))
          );
        }
        return;
      }

      const language = detectLanguage(relPath);
      setOpenTabs((prev) => [
        ...prev,
        {
          path: relPath,
          content: '',
          savedContent: '',
          language,
          loading: true,
          revealLine: options?.line,
        },
      ]);

      try {
        const res = await fetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`);
        if (res.ok) {
          const data = (await res.json()) as { content: string };
          setOpenTabs((prev) =>
            prev.map((t) =>
              t.path === relPath
                ? {
                    ...t,
                    content: data.content,
                    savedContent: data.content,
                    loading: false,
                    revealLine: options?.line ?? t.revealLine,
                  }
                : t
            )
          );
        } else {
          setOpenTabs((prev) => prev.filter((t) => t.path !== relPath));
        }
      } catch {
        setOpenTabs((prev) => prev.filter((t) => t.path !== relPath));
      }
    },
    []
  );

  const reloadCleanOpenTabs = useCallback(async () => {
    const cleanPaths = openTabsRef.current
      .filter((t) => t.content === t.savedContent && !t.loading)
      .map((t) => t.path);

    for (const relPath of cleanPaths) {
      try {
        const res = await fetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`);
        if (res.ok) {
          const data = (await res.json()) as { content: string };
          setOpenTabs((prev) =>
            prev.map((t) =>
              t.path === relPath && t.content === t.savedContent
                ? { ...t, content: data.content, savedContent: data.content }
                : t
            )
          );
        }
      } catch {
        // ignore missing or deleted file
      }
    }
  }, []);

  const refreshWorkspaceTree = useCallback(
    async (preferPath?: string | null) => {
      try {
        const res = await fetch('/api/workspace/tree');
        if (res.ok) {
          const data = (await res.json()) as {
            workspaceRoot?: string;
            isDefaultWorkspace?: boolean;
            tree: WorkspaceFileNode[];
            files: string[];
          };
          if (data.workspaceRoot) setWorkspaceRoot(data.workspaceRoot);
          if (typeof data.isDefaultWorkspace === 'boolean') {
            setIsDefaultWorkspace(data.isDefaultWorkspace);
          }
          setFileTree(data.tree || []);
          const files = data.files || [];
          setWorkspaceFiles(files);

          // Prune tabs for files deleted on disk (unless dirty)
          setOpenTabs((prev) =>
            prev.filter((t) => files.includes(t.path) || t.content !== t.savedContent)
          );

          await reloadCleanOpenTabs();

          if (preferPath && files.includes(preferPath)) {
            await openFile(preferPath, { focusEditor: false });
          } else if (openTabsRef.current.length === 0 && files.length > 0) {
            const preferred =
              files.find((f) => f === 'src/math.mjs') ||
              files.find((f) => f === 'README.md') ||
              files[0];
            if (preferred) {
              await openFile(preferred, { focusEditor: false });
            }
          }
          setGitRefreshTrigger((n) => n + 1);
        }
      } catch {
        // ignore
      }
    },
    [openFile, reloadCleanOpenTabs]
  );

  useEffect(() => {
    refreshSessions();
    refreshWorkspaceTree();
    refreshEngineStatus(modelSettings.piCommand);
    refreshStorageStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkChatScrollPosition = useCallback(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceToBottom < 72;
    shouldAutoScrollRef.current = nearBottom;
    setIsNearBottom(nearBottom);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    shouldAutoScrollRef.current = true;
    setIsNearBottom(true);
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior });
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior });
    }
  }, []);

  const scrollToTop = useCallback(() => {
    shouldAutoScrollRef.current = false;
    setIsNearBottom(false);
    chatScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const jumpToMessage = useCallback((messageId: string) => {
    const target = messageNodeRefs.current.get(messageId);
    if (!target) return;
    shouldAutoScrollRef.current = false;
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setHighlightedMsgId(messageId);
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMsgId((curr) => (curr === messageId ? null : curr));
    }, 1800);
    setTimeout(() => {
      checkChatScrollPosition();
    }, 350);
  }, [checkChatScrollPosition]);

  useEffect(() => {
    if (rightTab !== 'chat') return;
    if (shouldAutoScrollRef.current) {
      const el = chatScrollRef.current;
      if (el) {
        el.scrollTo({ top: el.scrollHeight, behavior: isStreaming ? 'auto' : 'smooth' });
      }
      setIsNearBottom(true);
    } else {
      checkChatScrollPosition();
    }
  }, [activeSession.messages, checkChatScrollPosition, isStreaming, rightTab]);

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
    try {
      await fetch('/api/agent/abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId, sessionId: activeSession.id }),
      });
    } catch {
      // ignore
    }
  }, [activeSession.id]);

  // Global keyboard shortcuts: Esc (close lightbox / abort stream) + Cmd/Ctrl+P (Quick Open)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setShowQuickOpen((v) => !v);
        return;
      }
      if (e.key === 'Escape' && previewImage) {
        e.preventDefault();
        setPreviewImage(null);
        return;
      }
      if (e.key === 'Escape' && isStreaming && !showQuickOpen) {
        void handleAbort();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleAbort, isStreaming, previewImage, showQuickOpen]);

  const runAgentTurn = useCallback(
    async (
      sessionSnapshot: SessionRecord,
      overrideSettings?: ModelSettings,
      options?: { bypassCache?: boolean }
    ) => {
      const effectiveSettings = overrideSettings ?? modelSettings;
      const shouldBypassCache = options?.bypassCache ?? bypassCache;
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
        bypassedCache: shouldBypassCache || undefined,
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
            sessionId: sessionSnapshot.id,
            engine: effectiveSettings.engine,
            executionMode:
              effectiveSettings.executionMode ??
              (effectiveSettings.engine === 'gemini' ? 'single' : 'decomposed'),
            bypassCache: shouldBypassCache,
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
              void refreshWorkspaceTree();
            } else if (eventName === 'checkpoint') {
              const checkpoint = payload.checkpoint as CheckpointRecord | undefined;
              if (checkpoint && checkpoint.changedFiles.length > 0) {
                updateAssistant((m) => ({ ...m, checkpoint }));
                void refreshWorkspaceTree();
              }
            } else if (eventName === 'plan_update') {
              const planSteps = (payload.steps ?? []) as DecomposedStep[];
              updateAssistant((m) => ({ ...m, planSteps }));
            } else if (eventName === 'engine_trace') {
              const trace = payload as unknown as EngineTrace;
              updateAssistant((m) => ({ ...m, trace }));
            } else if (eventName === 'image_attachment') {
              const image = payload.image as ChatImageAttachment | undefined;
              if (image && image.data && image.mimeType) {
                updateAssistant((m) => {
                  const existing = m.attachedImages ?? [];
                  if (existing.some((item) => item.id === image.id)) return m;
                  return {
                    ...m,
                    attachedImages: [...existing, image],
                  };
                });
              }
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
        void refreshStorageStatus();
      }
    },
    [bypassCache, customInstruction, modelSettings, persistSession, refreshStorageStatus, refreshWorkspaceTree]
  );

  const handleForceRereadAssistantMessage = useCallback(
    async (assistantMsgId: string) => {
      if (isStreaming) return;
      const idx = activeSession.messages.findIndex((m) => m.id === assistantMsgId);
      if (idx <= 0) return;
      const slicedMessages = activeSession.messages.slice(0, idx);
      const nextSession: SessionRecord = {
        ...activeSession,
        updatedAt: Date.now(),
        messages: slicedMessages,
      };
      setActiveSession(nextSession);
      await runAgentTurn(nextSession, undefined, { bypassCache: true });
    },
    [activeSession, isStreaming, runAgentTurn]
  );

  const handleAddImages = useCallback(
    async (filesInput: FileList | File[]) => {
      const files = Array.from(filesInput).filter((f) => f.type.startsWith('image/'));
      if (files.length === 0) return;
      const remainingSlots = MAX_CHAT_IMAGES - attachedImages.length;
      if (remainingSlots <= 0) {
        setErrorBanner(`单条消息最多附带 ${MAX_CHAT_IMAGES} 张图片。`);
        return;
      }
      const selected = files.slice(0, remainingSlots);
      try {
        const processed = await Promise.all(selected.map((f) => readImageAttachmentFromFile(f)));
        setAttachedImages((prev) => [...prev, ...processed].slice(0, MAX_CHAT_IMAGES));
        if (files.length > remainingSlots) {
          setErrorBanner(`已添加前 ${remainingSlots} 张图片（单条消息上限 ${MAX_CHAT_IMAGES} 张）。`);
        }
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : '读取图片失败');
      }
    },
    [attachedImages.length]
  );

  const handleSend = useCallback(
    async (overrideText?: string) => {
      if (isStreaming) return;
      const text = (overrideText ?? input).trim();
      if (!text && attachedFiles.length === 0 && attachedImages.length === 0) return;

      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}_user`,
        role: 'user',
        content:
          text ||
          (attachedImages.length > 0 ? '请查看我附带的图片。' : '请查看我引用的文件。'),
        attachedFiles: attachedFiles.length > 0 ? [...attachedFiles] : undefined,
        attachedImages: attachedImages.length > 0 ? [...attachedImages] : undefined,
        timestamp: Date.now(),
      };

      const isFirst = activeSession.messages.length === 0;
      const nextTitle = isFirst
        ? text.slice(0, 32) ||
          attachedFiles[0] ||
          (attachedImages.length > 0 ? `图片分析 (${attachedImages.length})` : '新会话')
        : activeSession.title;

      const nextSession: SessionRecord = {
        ...activeSession,
        title: nextTitle,
        updatedAt: Date.now(),
        messages: [...activeSession.messages, userMsg],
      };

      setInput('');
      setAttachedFiles([]);
      setAttachedImages([]);
      setRightTab('chat');
      shouldAutoScrollRef.current = true;
      setIsNearBottom(true);
      setActiveSession(nextSession);
      await runAgentTurn(nextSession);
    },
    [activeSession, attachedFiles, attachedImages, input, isStreaming, runAgentTurn]
  );

  const handleSteer = useCallback(async () => {
    const steerText = input.trim();
    if (!steerText && attachedFiles.length === 0 && attachedImages.length === 0) return;

    const effectiveMode: ExecutionMode =
      modelSettings.executionMode ?? (modelSettings.engine === 'gemini' ? 'single' : 'decomposed');

    // Attempt true in-place RPC steer when running in pooled Pi RPC single-turn mode
    if (
      isStreaming &&
      modelSettings.engine === 'pi-rpc' &&
      effectiveMode === 'single' &&
      (steerText || attachedImages.length > 0)
    ) {
      try {
        const res = await fetch('/api/agent/steer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: activeSession.id,
            message: steerText,
            images: attachedImages.length > 0 ? attachedImages : undefined,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { steeredInPlace?: boolean };
          if (data.steeredInPlace) {
            const steerNote: ChatMessage = {
              id: `msg_${Date.now()}_steer_live`,
              role: 'user',
              content: `[实时引导] ${steerText || '请查看附带截图并继续处理。'}`,
              attachedFiles: attachedFiles.length > 0 ? [...attachedFiles] : undefined,
              attachedImages: attachedImages.length > 0 ? [...attachedImages] : undefined,
              timestamp: Date.now(),
            };
            setInput('');
            setAttachedFiles([]);
            setAttachedImages([]);
            setActiveSession((prev) => {
              const msgs = [...prev.messages];
              const last = msgs[msgs.length - 1];
              if (last && last.role === 'assistant') {
                msgs.splice(msgs.length - 1, 0, steerNote);
              } else {
                msgs.push(steerNote);
              }
              return { ...prev, updatedAt: Date.now(), messages: msgs };
            });
            return;
          }
        }
      } catch {
        // fall through to abort + resend
      }
    }

    const pendingFiles = [...attachedFiles];
    const pendingImages = [...attachedImages];
    await handleAbort();
    setTimeout(() => {
      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}_steer`,
        role: 'user',
        content: steerText || (pendingImages.length > 0 ? '请查看我附带的图片并继续处理。' : ''),
        attachedFiles: pendingFiles.length > 0 ? pendingFiles : undefined,
        attachedImages: pendingImages.length > 0 ? pendingImages : undefined,
        timestamp: Date.now(),
      };
      setInput('');
      setAttachedFiles([]);
      setAttachedImages([]);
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
  }, [
    activeSession.id,
    attachedFiles,
    attachedImages,
    handleAbort,
    input,
    isStreaming,
    modelSettings.engine,
    modelSettings.executionMode,
    runAgentTurn,
  ]);

  const handleNewSession = useCallback(() => {
    if (isStreaming) {
      void handleAbort();
    }
    setActiveSession(createEmptySession(modelSettings));
    setAttachedFiles([]);
    setAttachedImages([]);
    setErrorBanner(null);
    setShowChatLocator(false);
    setHighlightedMsgId(null);
    shouldAutoScrollRef.current = true;
    setIsNearBottom(true);
    setRightTab('chat');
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
        setAttachedImages([]);
        setErrorBanner(null);
        setShowChatLocator(false);
        setHighlightedMsgId(null);
        shouldAutoScrollRef.current = true;
        setIsNearBottom(true);
        setRightTab('chat');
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
          setLayoutMode((prev) => (prev === 'editor' ? 'split' : prev));
          setRightTab('model');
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
    setRightTab('chat');
    setLayoutMode((prev) => (prev === 'editor' ? 'split' : prev));
  }, []);

  const handleReferenceSelection = useCallback(
    (path: string, startLine: number, endLine: number, snippet: string) => {
      setAttachedFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
      const lineRef = `@${path}#L${startLine}-L${endLine}`;
      const trimmedSnippet = snippet.split('\n').slice(0, 20).join('\n');
      const block = `${lineRef}\n\`\`\`\n${trimmedSnippet}\n\`\`\`\n`;
      setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${block}` : block));
      setRightTab('chat');
      setLayoutMode((prev) => (prev === 'editor' ? 'split' : prev));
    },
    []
  );

  const handleCreateFile = useCallback(
    async (path: string, type: 'file' | 'directory') => {
      await fetch('/api/workspace/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, type, content: '' }),
      });
      await refreshWorkspaceTree(type === 'file' ? path : undefined);
      void refreshStorageStatus();
      if (type === 'file') {
        await openFile(path, { focusEditor: true });
      }
    },
    [openFile, refreshStorageStatus, refreshWorkspaceTree]
  );

  const handleDeleteFile = useCallback(
    async (path: string) => {
      await fetch(`/api/workspace/file?path=${encodeURIComponent(path)}`, {
        method: 'DELETE',
      });
      setOpenTabs((prev) => {
        const next = prev.filter((t) => t.path !== path);
        if (activeTabPath === path) {
          setActiveTabPath(next[next.length - 1]?.path ?? null);
        }
        return next;
      });
      await refreshWorkspaceTree();
      void refreshStorageStatus();
    },
    [activeTabPath, refreshStorageStatus, refreshWorkspaceTree]
  );

  const handleChangeTabContent = useCallback((path: string, value: string) => {
    setOpenTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content: value } : t)));
  }, []);

  const handleSaveTab = useCallback(
    async (path: string) => {
      const tab = openTabsRef.current.find((t) => t.path === path);
      if (!tab) return;
      const res = await fetch('/api/workspace/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content: tab.content }),
      });
      if (res.ok) {
        setOpenTabs((prev) =>
          prev.map((t) => (t.path === path ? { ...t, savedContent: tab.content } : t))
        );
        await refreshWorkspaceTree();
        void refreshStorageStatus();
      }
    },
    [refreshStorageStatus, refreshWorkspaceTree]
  );

  const handleCloseTab = useCallback(
    (path: string) => {
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === path);
        const next = prev.filter((t) => t.path !== path);
        if (activeTabPath === path) {
          const fallback = next[Math.min(idx, next.length - 1)]?.path ?? null;
          setActiveTabPath(fallback);
        }
        return next;
      });
    },
    [activeTabPath]
  );

  const handleCloseOtherTabs = useCallback((keepPath: string) => {
    setOpenTabs((prev) => prev.filter((t) => t.path === keepPath));
    setActiveTabPath(keepPath);
  }, []);

  const handleOpenDiffForCheckpoint = useCallback(
    (checkpoint: CheckpointRecord, filePath?: string) => {
      const target =
        (filePath
          ? checkpoint.changedFiles.find((f) => f.path === filePath)
          : checkpoint.changedFiles[0]) ?? checkpoint.changedFiles[0];
      if (!target) return;
      setActiveDiffCheckpoint(checkpoint);
      setDiffReview({
        kind: 'checkpoint',
        checkpointId: checkpoint.id,
        path: target.path,
        originalContent: target.beforeContent,
        modifiedContent: target.afterContent,
        label: checkpoint.label,
      });
      setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
    },
    []
  );

  const handleOpenWorkingDiff = useCallback(async (file: GitDiffFileEntry) => {
    try {
      const params = new URLSearchParams({
        mode: 'working',
        path: file.path,
        staged: file.staged ? '1' : '0',
      });
      const res = await fetch(`/api/git/diff?${params.toString()}`);
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorBanner(err.error || '无法读取工作区 Git Diff');
        return;
      }
      const data = (await res.json()) as {
        path: string;
        originalContent: string;
        modifiedContent: string;
        originalLabel: string;
        modifiedLabel: string;
        isBinary: boolean;
      };
      setActiveDiffCheckpoint(null);
      setDiffReview({
        kind: 'git-working',
        gitFiles: [file],
        path: data.path,
        originalContent: data.originalContent,
        modifiedContent: data.modifiedContent,
        originalLabel: data.originalLabel,
        modifiedLabel: data.modifiedLabel,
        isBinary: data.isBinary,
      });
      setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : '读取 Git Diff 失败');
    }
  }, []);

  const handleOpenCommitFileDiff = useCallback(
    async (commit: GitCommitDetail, file: GitDiffFileEntry) => {
      try {
        const params = new URLSearchParams({
          mode: 'commit',
          hash: commit.hash,
          path: file.path,
        });
        if (file.oldPath) {
          params.set('oldPath', file.oldPath);
        }
        const res = await fetch(`/api/git/diff?${params.toString()}`);
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          setErrorBanner(err.error || '无法读取提交 Git Diff');
          return;
        }
        const data = (await res.json()) as {
          path: string;
          originalContent: string;
          modifiedContent: string;
          originalLabel: string;
          modifiedLabel: string;
          isBinary: boolean;
        };
        setActiveDiffCheckpoint(null);
        setDiffReview({
          kind: 'git-commit',
          commitHash: commit.hash,
          commitSubject: commit.subject,
          gitFiles: commit.files,
          path: data.path,
          originalContent: data.originalContent,
          modifiedContent: data.modifiedContent,
          originalLabel: data.originalLabel,
          modifiedLabel: data.modifiedLabel,
          isBinary: data.isBinary,
        });
        setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : '读取 Git Diff 失败');
      }
    },
    []
  );

  const handleSelectGitDiffFile = useCallback(
    async (file: GitDiffFileEntry) => {
      if (!diffReview) return;
      if (diffReview.kind === 'git-working') {
        await handleOpenWorkingDiff(file);
        return;
      }
      if (!diffReview.commitHash) return;
      try {
        const params = new URLSearchParams({
          mode: 'commit',
          hash: diffReview.commitHash,
          path: file.path,
        });
        if (file.oldPath) {
          params.set('oldPath', file.oldPath);
        }
        const res = await fetch(`/api/git/diff?${params.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          path: string;
          originalContent: string;
          modifiedContent: string;
          originalLabel: string;
          modifiedLabel: string;
          isBinary: boolean;
        };
        setDiffReview((prev) =>
          prev
            ? {
                ...prev,
                path: data.path,
                originalContent: data.originalContent,
                modifiedContent: data.modifiedContent,
                originalLabel: data.originalLabel,
                modifiedLabel: data.modifiedLabel,
                isBinary: data.isBinary,
              }
            : null
        );
      } catch {
        // ignore
      }
    },
    [diffReview, handleOpenWorkingDiff]
  );

  const handleOpenFileCommitDiff = useCallback(
    async (
      commit: GitCommitSummary,
      filePath: string,
      mode: 'commit' | 'commit-vs-working'
    ) => {
      const targetPath = commit.filePathAtCommit || filePath;
      try {
        const params = new URLSearchParams({
          mode,
          hash: commit.hash,
          path: targetPath,
        });
        if (mode === 'commit' && commit.oldFilePathAtCommit) {
          params.set('oldPath', commit.oldFilePathAtCommit);
        }
        const res = await fetch(`/api/git/diff?${params.toString()}`);
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          setErrorBanner(err.error || '无法读取该文件历史 Diff');
          return;
        }
        const data = (await res.json()) as {
          path: string;
          originalContent: string;
          modifiedContent: string;
          originalLabel: string;
          modifiedLabel: string;
          isBinary: boolean;
        };
        setActiveDiffCheckpoint(null);
        setDiffReview({
          kind: 'git-file',
          commitHash: commit.hash,
          commitSubject: commit.subject,
          path: data.path,
          originalContent: data.originalContent,
          modifiedContent: data.modifiedContent,
          originalLabel: data.originalLabel,
          modifiedLabel: data.modifiedLabel,
          isBinary: data.isBinary,
        });
        setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : '读取 Git Diff 失败');
      }
    },
    []
  );

  const handleOpenFileHistory = useCallback(
    (relPath: string) => {
      setFileHistoryPath(relPath);
      setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
      if (!diffReview) {
        void openFile(relPath, { focusEditor: true });
      }
    },
    [diffReview, openFile]
  );

  const handleRollbackCheckpoint = useCallback(
    async (checkpointId: string, filePath?: string) => {
      setRollingBack(true);
      try {
        const res = await fetch('/api/checkpoints/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checkpointId, path: filePath }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          checkpoint?: CheckpointRecord;
          restoredPaths?: string[];
          error?: string;
        };
        if (!res.ok || !data.ok) {
          setErrorBanner(data.error || '回滚检查点失败');
          return;
        }
        if (data.checkpoint) {
          setActiveSession((prev) => ({
            ...prev,
            messages: prev.messages.map((m) =>
              m.checkpoint?.id === checkpointId ? { ...m, checkpoint: data.checkpoint } : m
            ),
          }));
          if (!filePath || data.checkpoint.rolledBack) {
            setDiffReview(null);
            setActiveDiffCheckpoint(null);
          } else {
            setActiveDiffCheckpoint(data.checkpoint);
          }
        }
        await refreshWorkspaceTree();
        void refreshStorageStatus();
      } finally {
        setRollingBack(false);
      }
    },
    [refreshStorageStatus, refreshWorkspaceTree]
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
      setOpenTabs([]);
      setActiveTabPath(null);
      setDiffReview(null);
      setActiveDiffCheckpoint(null);
      setFileHistoryPath(null);
      await refreshWorkspaceTree(null);
      void refreshStorageStatus();
    },
    [refreshStorageStatus, refreshWorkspaceTree]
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
        setOpenTabs([]);
        setActiveTabPath(null);
        setDiffReview(null);
        setActiveDiffCheckpoint(null);
        setFileHistoryPath(null);
        setErrorBanner(null);
        setGitRefreshTrigger((n) => n + 1);

        setRecentWorkspaces((prev) => {
          const updated = [nextRoot, ...prev.filter((p) => p !== nextRoot)].slice(0, 8);
          try {
            localStorage.setItem('pi_recent_workspaces', JSON.stringify(updated));
          } catch {
            // ignore
          }
          return updated;
        });

        void refreshStorageStatus();
        if (nextFiles.length > 0) {
          const preferred =
            nextFiles.find((f) => f === 'README.md') ||
            nextFiles.find((f) => f === 'package.json') ||
            nextFiles[0];
          if (preferred) {
            await openFile(preferred, { focusEditor: false });
          }
        }
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : '网络请求失败';
      }
    },
    [openFile, refreshStorageStatus]
  );

  const handleStartShell = useCallback(
    async (command: string) => {
      if (runningShellRunId) return;
      setShowTerminal(true);
      setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));

      const res = await fetch('/api/shell/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: string };
        setShellHistory((prev) => [
          ...prev,
          {
            id: `sh_${Date.now()}`,
            command,
            stdout: '',
            stderr: err.error || '启动命令失败',
            exitCode: 1,
            status: 'error',
            durationMs: 0,
            timestamp: Date.now(),
          },
        ]);
        return;
      }

      const started = (await res.json()) as {
        runId: string;
        command: string;
        startedAt: number;
      };
      setRunningShellRunId(started.runId);
      setShellHistory((prev) => [
        ...prev,
        {
          id: started.runId,
          runId: started.runId,
          command: started.command,
          stdout: '',
          stderr: '',
          exitCode: null,
          status: 'running',
          durationMs: 0,
          timestamp: started.startedAt,
        },
      ]);

      shellEventSourceRef.current?.close();
      const es = new EventSource(`/api/shell/stream/${encodeURIComponent(started.runId)}`);
      shellEventSourceRef.current = es;

      es.addEventListener('chunk', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            stream: 'stdout' | 'stderr';
            text: string;
          };
          if (!data.text) return;
          setShellHistory((prev) =>
            prev.map((item) => {
              if (item.runId !== started.runId) return item;
              return data.stream === 'stderr'
                ? { ...item, stderr: item.stderr + data.text }
                : { ...item, stdout: item.stdout + data.text };
            })
          );
        } catch {
          // ignore
        }
      });

      es.addEventListener('done', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            status: ShellHistoryEntry['status'];
            exitCode: number | null;
            durationMs: number;
          };
          setShellHistory((prev) =>
            prev.map((item) =>
              item.runId === started.runId
                ? {
                    ...item,
                    status: data.status,
                    exitCode: data.exitCode,
                    durationMs: data.durationMs,
                  }
                : item
            )
          );
        } finally {
          es.close();
          if (shellEventSourceRef.current === es) {
            shellEventSourceRef.current = null;
          }
          setRunningShellRunId((curr) => (curr === started.runId ? null : curr));
          void refreshWorkspaceTree();
        }
      });

      es.onerror = () => {
        es.close();
        if (shellEventSourceRef.current === es) {
          shellEventSourceRef.current = null;
        }
        setRunningShellRunId((curr) => (curr === started.runId ? null : curr));
      };
    },
    [refreshWorkspaceTree, runningShellRunId]
  );

  const handleAbortShell = useCallback(async (runId: string) => {
    await fetch('/api/shell/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId }),
    });
  }, []);

  const handleSendShellErrorToPi = useCallback((command: string, output: string) => {
    const clipped = output.length > 2200 ? output.slice(-2200) : output;
    setInput(
      `我在终端执行命令 \`${command}\` 失败了，请帮我分析原因并修复相关代码：\n\`\`\`\n${clipped.trim()}\n\`\`\``
    );
    setRightTab('chat');
    setLayoutMode((prev) => (prev === 'editor' ? 'split' : prev));
  }, []);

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
      <header className="h-12 shrink-0 flex items-center justify-between gap-6 px-4 lg:px-5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => setShowSidebar((v) => !v)}
            aria-label="切换资源管理器"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors"
          >
            <PanelLeft className="w-4 h-4" />
          </button>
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
        </div>

        <nav className="hidden md:flex items-center gap-5 text-xs font-medium text-slate-600 dark:text-slate-400">
          <button
            type="button"
            onClick={() => setLayoutMode('split')}
            className={`inline-flex items-center gap-1.5 py-1.5 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              layoutMode === 'split'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Columns2 className="w-3.5 h-3.5" />
            <span>分屏协同</span>
          </button>
          <button
            type="button"
            onClick={() => setLayoutMode('editor')}
            className={`inline-flex items-center gap-1.5 py-1.5 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              layoutMode === 'editor'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <FileCode2 className="w-3.5 h-3.5" />
            <span>专注编辑</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setLayoutMode('chat');
              setRightTab('chat');
            }}
            className={`inline-flex items-center gap-1.5 py-1.5 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              layoutMode === 'chat'
                ? 'text-slate-950 dark:text-white border-slate-900 dark:border-slate-100'
                : 'border-transparent hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>专注对话</span>
          </button>

          <span className="h-3.5 w-px bg-slate-200 dark:bg-slate-800" aria-hidden="true" />

          <button
            type="button"
            onClick={() => setShowQuickOpen(true)}
            className="inline-flex items-center gap-1.5 py-1.5 hover:text-slate-900 dark:hover:text-slate-200 transition-colors whitespace-nowrap shrink-0"
          >
            <Search className="w-3.5 h-3.5" />
            <span>快速打开</span>
            <kbd className="font-mono text-[10px] opacity-70">⌘P</kbd>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowTerminal((v) => !v);
              setLayoutMode((prev) => (prev === 'chat' ? 'split' : prev));
            }}
            className={`inline-flex items-center gap-1.5 py-1.5 transition-colors whitespace-nowrap shrink-0 ${
              showTerminal && layoutMode !== 'chat'
                ? 'text-slate-950 dark:text-white'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>{runningShellRunId ? '终端 · 运行中' : '流式终端'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setLayoutMode((prev) => (prev === 'editor' ? 'split' : prev));
              setRightTab((prev) => (prev === 'model' ? 'chat' : 'model'));
            }}
            className={`inline-flex items-center gap-1.5 py-1.5 transition-colors whitespace-nowrap shrink-0 ${
              rightTab !== 'chat' && layoutMode !== 'editor'
                ? 'text-slate-950 dark:text-white'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>引擎与工具</span>
          </button>
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setIsDark((d) => !d)}
            aria-label={isDark ? '切换到浅色模式' : '切换到深色模式'}
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={handleNewSession}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新建会话</span>
          </button>
        </div>
      </header>

      {/* Main Web IDE Workbench */}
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
              activeFilePath={activeTabPath}
              onOpenFile={(p, line) => void openFile(p, { line, focusEditor: true })}
              onAttachFile={handleAttachFile}
              onCreateFile={handleCreateFile}
              onDeleteFile={handleDeleteFile}
              onRefreshTree={() => void refreshWorkspaceTree()}
              onResetWorkspace={handleResetWorkspace}
              gitRefreshTrigger={gitRefreshTrigger}
              activeDiffPath={diffReview?.path}
              activeDiffCommitHash={diffReview?.commitHash}
              onOpenWorkingDiff={(f) => void handleOpenWorkingDiff(f)}
              onOpenCommitFileDiff={(c, f) => void handleOpenCommitFileDiff(c, f)}
              onOpenFileHistory={handleOpenFileHistory}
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

        {/* Center Workbench Stage: Monaco Editor + Diff Review + Bottom Streaming Shell */}
        {layoutMode !== 'chat' && (
          <section className="flex-1 flex flex-col min-w-0 min-h-0 bg-white dark:bg-slate-950">
            <Suspense
              fallback={
                <div className="flex-1 flex items-center justify-center text-xs text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin mr-2" />
                  <span>正在初始化 Monaco 编辑器...</span>
                </div>
              }
            >
              <MonacoWorkbench
                tabs={openTabs}
                activeTabPath={activeTabPath}
                isDark={isDark}
                diffReview={diffReview}
                activeCheckpoint={activeDiffCheckpoint}
                rollingBack={rollingBack}
                onSelectTab={(p) => {
                  setDiffReview(null);
                  setActiveDiffCheckpoint(null);
                  setActiveTabPath(p);
                }}
                onCloseTab={handleCloseTab}
                onCloseOtherTabs={handleCloseOtherTabs}
                onChangeTabContent={handleChangeTabContent}
                onSaveTab={handleSaveTab}
                onAttachFile={handleAttachFile}
                onReferenceSelection={handleReferenceSelection}
                onOpenQuickOpen={() => setShowQuickOpen(true)}
                onToggleTerminal={() => setShowTerminal((v) => !v)}
                onCloseDiffReview={() => {
                  setDiffReview(null);
                  setActiveDiffCheckpoint(null);
                }}
                onSelectDiffFile={(ckpt, p) => handleOpenDiffForCheckpoint(ckpt, p)}
                onSelectGitDiffFile={(f) => void handleSelectGitDiffFile(f)}
                onOpenFileFromDiff={(p) => void openFile(p, { focusEditor: true })}
                onRollbackFile={(ckptId, p) => handleRollbackCheckpoint(ckptId, p)}
                onRollbackAll={(ckptId) => handleRollbackCheckpoint(ckptId)}
                fileHistoryPath={fileHistoryPath}
                onOpenFileHistory={handleOpenFileHistory}
                onCloseFileHistory={() => setFileHistoryPath(null)}
                onOpenWorkingDiff={(f) => void handleOpenWorkingDiff(f)}
                onOpenFileCommitDiff={(c, p, m) => void handleOpenFileCommitDiff(c, p, m)}
              />
            </Suspense>

            <StreamingShellDrawer
              open={showTerminal}
              history={shellHistory}
              runningRunId={runningShellRunId}
              onClose={() => setShowTerminal(false)}
              onStartCommand={handleStartShell}
              onAbortCommand={handleAbortShell}
              onClearHistory={() => setShellHistory([])}
              onSendErrorToPi={handleSendShellErrorToPi}
            />
          </section>
        )}

        {/* Right Pi Agent协同侧栏 / 对话主舞台 */}
        {layoutMode !== 'editor' && (
          <>
            {layoutMode === 'split' && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="拖动调整右侧 Agent 栏宽度"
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
            )}

            <main
              style={
                layoutMode === 'split'
                  ? ({ '--agent-w': `${agentWidth}px` } as CSSProperties)
                  : undefined
              }
              className={
                layoutMode === 'split'
                  ? 'w-full md:w-[var(--agent-w,480px)] shrink-0 border-l border-slate-200 dark:border-slate-800 flex flex-col min-w-0 bg-slate-50 dark:bg-slate-950'
                  : 'flex-1 flex flex-col min-w-0 bg-slate-50 dark:bg-slate-950'
              }
            >
              {/* Right Drawer Subheader & Segmented Tabs */}
              <div className="h-9 shrink-0 flex items-center justify-between gap-2 px-3 border-b border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-950/80 text-xs">
                <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-md">
                  <button
                    type="button"
                    onClick={() => setRightTab('chat')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors ${
                      rightTab === 'chat'
                        ? 'bg-white dark:bg-slate-950 text-slate-950 dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <MessageSquare className="w-3 h-3" />
                    <span>Pi 协同</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightTab('model')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors ${
                      rightTab === 'model'
                        ? 'bg-white dark:bg-slate-950 text-slate-950 dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <Cpu className="w-3 h-3" />
                    <span>引擎</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightTab('tools')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      rightTab === 'tools'
                        ? 'bg-white dark:bg-slate-950 text-slate-950 dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <ShieldCheck className="w-3 h-3" />
                    <span>工具</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRightTab('storage');
                      void refreshStorageStatus();
                    }}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      rightTab === 'storage'
                        ? 'bg-white dark:bg-slate-950 text-slate-950 dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <Database className="w-3 h-3" />
                    <span>存储</span>
                  </button>
                </div>

                <div className="flex items-center gap-1.5 min-w-0">
                  {isStreaming && (
                    <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 font-medium whitespace-nowrap mr-1">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      <span>执行中</span>
                    </span>
                  )}
                  {rightTab === 'chat' && activeSession.messages.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowChatLocator((v) => !v)}
                      title="会话定位与关键词检索"
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                        showChatLocator
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-950 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800'
                      }`}
                    >
                      <LocateFixed className="w-3 h-3" />
                      <span>定位</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setLayoutMode((prev) => (prev === 'chat' ? 'split' : 'editor'))
                    }
                    title={layoutMode === 'chat' ? '切回分屏协同' : '收起对话专注编辑'}
                    className="p-1 rounded hover:bg-slate-200/70 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white transition-colors"
                  >
                    <PanelRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {rightTab === 'chat' ? (
                <>
                  <ChatLocator
                    open={showChatLocator}
                    messages={activeSession.messages}
                    activeTargetId={highlightedMsgId}
                    onClose={() => setShowChatLocator(false)}
                    onJumpToMessage={jumpToMessage}
                    onJumpToTop={scrollToTop}
                    onJumpToBottom={() => scrollToBottom('smooth')}
                  />

                  <div className="relative flex-1 flex flex-col min-h-0">
                    <div
                      ref={chatScrollRef}
                      onScroll={checkChatScrollPosition}
                      className="flex-1 overflow-y-auto px-4 py-5"
                    >
                      <div className={layoutMode === 'chat' ? 'max-w-3xl mx-auto space-y-5' : 'space-y-5'}>
                        {activeSession.messages.length === 0 ? (
                          <div className="py-6">
                            <h1 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-slate-950 dark:text-white text-balance">
                              Pi Web IDE Agent
                            </h1>
                            <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                              已接入 Monaco 多标签编辑、SSE 流式终端、长驻{' '}
                              <span className="font-mono text-slate-800 dark:text-slate-200">
                                pi --mode rpc
                              </span>{' '}
                              会话池与自动变更检查点回滚。
                            </p>

                            <div className="mt-5 grid grid-cols-1 gap-2.5">
                              {STARTER_PROMPTS.map((item) => (
                                <button
                                  key={item.title}
                                  type="button"
                                  onClick={() => void handleSend(item.prompt)}
                                  className="p-3 text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 hover:border-slate-400 dark:hover:border-slate-600 transition-colors"
                                >
                                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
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
                            <div
                              key={msg.id}
                              ref={(el) => {
                                if (el) {
                                  messageNodeRefs.current.set(msg.id, el);
                                } else {
                                  messageNodeRefs.current.delete(msg.id);
                                }
                              }}
                              className={`space-y-2.5 scroll-mt-3 transition-shadow duration-300 ${
                                highlightedMsgId === msg.id
                                  ? 'ring-2 ring-slate-400/70 dark:ring-slate-500/70 rounded-xl p-2 -mx-2 bg-white/70 dark:bg-slate-900/50'
                                  : ''
                              }`}
                            >
                            {msg.role === 'user' ? (
                              <div className="flex justify-end">
                                <div className="max-w-[90%] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 shadow-2xs space-y-2">
                                  {msg.attachedImages && msg.attachedImages.length > 0 && (
                                    <div className="flex flex-wrap gap-2">
                                      {msg.attachedImages.map((img) => (
                                        <button
                                          key={img.id}
                                          type="button"
                                          onClick={() =>
                                            setPreviewImage({
                                              src: `data:${img.mimeType};base64,${img.data}`,
                                              name: img.name,
                                              sizeBytes: img.sizeBytes,
                                              width: img.width,
                                              height: img.height,
                                            })
                                          }
                                          title={`${img.name} · 点击查看大图`}
                                          className="group relative rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 hover:border-slate-400 dark:hover:border-slate-500 transition-colors"
                                        >
                                          <img
                                            src={`data:${img.mimeType};base64,${img.data}`}
                                            alt={img.name}
                                            className="max-h-40 max-w-[220px] object-contain block"
                                          />
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                  {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 pb-2 border-b border-slate-100 dark:border-slate-800">
                                      {msg.attachedFiles.map((f) => (
                                        <button
                                          key={f}
                                          type="button"
                                          onClick={() => void openFile(f, { focusEditor: true })}
                                          className="inline-flex items-center gap-1 text-xs font-mono text-slate-600 dark:text-slate-300 hover:underline"
                                        >
                                          <FileCode2 className="w-3 h-3" />
                                          <span>{f}</span>
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                  <div className="whitespace-pre-wrap leading-relaxed text-[13px]">
                                    {msg.content}
                                  </div>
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
                                        onOpenFile={(p) => void openFile(p, { focusEditor: true })}
                                      />
                                    ))}
                                  </div>
                                )}

                                {msg.attachedImages && msg.attachedImages.length > 0 && (
                                  <div className="flex flex-wrap gap-2">
                                    {msg.attachedImages.map((img) => (
                                      <button
                                        key={img.id}
                                        type="button"
                                        onClick={() =>
                                          setPreviewImage({
                                            src: `data:${img.mimeType};base64,${img.data}`,
                                            name: img.name,
                                            sizeBytes: img.sizeBytes,
                                            width: img.width,
                                            height: img.height,
                                          })
                                        }
                                        title={`${img.name} · 点击查看大图`}
                                        className="group relative rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 hover:border-slate-400 dark:hover:border-slate-600 transition-colors"
                                      >
                                        <img
                                          src={`data:${img.mimeType};base64,${img.data}`}
                                          alt={img.name}
                                          className="max-h-64 max-w-full object-contain block"
                                        />
                                      </button>
                                    ))}
                                  </div>
                                )}

                                {msg.content && (
                                  <MarkdownRenderer
                                    content={msg.content}
                                    onPreviewImage={(src, alt) =>
                                      setPreviewImage({
                                        src,
                                        name: alt || '对话图片',
                                      })
                                    }
                                  />
                                )}

                                <ChangedFilesCard
                                  checkpoint={msg.checkpoint}
                                  toolCalls={msg.toolCalls}
                                  isTurnStreaming={isStreaming && msg.id === activeSession.messages[activeSession.messages.length - 1]?.id}
                                  rollingBack={rollingBack}
                                  onOpenFile={(p) => void openFile(p, { focusEditor: true })}
                                  onOpenDiff={(ckpt, filePath) =>
                                    handleOpenDiffForCheckpoint(ckpt, filePath)
                                  }
                                  onRollbackAll={(ckptId) => void handleRollbackCheckpoint(ckptId)}
                                  onRollbackFile={(ckptId, filePath) =>
                                    void handleRollbackCheckpoint(ckptId, filePath)
                                  }
                                />

                                {msg.aborted && (
                                  <div className="text-xs text-amber-600 dark:text-amber-400">
                                    已由用户中断当前执行
                                  </div>
                                )}

                                {msg.trace && (
                                  <EngineTraceStrip trace={msg.trace} model={msg.model} />
                                )}

                                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                                  {msg.usage && (msg.usage.inputTokens || msg.usage.outputTokens) ? (
                                    <div className="text-[11px] text-slate-400 dark:text-slate-500 font-mono tabular-nums">
                                      输入 {msg.usage.inputTokens ?? 0} tokens · 输出{' '}
                                      {msg.usage.outputTokens ?? 0} tokens
                                    </div>
                                  ) : (
                                    <span />
                                  )}

                                  {!isStreaming && (msg.content || msg.aborted) && (
                                    <button
                                      type="button"
                                      onClick={() => void handleForceRereadAssistantMessage(msg.id)}
                                      title="绕过本地存储缓存，重新读取最新磁盘源码再回答"
                                      className="inline-flex items-center gap-1 text-[11px] text-slate-400 dark:text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 transition-colors"
                                    >
                                      <RefreshCw className="w-3 h-3" />
                                      <span>强制重读</span>
                                    </button>
                                  )}
                                </div>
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
                                  onClick={() =>
                                    void handleRetryWithCompactBudget(detectedContextLimit, false)
                                  }
                                  className="px-2.5 py-1 rounded-md bg-red-700 text-white hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500 text-[11px] font-medium transition-colors"
                                >
                                  启用 {detectedContextLimit} 精简预算并重试
                                </button>
                                {activeSession.enabledTools.length > 4 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleRetryWithCompactBudget(detectedContextLimit, true)
                                    }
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

                  {!isNearBottom && activeSession.messages.length > 0 && (
                    <div className="pointer-events-none absolute bottom-3 left-0 right-0 flex justify-center z-10">
                      <button
                        type="button"
                        onClick={() => scrollToBottom('smooth')}
                        className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-slate-300 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 text-xs font-medium text-slate-800 dark:text-slate-100 shadow-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                        <span>{isStreaming ? '回到底部 · 实时输出中' : '回到底部'}</span>
                      </button>
                    </div>
                  )}
                </div>

                  <div className="shrink-0 px-4 pb-3.5 pt-2 bg-gradient-to-t from-slate-50 via-slate-50 dark:from-slate-950 dark:via-slate-950 to-transparent">
                    <div className={layoutMode === 'chat' ? 'max-w-3xl mx-auto' : ''}>
                      <PromptComposer
                        input={input}
                        onChangeInput={setInput}
                        attachedFiles={attachedFiles}
                        onRemoveAttachedFile={(p) =>
                          setAttachedFiles((prev) => prev.filter((item) => item !== p))
                        }
                        onAttachFile={handleAttachFile}
                        attachedImages={attachedImages}
                        onAddImages={(files) => void handleAddImages(files)}
                        onRemoveAttachedImage={(id) =>
                          setAttachedImages((prev) => prev.filter((item) => item.id !== id))
                        }
                        onPreviewImage={(img) =>
                          setPreviewImage({
                            src: `data:${img.mimeType};base64,${img.data}`,
                            name: img.name,
                            sizeBytes: img.sizeBytes,
                            width: img.width,
                            height: img.height,
                          })
                        }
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
                            (modelSettings.engine === 'gemini'
                              ? 'single'
                              : 'decomposed')) as ExecutionMode
                        }
                        onChangeExecutionMode={(executionMode) =>
                          handleChangeModelSettings({ executionMode })
                        }
                        bypassCache={bypassCache}
                        onToggleBypassCache={() => setBypassCache((v) => !v)}
                        enabledTools={activeSession.enabledTools}
                        onOpenModelTab={() => setRightTab('model')}
                        onOpenToolsTab={() => setRightTab('tools')}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <InspectorPanel
                  activeTab={rightTab}
                  modelSettings={modelSettings}
                  onChangeModelSettings={handleChangeModelSettings}
                  engineStatus={engineStatus}
                  onRefreshEngineStatus={refreshEngineStatus}
                  enabledTools={activeSession.enabledTools}
                  onToggleTool={handleToggleTool}
                  onApplyToolPreset={handleApplyToolPreset}
                  customInstruction={customInstruction}
                  onChangeCustomInstruction={setCustomInstruction}
                  storageStatus={storageStatus}
                  loadingStorage={loadingStorage}
                  onRefreshStorageStatus={refreshStorageStatus}
                  onSaveStorageConfig={handleSaveStorageConfig}
                  onResetStorageConfig={handleResetStorageConfig}
                  onRebuildStorageIndex={handleRebuildStorageIndex}
                  onClearStorageCache={handleClearStorageCache}
                />
              )}
            </main>
          </>
        )}
      </div>

      <QuickOpenModal
        open={showQuickOpen}
        files={workspaceFiles}
        onClose={() => setShowQuickOpen(false)}
        onSelectFile={(p) => void openFile(p, { focusEditor: true })}
      />

      <DirectoryPickerModal
        open={showDirPicker}
        currentWorkspaceRoot={workspaceRoot}
        recentWorkspaces={recentWorkspaces}
        onClose={() => setShowDirPicker(false)}
        onSelectWorkspace={handleSelectWorkspace}
      />

      {previewImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`预览图片 ${previewImage.name}`}
          onClick={() => setPreviewImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-4xl max-h-[90vh] flex flex-col rounded-xl border border-slate-700 bg-slate-900 overflow-hidden shadow-2xl"
          >
            <div className="flex items-center justify-between gap-4 px-4 py-2.5 border-b border-slate-800 text-xs text-slate-200">
              <div className="flex items-center gap-2 min-w-0 font-mono tabular-nums">
                <span className="truncate font-sans font-medium text-white">
                  {previewImage.name}
                </span>
                {typeof previewImage.sizeBytes === 'number' && (
                  <>
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-400">
                      {Math.max(1, Math.round(previewImage.sizeBytes / 1024))} KB
                    </span>
                  </>
                )}
                {previewImage.width && previewImage.height && (
                  <>
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-400">
                      {previewImage.width}×{previewImage.height}
                    </span>
                  </>
                )}
              </div>
              <button
                type="button"
                aria-label="关闭图片预览"
                onClick={() => setPreviewImage(null)}
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 flex items-center justify-center overflow-auto bg-slate-950">
              <img
                src={previewImage.src}
                alt={previewImage.name}
                referrerPolicy="no-referrer"
                className="max-w-full max-h-[76vh] object-contain rounded"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
