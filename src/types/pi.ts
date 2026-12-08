export type ToolName = 'read' | 'write' | 'edit' | 'bash' | 'grep' | 'find' | 'ls';

export type ThinkingOption = 'LOW' | 'MEDIUM' | 'HIGH';

export type EngineMode = 'gemini' | 'openai-compat' | 'pi-rpc';

export type ExecutionMode = 'single' | 'decomposed';

export type ModelOption = string;

export type WorkbenchLayoutMode = 'split' | 'editor' | 'chat';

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

export type StorageMode = 'central' | 'workspace-local' | 'custom';

export type StorageValidationMode = 'sha256' | 'mtime-size' | 'manual';

export interface StorageScopeConfig {
  astOutlines: boolean;
  sliceSummaries: boolean;
  dirSnapshot: boolean;
  turnArtifacts: boolean;
}

export interface StorageLimitsConfig {
  maxFiles: number;
  maxSlicesPerFile: number;
  maxFileSizeKb: number;
  maxTotalStorageMb: number;
  ttlDays: number;
}

export interface StorageConfig {
  storageMode: StorageMode;
  customDir: string;
  workspaceSubdir: string;
  scope: StorageScopeConfig;
  validationMode: StorageValidationMode;
  limits: StorageLimitsConfig;
  ignoreDirs: string[];
}

export interface CachedSliceSummary {
  startLine: number;
  endLine: number;
  sliceHash: string;
  summary: string;
  model: string;
  updatedAt: number;
  lastHitAt: number;
}

export interface StorageFileOverview {
  path: string;
  sha256Short: string;
  valid: boolean;
  staleReason?: string;
  totalLines: number;
  symbolCount: number;
  sliceCount: number;
  approxBytes: number;
  updatedAt: number;
  lastHitAt: number;
  slices: Array<{
    startLine: number;
    endLine: number;
    summary: string;
    model: string;
    updatedAt: number;
  }>;
}

export interface StorageStatusSnapshot {
  workspaceRoot: string;
  workspaceHash: string;
  config: StorageConfig;
  isWorkspaceOverride: boolean;
  resolvedDir: string;
  resolvedStoreFile: string;
  writable: boolean;
  error?: string;
  totalBytes: number;
  fileCount: number;
  sliceCount: number;
  ledgerTurnCount: number;
  dirSnapshotCount: number;
  sessionHits: number;
  sessionMisses: number;
  lastUpdatedAt: number | null;
  files: StorageFileOverview[];
}

export type QueryRouteKind = 'dir-check' | 'follow-up' | 'cache-hit' | 'incremental' | 'full';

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
  pooled?: boolean;
  cacheHitFiles?: number;
  cacheHitSlices?: number;
  freshlyReadSlices?: number;
  skippedSubCalls?: number;
  routeKind?: QueryRouteKind;
  bypassedCache?: boolean;
}

export interface PiPoolEntryInfo {
  sessionId: string;
  pid?: number;
  cwd: string;
  model: string;
  busy: boolean;
  turnsServed: number;
  lastActiveAt: number;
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

export interface CheckpointFileDiff {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  beforeContent: string;
  afterContent: string;
  additions: number;
  deletions: number;
}

export interface CheckpointRecord {
  id: string;
  sessionId: string;
  messageId?: string;
  createdAt: number;
  kind: 'git' | 'snapshot';
  label: string;
  rolledBack?: boolean;
  changedFiles: CheckpointFileDiff[];
}

export interface ChatImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  data: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thinking?: string;
  toolCalls?: ToolCallEvent[];
  planSteps?: DecomposedStep[];
  checkpoint?: CheckpointRecord;
  attachedFiles?: string[];
  attachedImages?: ChatImageAttachment[];
  timestamp: number;
  model?: string;
  engine?: EngineMode;
  trace?: EngineTrace;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  aborted?: boolean;
  bypassedCache?: boolean;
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

export interface WorkspaceSearchHit {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface EditorTab {
  path: string;
  content: string;
  savedContent: string;
  language: string;
  loading?: boolean;
  revealLine?: number;
}

export interface GitDiffFileEntry {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
  staged?: boolean;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  authorName: string;
  authorEmail: string;
  timestamp: number;
  refs: string[];
  subject: string;
  additions?: number;
  deletions?: number;
  fileStatus?: GitDiffFileEntry['status'];
  filePathAtCommit?: string;
  oldFilePathAtCommit?: string;
}

export interface GitCommitDetail extends GitCommitSummary {
  body: string;
  parents: string[];
  files: GitDiffFileEntry[];
}

export interface GitStatusSnapshot {
  isGitRepo: boolean;
  workspaceRoot: string;
  branch?: string;
  headHash?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  workingChanges: GitDiffFileEntry[];
}

export interface DiffReviewState {
  kind?: 'checkpoint' | 'git-commit' | 'git-working' | 'git-file';
  checkpointId?: string;
  commitHash?: string;
  commitSubject?: string;
  gitFiles?: GitDiffFileEntry[];
  path: string;
  originalContent: string;
  modifiedContent: string;
  originalLabel?: string;
  modifiedLabel?: string;
  label?: string;
  isBinary?: boolean;
}

export interface ShellHistoryEntry {
  id: string;
  runId?: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  status?: 'running' | 'done' | 'aborted' | 'error';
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
