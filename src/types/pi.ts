export type ToolName = 'read' | 'write' | 'edit' | 'bash' | 'grep' | 'find' | 'ls';

export type ThinkingOption = 'LOW' | 'MEDIUM' | 'HIGH';

export type EngineMode = 'gemini' | 'openai-compat' | 'pi-rpc';

export type ExecutionMode = 'single' | 'decomposed';

export type ModelOption = string;

export interface ModelSettings {
  engine: EngineMode;
  model: string;
  thinkingLevel: ThinkingOption;
  maxSteps: number;
  baseUrl: string;
  piCommand: string;
  piProvider: string;
  piSlimMode?: boolean;
  contextBudget?: number;
  executionMode?: ExecutionMode;
}

export interface EngineStatus {
  piCliAvailable: boolean;
  piVersion?: string;
  piPath?: string;
  geminiConfigured: boolean;
  openaiKeyConfigured: boolean;
}

export interface EngineTrace {
  engine: EngineMode;
  command?: string;
  pid?: number;
  piPath?: string;
  piVersion?: string;
  resolvedModel?: string;
  cwd?: string;
  rpcEvents?: string[];
  subRunsCount?: number;
}

export interface EngineTestResult {
  ok: boolean;
  engine: EngineMode;
  model: string;
  latencyMs: number;
  reply?: string;
  error?: string;
  trace?: EngineTrace;
}

export interface DiffLine {
  type: 'context' | 'add' | 'remove';
  lineNumberOld?: number;
  lineNumberNew?: number;
  content: string;
}

export interface ToolCallEvent {
  id: string;
  name: ToolName;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  result?: string;
  diff?: DiffLine[];
  durationMs?: number;
}

export interface DecomposedStep {
  id: string;
  index: number;
  total: number;
  title: string;
  kind: 'plan' | 'inspect' | 'execute' | 'synthesize';
  status: 'pending' | 'running' | 'done' | 'error';
  summary?: string;
  durationMs?: number;
  estimatedTokens?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thinking?: string;
  toolCalls?: ToolCallEvent[];
  planSteps?: DecomposedStep[];
  attachedFiles?: string[];
  timestamp: number;
  model?: string;
  engine?: EngineMode;
  trace?: EngineTrace;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  aborted?: boolean;
}

export interface SessionRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  engine?: EngineMode;
  model: string;
  thinkingLevel: ThinkingOption;
  maxSteps?: number;
  baseUrl?: string;
  piCommand?: string;
  piProvider?: string;
  piSlimMode?: boolean;
  contextBudget?: number;
  enabledTools: ToolName[];
  messages: ChatMessage[];
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  model: string;
}

export interface WorkspaceFileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  children?: WorkspaceFileNode[];
}

export interface ShellHistoryEntry {
  id: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timestamp: number;
}

export type WorkspaceTemplate = 'node-ts' | 'python' | 'empty';

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
}

export interface WorkspaceBrowseResult {
  currentDir: string;
  parentDir: string | null;
  homeDir: string;
  defaultWorkspaceRoot: string;
  isDefaultWorkspace: boolean;
  entries: WorkspaceBrowseEntry[];
}
