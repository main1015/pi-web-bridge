import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  EngineMode,
  EngineStatus,
  EngineTestResult,
  ExecutionMode,
  ModelSettings,
  PiPoolEntryInfo,
  StorageConfig,
  StorageStatusSnapshot,
  ThinkingOption,
  ToolName,
} from '../types/pi';
import { StoragePanel } from './StoragePanel';

export type InspectorTab = 'model' | 'tools' | 'storage';

interface InspectorPanelProps {
  activeTab: InspectorTab;
  modelSettings: ModelSettings;
  onChangeModelSettings: (next: Partial<ModelSettings>) => void;
  engineStatus: EngineStatus | null;
  onRefreshEngineStatus: (piCommand?: string) => Promise<void>;
  enabledTools: ToolName[];
  onToggleTool: (tool: ToolName) => void;
  onApplyToolPreset: (preset: 'full' | 'compact' | 'readonly' | 'chat') => void;
  customInstruction: string;
  onChangeCustomInstruction: (val: string) => void;
  storageStatus: StorageStatusSnapshot | null;
  loadingStorage: boolean;
  onRefreshStorageStatus: () => Promise<void>;
  onSaveStorageConfig: (params: {
    config: Partial<StorageConfig>;
    applyAsDefault: boolean;
    migrateExisting: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onResetStorageConfig: () => Promise<void>;
  onRebuildStorageIndex: (targetPath?: string) => Promise<void>;
  onClearStorageCache: (mode: 'all' | 'expired' | 'file', targetPath?: string) => Promise<void>;
}

const ALL_TOOL_INFO: Array<{ name: ToolName; title: string; desc: string; category: string }> = [
  { name: 'read', title: 'read', desc: '读取工作区文件内容与指定行范围', category: '核心工具' },
  { name: 'write', title: 'write', desc: '创建新文件或覆写完整文件内容', category: '核心工具' },
  { name: 'edit', title: 'edit', desc: '精确局部替换文件代码片段', category: '核心工具' },
  { name: 'bash', title: 'bash', desc: '在工作区执行终端脚本与测试', category: '核心工具' },
  { name: 'grep', title: 'grep', desc: '跨文件检索关键词或正则表达式', category: '辅助检索' },
  { name: 'find', title: 'find', desc: '按路径或文件名快速定位工作区文件', category: '辅助检索' },
  { name: 'ls', title: 'ls', desc: '列出目录结构与文件大小', category: '辅助检索' },
];

const ENGINE_OPTIONS: Array<{ id: EngineMode; title: string; desc: string }> = [
  {
    id: 'gemini',
    title: '内置 Gemini',
    desc: '直接调用服务端 GEMINI_API_KEY',
  },
  {
    id: 'openai-compat',
    title: 'OpenAI 兼容 / Ollama',
    desc: '支持本地 Ollama、LM Studio 或自定义接口',
  },
  {
    id: 'pi-rpc',
    title: '本地 Pi CLI (RPC)',
    desc: '桥接本机安装的 pi --mode rpc 长驻会话池',
  },
];

const GEMINI_PRESETS = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
const OPENAI_PRESETS = ['qwen2.5-coder:14b', 'deepseek-coder-v2', 'gpt-4o'];
const PI_PRESETS = ['claude-sonnet-4-5', 'gpt-4o', 'gemini-2.5-pro'];

export function InspectorPanel({
  activeTab,
  modelSettings,
  onChangeModelSettings,
  engineStatus,
  onRefreshEngineStatus,
  enabledTools,
  onToggleTool,
  onApplyToolPreset,
  customInstruction,
  onChangeCustomInstruction,
  storageStatus,
  loadingStorage,
  onRefreshStorageStatus,
  onSaveStorageConfig,
  onResetStorageConfig,
  onRebuildStorageIndex,
  onClearStorageCache,
}: InspectorPanelProps) {
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [testingModel, setTestingModel] = useState(false);
  const [includeToolsInTest, setIncludeToolsInTest] = useState(true);
  const [testResult, setTestResult] = useState<EngineTestResult | null>(null);
  const [poolEntries, setPoolEntries] = useState<PiPoolEntryInfo[]>([]);
  const [loadingPool, setLoadingPool] = useState(false);

  const refreshPool = useCallback(async () => {
    setLoadingPool(true);
    try {
      const res = await fetch('/api/engines/pool');
      if (res.ok) {
        const data = (await res.json()) as { pool?: PiPoolEntryInfo[] };
        setPoolEntries(data.pool ?? []);
      }
    } catch {
      // ignore
    } finally {
      setLoadingPool(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'model' && modelSettings.engine === 'pi-rpc') {
      void refreshPool();
    }
  }, [activeTab, modelSettings.engine, refreshPool]);

  useEffect(() => {
    setTestResult(null);
  }, [
    modelSettings.engine,
    modelSettings.model,
    modelSettings.baseUrl,
    modelSettings.piCommand,
    modelSettings.piProvider,
    modelSettings.piSlimMode,
    modelSettings.contextBudget,
  ]);

  const handleSwitchEngine = (engine: EngineMode) => {
    if (engine === modelSettings.engine) return;
    const defaultModel =
      engine === 'gemini'
        ? 'gemini-4-hydrogen'
        : engine === 'openai-compat'
        ? 'qwen2.5-coder:14b'
        : 'claude-sonnet-4-5';
    onChangeModelSettings({
      engine,
      model: defaultModel,
      executionMode: engine === 'gemini' ? 'single' : 'decomposed',
    });
  };

  const handleTestConnection = async () => {
    setTestingModel(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/engines/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine: modelSettings.engine,
          model: modelSettings.model,
          thinkingLevel: modelSettings.thinkingLevel,
          baseUrl: modelSettings.baseUrl,
          piCommand: modelSettings.piCommand,
          piProvider: modelSettings.piProvider,
          piSlimMode: modelSettings.piSlimMode ?? true,
          contextBudget: modelSettings.contextBudget ?? 0,
          enabledTools:
            modelSettings.engine === 'pi-rpc' && includeToolsInTest ? enabledTools : [],
        }),
      });
      const data = (await res.json()) as EngineTestResult;
      setTestResult(data);
    } catch (err) {
      setTestResult({
        ok: false,
        engine: modelSettings.engine,
        model: modelSettings.model,
        latencyMs: 0,
        error: err instanceof Error ? err.message : '网络请求失败',
      });
    } finally {
      setTestingModel(false);
    }
  };

  const handleDestroyPoolEntry = async (sessionId: string) => {
    await fetch(`/api/engines/pool/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
    await refreshPool();
  };

  const modelPresets =
    modelSettings.engine === 'gemini'
      ? GEMINI_PRESETS
      : modelSettings.engine === 'openai-compat'
      ? OPENAI_PRESETS
      : PI_PRESETS;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {activeTab === 'model' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {/* Engine Mode Selector */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                <Cpu className="w-4 h-4 text-slate-500" />
                <span>执行引擎</span>
              </h3>
              <button
                type="button"
                disabled={checkingEngine}
                onClick={async () => {
                  setCheckingEngine(true);
                  try {
                    await onRefreshEngineStatus(modelSettings.piCommand);
                  } finally {
                    setCheckingEngine(false);
                  }
                }}
                className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white transition-colors"
              >
                <RefreshCw className={`w-3 h-3 ${checkingEngine ? 'animate-spin' : ''}`} />
                <span>检测环境</span>
              </button>
            </div>

            <div className="space-y-2">
              {ENGINE_OPTIONS.map((opt) => {
                const active = modelSettings.engine === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSwitchEngine(opt.id)}
                    className={`w-full text-left p-3 rounded-lg border transition-colors ${
                      active
                        ? 'border-slate-900 dark:border-slate-100 bg-slate-50 dark:bg-slate-900'
                        : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {opt.title}
                      </span>
                      {opt.id === 'pi-rpc' && engineStatus && (
                        <span
                          className={`text-[11px] font-medium ${
                            engineStatus.piCliAvailable
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-amber-600 dark:text-amber-400'
                          }`}
                        >
                          {engineStatus.piCliAvailable
                            ? `已检测到 (${engineStatus.piVersion})`
                            : '未检测到 pi 命令'}
                        </span>
                      )}
                      {opt.id === 'gemini' && engineStatus && (
                        <span
                          className={`text-[11px] font-medium ${
                            engineStatus.geminiConfigured
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-amber-600 dark:text-amber-400'
                          }`}
                        >
                          {engineStatus.geminiConfigured ? 'GEMINI_API_KEY 已就绪' : '未配置密钥'}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{opt.desc}</p>
                    {opt.id === 'pi-rpc' && engineStatus?.piPath && (
                      <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-1 truncate">
                        路径：{engineStatus.piPath}
                      </p>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Model Name Input + Quick Presets */}
          <div>
            <label
              htmlFor="model-id-input"
              className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5"
            >
              模型名称 (Model ID)
            </label>
            <input
              id="model-id-input"
              type="text"
              value={modelSettings.model}
              onChange={(e) => onChangeModelSettings({ model: e.target.value })}
              placeholder="输入任意模型 ID..."
              className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
            />
            <div className="flex flex-wrap gap-1.5 mt-2">
              {modelPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onChangeModelSettings({ model: preset })}
                  className={`px-2 py-1 text-[11px] font-mono rounded border transition-colors ${
                    modelSettings.model === preset
                      ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                      : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          {/* OpenAI-Compatible Base URL */}
          {modelSettings.engine === 'openai-compat' && (
            <div>
              <label
                htmlFor="base-url-input"
                className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5"
              >
                接口 Base URL
              </label>
              <input
                id="base-url-input"
                type="text"
                value={modelSettings.baseUrl}
                onChange={(e) => onChangeModelSettings({ baseUrl: e.target.value })}
                placeholder="http://localhost:11434/v1"
                className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
              />
              <div className="flex flex-wrap gap-1.5 mt-2">
                <button
                  type="button"
                  onClick={() =>
                    onChangeModelSettings({ baseUrl: 'http://localhost:11434/v1' })
                  }
                  className="px-2 py-1 text-[11px] rounded border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Ollama (:11434)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onChangeModelSettings({ baseUrl: 'http://localhost:1234/v1' })
                  }
                  className="px-2 py-1 text-[11px] rounded border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  LM Studio (:1234)
                </button>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
                本地 Ollama 无需密钥；若连接远端兼容接口，可在服务端{' '}
                <code className="font-mono">.env</code> 中设置{' '}
                <code className="font-mono">OPENAI_API_KEY</code>。
              </p>
            </div>
          )}

          {/* Pi CLI RPC Bridge Options & Session Pool */}
          {modelSettings.engine === 'pi-rpc' && (
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="pi-cmd-input"
                  className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5"
                >
                  Pi 可执行命令
                </label>
                <input
                  id="pi-cmd-input"
                  type="text"
                  value={modelSettings.piCommand}
                  onChange={(e) => onChangeModelSettings({ piCommand: e.target.value })}
                  placeholder="pi"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
                />
              </div>
              <div>
                <label
                  htmlFor="pi-provider-input"
                  className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5"
                >
                  Provider（可选，如 anthropic / openai / google / ollama）
                </label>
                <input
                  id="pi-provider-input"
                  type="text"
                  value={modelSettings.piProvider}
                  onChange={(e) => onChangeModelSettings({ piProvider: e.target.value })}
                  placeholder="留空则使用 Pi 默认配置"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
                />
              </div>

              <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={modelSettings.piSlimMode !== false}
                  onChange={(e) => onChangeModelSettings({ piSlimMode: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100"
                />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    精简上下文启动（推荐 · 适配 8K/16K 本地模型）
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                    自动跳过本地冗余扩展/Skills 并压缩系统提示词（约省 6000–8000 tokens），关闭则加载完整本地 Pi 环境。
                  </p>
                </div>
              </label>

              {/* Persistent Pi RPC Session Pool Monitor */}
              <div className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-800 dark:text-slate-200">
                    长驻 Pi RPC 会话池 ({poolEntries.length})
                  </span>
                  <button
                    type="button"
                    disabled={loadingPool}
                    onClick={() => void refreshPool()}
                    className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-900 dark:hover:text-white"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingPool ? 'animate-spin' : ''}`} />
                    <span>刷新</span>
                  </button>
                </div>
                {poolEntries.length === 0 ? (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    暂无常驻进程。在「单轮 (含 AST 大纲)」模式下执行对话会自动保活进程并支持运行中真{' '}
                    <code className="font-mono">steer</code> 纠偏。
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {poolEntries.map((p) => (
                      <div
                        key={p.sessionId}
                        className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-white dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800 text-[11px] font-mono"
                      >
                        <div className="min-w-0">
                          <div className="text-slate-800 dark:text-slate-200 truncate tabular-nums">
                            PID {p.pid ?? '?'} · {p.model} · {p.turnsServed} 轮
                          </div>
                          <div className="text-slate-400 truncate">
                            {p.busy ? '执行中' : '空闲保活'} · {p.sessionId}
                          </div>
                        </div>
                        <button
                          type="button"
                          title="销毁常驻进程"
                          onClick={() => void handleDestroyPoolEntry(p.sessionId)}
                          className="p-1 rounded text-slate-400 hover:text-red-600 dark:hover:text-red-400 shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Context Budget Selector */}
          {modelSettings.engine !== 'gemini' && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  有效上下文预算 (Context Budget)
                </span>
                <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  工具开销约 ~{enabledTools.length * 200} tokens
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {[
                  { value: 0, label: '自动' },
                  { value: 8192, label: '8K' },
                  { value: 16384, label: '16K' },
                  { value: 32768, label: '32K' },
                ].map((opt) => {
                  const active = (modelSettings.contextBudget ?? 0) === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onChangeModelSettings({ contextBudget: opt.value })}
                      className={`px-2 py-1.5 text-xs font-mono font-medium rounded-md border transition-colors ${
                        active
                          ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                          : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Execution Mode */}
          <div>
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5">
              任务执行策略 (Execution Mode)
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { id: 'decomposed', label: '自动 AST 拆解 (8K)' },
                  { id: 'single', label: '单轮 (长驻池 + AST)' },
                ] as Array<{ id: ExecutionMode; label: string }>
              ).map((opt) => {
                const effectiveMode: ExecutionMode =
                  modelSettings.executionMode ??
                  (modelSettings.engine === 'gemini' ? 'single' : 'decomposed');
                const active = effectiveMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChangeModelSettings({ executionMode: opt.id })}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                      active
                        ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                        : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
              「自动 AST 拆解」用独立微上下文保底 8K 本地模型；「单轮」复用长驻{' '}
              <code className="font-mono">pi</code> 会话池支持实时插话引导。
            </p>
          </div>

          {/* Thinking Level */}
          <div>
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5">
              思考深度 (Thinking Level)
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(['LOW', 'MEDIUM', 'HIGH'] as ThinkingOption[]).map((lvl) => {
                const active = modelSettings.thinkingLevel === lvl;
                const label =
                  lvl === 'LOW' ? '低 (LOW)' : lvl === 'MEDIUM' ? '中 (MEDIUM)' : '高 (HIGH)';
                return (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => onChangeModelSettings({ thinkingLevel: lvl })}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                      active
                        ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                        : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Max Steps */}
          {modelSettings.engine !== 'pi-rpc' && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label
                  htmlFor="max-steps-range"
                  className="text-xs font-semibold text-slate-800 dark:text-slate-200"
                >
                  单轮最大工具调用步数
                </label>
                <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                  {modelSettings.maxSteps} 步
                </span>
              </div>
              <input
                id="max-steps-range"
                type="range"
                min={1}
                max={30}
                value={modelSettings.maxSteps}
                onChange={(e) => onChangeModelSettings({ maxSteps: Number(e.target.value) })}
                className="w-full accent-slate-900 dark:accent-slate-100"
              />
            </div>
          )}

          {/* Connection Test */}
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-3">
            {modelSettings.engine === 'pi-rpc' && (
              <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={includeToolsInTest}
                  onChange={(e) => setIncludeToolsInTest(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100"
                />
                <span>
                  测试时携带当前工具权限（
                  {includeToolsInTest && enabledTools.length > 0
                    ? `--tools · ${enabledTools.length} 项`
                    : '--no-tools'}
                  ）
                </span>
              </label>
            )}

            <button
              type="button"
              disabled={testingModel || !modelSettings.model.trim()}
              onClick={handleTestConnection}
              className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 transition-colors"
            >
              {testingModel ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>正在发送测试请求...</span>
                </>
              ) : (
                <>
                  <Zap className="w-3.5 h-3.5" />
                  <span>测试模型连通性</span>
                </>
              )}
            </button>

            {testResult && (
              <div
                className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                  testResult.ok
                    ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                    : 'border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                }`}
              >
                <div className="flex items-center justify-between gap-2 font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    {testResult.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{testResult.ok ? '连接成功' : '连接失败'}</span>
                  </span>
                  <span className="font-mono tabular-nums text-[11px] opacity-80">
                    {testResult.latencyMs}ms
                  </span>
                </div>
                {testResult.reply && (
                  <div className="font-mono text-[11px] opacity-90 break-words">
                    返回：{testResult.reply}
                  </div>
                )}
                {testResult.error && (
                  <div className="font-mono text-[11px] whitespace-pre-wrap break-words opacity-95">
                    {testResult.error}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'tools' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-slate-500" />
                <span>工具权限控制 (--tools)</span>
              </h3>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                已启用 {enabledTools.length}/7 · 约 {enabledTools.length * 200} tok
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed mb-3">
              遵循 Pi 的最小内核设计：小上下文模型（如 8K）推荐「精简代理」保留核心 4 工具（读/写/改/执行），兼顾代码落盘与低 Schema 占用。
            </p>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 mb-4">
              <button
                type="button"
                onClick={() => onApplyToolPreset('full')}
                className="px-2 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
              >
                完整代理
              </button>
              <button
                type="button"
                onClick={() => onApplyToolPreset('compact')}
                className="px-2 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
              >
                精简代理 (4)
              </button>
              <button
                type="button"
                onClick={() => onApplyToolPreset('readonly')}
                className="px-2 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
              >
                只读审查
              </button>
              <button
                type="button"
                onClick={() => onApplyToolPreset('chat')}
                className="px-2 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
              >
                纯对话
              </button>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
              {ALL_TOOL_INFO.map((tool) => {
                const checked = enabledTools.includes(tool.name);
                return (
                  <label
                    key={tool.name}
                    className="flex items-start justify-between gap-3 p-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-900/50 transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {tool.title}
                        </span>
                        <span className="text-[11px] text-slate-400">{tool.category}</span>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {tool.desc}
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleTool(tool.name)}
                      className="mt-1 h-4 w-4 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100"
                    />
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-1">
              工作区附加指令 (AGENTS.md)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">
              追加到系统提示词末尾的自定义规范或编码风格要求。
            </p>
            <textarea
              rows={4}
              value={customInstruction}
              onChange={(e) => onChangeCustomInstruction(e.target.value)}
              placeholder="例如：修改代码后务必运行 npm test 验证，并保持零额外依赖。"
              className="w-full p-2.5 text-xs rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
            />
          </div>
        </div>
      )}
      {activeTab === 'storage' && (
        <StoragePanel
          status={storageStatus}
          loading={loadingStorage}
          onRefresh={onRefreshStorageStatus}
          onSaveConfig={onSaveStorageConfig}
          onResetConfig={onResetStorageConfig}
          onRebuildIndex={onRebuildStorageIndex}
          onClearCache={onClearStorageCache}
        />
      )}
    </div>
  );
}
