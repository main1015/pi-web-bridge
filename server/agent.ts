import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import type {
  ChatMessage,
  DiffLine,
  EngineMode,
  EngineStatus,
  EngineTestResult,
  EngineTrace,
  ThinkingOption,
  ToolName,
} from '../src/types/pi.ts';
import {
  WORKSPACE_ROOT,
  editWorkspaceFile,
  findWorkspaceFiles,
  grepWorkspace,
  listWorkspaceDir,
  readWorkspaceFile,
  runWorkspaceBash,
  writeWorkspaceFile,
} from './workspace.ts';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const TOOL_DECLARATIONS: Record<ToolName, FunctionDeclaration> = {
  read: {
    name: 'read',
    description:
      'Read the contents of a file in the workspace. Returns line-numbered output. Use offset and limit for large files.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'Relative path to the file inside the workspace, e.g. "src/math.mjs".',
        },
        offset: {
          type: Type.INTEGER,
          description: '1-based starting line number (optional, defaults to 1).',
        },
        limit: {
          type: Type.INTEGER,
          description: 'Maximum number of lines to return (optional, defaults to 400).',
        },
      },
      required: ['path'],
    },
  },
  write: {
    name: 'write',
    description: 'Create a new file or completely overwrite an existing file in the workspace.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'Relative file path inside the workspace.',
        },
        content: {
          type: Type.STRING,
          description: 'The complete file content to write.',
        },
      },
      required: ['path', 'content'],
    },
  },
  edit: {
    name: 'edit',
    description:
      'Perform a targeted string replacement in an existing file. oldText must match the file content exactly and uniquely.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'Relative file path inside the workspace.',
        },
        oldText: {
          type: Type.STRING,
          description: 'Exact existing text block to replace (include surrounding lines if needed for uniqueness).',
        },
        newText: {
          type: Type.STRING,
          description: 'Replacement text block.',
        },
      },
      required: ['path', 'oldText', 'newText'],
    },
  },
  bash: {
    name: 'bash',
    description:
      'Execute a shell command inside the workspace directory (e.g. run tests, node scripts, python, git, inspect files).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        command: {
          type: Type.STRING,
          description: 'The bash command to execute inside the workspace root.',
        },
      },
      required: ['command'],
    },
  },
  grep: {
    name: 'grep',
    description: 'Search for a text or regex pattern across workspace files.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        pattern: {
          type: Type.STRING,
          description: 'Regex or substring pattern to search for.',
        },
        path: {
          type: Type.STRING,
          description: 'Optional relative directory or file to scope the search (defaults to ".").',
        },
      },
      required: ['pattern'],
    },
  },
  find: {
    name: 'find',
    description: 'Find files in the workspace matching a filename substring.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        pattern: {
          type: Type.STRING,
          description: 'Optional substring to match against relative file paths.',
        },
        path: {
          type: Type.STRING,
          description: 'Optional starting directory (defaults to ".").',
        },
      },
    },
  },
  ls: {
    name: 'ls',
    description: 'List files and subdirectories in a workspace directory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'Relative directory path (defaults to ".").',
        },
      },
    },
  },
};

function toOpenAITools(enabledTools: ToolName[]) {
  const schemaMap: Record<ToolName, { description: string; parameters: Record<string, unknown> }> = {
    read: {
      description: TOOL_DECLARATIONS.read.description || '',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file inside workspace.' },
          offset: { type: 'integer', description: '1-based start line.' },
          limit: { type: 'integer', description: 'Max lines.' },
        },
        required: ['path'],
      },
    },
    write: {
      description: TOOL_DECLARATIONS.write.description || '',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
    edit: {
      description: TOOL_DECLARATIONS.edit.description || '',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' },
        },
        required: ['path', 'oldText', 'newText'],
      },
    },
    bash: {
      description: TOOL_DECLARATIONS.bash.description || '',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
        },
        required: ['command'],
      },
    },
    grep: {
      description: TOOL_DECLARATIONS.grep.description || '',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['pattern'],
      },
    },
    find: {
      description: TOOL_DECLARATIONS.find.description || '',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
        },
      },
    },
    ls: {
      description: TOOL_DECLARATIONS.ls.description || '',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
      },
    },
  };

  return enabledTools.map((name) => ({
    type: 'function',
    function: {
      name,
      description: schemaMap[name].description,
      parameters: schemaMap[name].parameters,
    },
  }));
}

function mapThinkingLevel(level: ThinkingOption): ThinkingLevel {
  if (level === 'LOW') return ThinkingLevel.LOW;
  if (level === 'MEDIUM') return ThinkingLevel.MEDIUM;
  return ThinkingLevel.HIGH;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) nonAscii++;
  }
  const ascii = text.length - nonAscii;
  return Math.ceil(nonAscii * 1.15 + ascii / 3.5);
}

function truncateTextToTokens(text: string, maxTokens: number, suffix: string): string {
  if (!text || maxTokens <= 0 || estimateTokens(text) <= maxTokens) return text;
  const approxRatio = maxTokens / Math.max(1, estimateTokens(text));
  let cutoff = Math.max(80, Math.floor(text.length * approxRatio * 0.9));
  let sliced = text.slice(0, cutoff);
  while (sliced.length > 80 && estimateTokens(sliced + suffix) > maxTokens) {
    cutoff = Math.floor(cutoff * 0.85);
    sliced = text.slice(0, cutoff);
  }
  return `${sliced.trimEnd()}\n${suffix}`;
}

function buildSystemInstruction(enabledTools: ToolName[], customInstruction?: string): string {
  const toolList = enabledTools.length > 0 ? enabledTools.join(', ') : 'none (chat only)';
  return [
    'You are Pi, a minimal, precise, Unix-minded coding agent running inside an interactive web workspace.',
    `Available tools in this session: ${toolList}.`,
    'Guidelines:',
    '- Always inspect existing files with `read`, `ls`, `find`, or `grep` before making assumptions or edits.',
    '- When reading large files, use `read` with `offset` and `limit` (e.g. 120 lines per chunk) to preserve context.',
    '- Prefer targeted `edit` calls over rewriting entire files with `write` when modifying existing files.',
    '- After editing code, verify your changes using `bash` (for example running tests or executing the script) if `bash` is enabled.',
    '- Keep explanations clear, concise, and direct. Respond in the same language as the user.',
    '- If a tool is disabled in this session, clearly explain that it is restricted by the active tool allowlist rather than pretending to execute it.',
    customInstruction ? `\nUser workspace instructions:\n${customInstruction}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildCompactPiSystemPrompt(enabledTools: ToolName[], customInstruction?: string): string {
  const toolList = enabledTools.length > 0 ? enabledTools.join(', ') : 'none (chat only)';
  const lines = [
    `You are Pi, a precise coding agent. Enabled tools: ${toolList}.`,
    'Be concise. Inspect files before editing; read large files in small chunks (offset/limit<=120) to keep context within budget.',
  ];
  if (customInstruction?.trim()) {
    lines.push(`Workspace rules:\n${customInstruction.trim()}`);
  }
  return lines.join('\n');
}

function formatUserPromptWithFiles(
  msg: ChatMessage,
  options?: { hasReadTool?: boolean; maxAttachmentTokens?: number }
): string {
  let text = msg.content;
  const hasReadTool = options?.hasReadTool ?? false;
  const maxAttachmentTokens = options?.maxAttachmentTokens ?? 2400;

  if (msg.attachedFiles && msg.attachedFiles.length > 0) {
    const perFileBudget = Math.max(
      260,
      Math.floor(maxAttachmentTokens / msg.attachedFiles.length)
    );
    const snippets: string[] = [];

    for (const filePath of msg.attachedFiles) {
      try {
        if (hasReadTool) {
          const { numbered, totalLines, size } = readWorkspaceFile(filePath, 1, 45);
          if (totalLines <= 40 && estimateTokens(numbered) <= Math.min(450, perFileBudget)) {
            snippets.push(
              `<attached_file path="${filePath}" lines="${totalLines}">\n${numbered}\n</attached_file>`
            );
          } else {
            const preview = readWorkspaceFile(filePath, 1, 20);
            const clippedPreview = truncateTextToTokens(
              preview.numbered,
              Math.min(320, perFileBudget),
              '... [preview truncated]'
            );
            snippets.push(
              `<attached_file path="${filePath}" total_lines="${totalLines}" size_bytes="${size}" preview_lines="1-20">\n${clippedPreview}\n</attached_file>\n[Context hint: Only a short preview of "${filePath}" is inline. Use \`read\` with offset/limit (e.g. limit=120) to inspect the rest as needed.]`
            );
          }
        } else {
          const { numbered, totalLines } = readWorkspaceFile(filePath, 1, 200);
          const clipped = truncateTextToTokens(
            numbered,
            perFileBudget,
            `... [truncated for context budget, total ${totalLines} lines]`
          );
          snippets.push(`<attached_file path="${filePath}">\n${clipped}\n</attached_file>`);
        }
      } catch {
        snippets.push(`<attached_file path="${filePath}">[File unavailable]</attached_file>`);
      }
    }
    text = `${snippets.join('\n\n')}\n\n${text}`;
  }
  return text;
}

function buildInitialContents(messages: ChatMessage[], hasReadTool = true): Content[] {
  const contents: Content[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: formatUserPromptWithFiles(msg, { hasReadTool, maxAttachmentTokens: 4000 }) }],
      });
    } else if (msg.role === 'assistant' && msg.content.trim()) {
      contents.push({ role: 'model', parts: [{ text: msg.content }] });
    }
  }
  return contents;
}

async function executeTool(
  name: ToolName,
  args: Record<string, unknown>,
  signal: AbortSignal,
  defaultReadLimit = 400
): Promise<{ output: string; status: 'done' | 'error'; diff?: DiffLine[]; mutated: boolean }> {
  try {
    switch (name) {
      case 'read': {
        const filePath = String(args.path ?? '');
        const offset = typeof args.offset === 'number' ? args.offset : 1;
        const limit = typeof args.limit === 'number' ? args.limit : defaultReadLimit;
        const res = readWorkspaceFile(filePath, offset, limit);
        return {
          output: `File: ${filePath} (${res.totalLines} lines, ${res.size} bytes)\n${res.numbered}`,
          status: 'done',
          mutated: false,
        };
      }
      case 'write': {
        const filePath = String(args.path ?? '');
        const content = String(args.content ?? '');
        const res = writeWorkspaceFile(filePath, content);
        return {
          output: `Wrote ${filePath} (${res.lines} lines, ${res.bytes} bytes).`,
          status: 'done',
          mutated: true,
        };
      }
      case 'edit': {
        const filePath = String(args.path ?? '');
        const oldText = String(args.oldText ?? '');
        const newText = String(args.newText ?? '');
        const res = editWorkspaceFile(filePath, oldText, newText);
        const diffSummary = res.diff
          .map((d) => {
            if (d.type === 'add') return `+ ${d.content}`;
            if (d.type === 'remove') return `- ${d.content}`;
            return `  ${d.content}`;
          })
          .join('\n');
        return {
          output: `Edited ${filePath} (${res.linesChanged} lines changed).\n${diffSummary}`,
          status: 'done',
          diff: res.diff,
          mutated: true,
        };
      }
      case 'bash': {
        const command = String(args.command ?? '');
        const res = await runWorkspaceBash(command, signal);
        const parts: string[] = [];
        if (res.stdout) parts.push(res.stdout);
        if (res.stderr) parts.push(`[stderr]\n${res.stderr}`);
        parts.push(`[exit code: ${res.exitCode ?? 'null'} · ${res.durationMs}ms]`);
        return {
          output: parts.join('\n\n'),
          status: res.exitCode === 0 ? 'done' : 'error',
          mutated: true,
        };
      }
      case 'grep': {
        const pattern = String(args.pattern ?? '');
        const target = typeof args.path === 'string' ? args.path : '.';
        const matches = grepWorkspace(pattern, target);
        return {
          output:
            matches.length > 0
              ? matches.join('\n')
              : `No matches found for "${pattern}" in ${target}.`,
          status: 'done',
          mutated: false,
        };
      }
      case 'find': {
        const pattern = typeof args.pattern === 'string' ? args.pattern : '';
        const target = typeof args.path === 'string' ? args.path : '.';
        const files = findWorkspaceFiles(pattern, target);
        return {
          output: files.length > 0 ? files.join('\n') : 'No matching files found.',
          status: 'done',
          mutated: false,
        };
      }
      case 'ls': {
        const target = typeof args.path === 'string' ? args.path : '.';
        const entries = listWorkspaceDir(target);
        return {
          output: entries.length > 0 ? entries.join('\n') : '(empty directory)',
          status: 'done',
          mutated: false,
        };
      }
      default:
        return {
          output: `Unknown tool: ${String(name)}`,
          status: 'error',
          mutated: false,
        };
    }
  } catch (err) {
    return {
      output: err instanceof Error ? err.message : String(err),
      status: 'error',
      mutated: false,
    };
  }
}

async function resolveExecutablePath(cmd: string): Promise<string | undefined> {
  const trimmed = cmd.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const abs = path.isAbsolute(trimmed) ? trimmed : path.resolve(WORKSPACE_ROOT, trimmed);
    return fs.existsSync(abs) ? abs : undefined;
  }

  return await new Promise<string | undefined>((resolve) => {
    const lookupBin = process.platform === 'win32' ? 'where' : 'which';
    try {
      const child = spawn(lookupBin, [trimmed], {
        cwd: WORKSPACE_ROOT,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(undefined);
      }, 1000);
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) {
          const firstLine = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
          resolve(firstLine || undefined);
        } else {
          resolve(undefined);
        }
      });
    } catch {
      resolve(undefined);
    }
  });
}

function appendRpcEvent(events: string[], label: string): string[] {
  const next = [...events];
  if (label === 'message_update' && next.length > 0) {
    const last = next[next.length - 1];
    if (last === 'message_update') {
      next[next.length - 1] = 'message_update ×2';
      return next;
    }
    const match = /^message_update ×(\d+)$/.exec(last);
    if (match) {
      next[next.length - 1] = `message_update ×${Number(match[1]) + 1}`;
      return next;
    }
  }
  if (next.length >= 24) {
    next.splice(1, 1);
  }
  next.push(label);
  return next;
}

function extractResolvedModel(evt: Record<string, unknown>): string | undefined {
  const msg = evt.message as { provider?: unknown; model?: unknown } | undefined;
  const provider =
    typeof msg?.provider === 'string'
      ? msg.provider
      : typeof evt.provider === 'string'
      ? evt.provider
      : undefined;
  const model =
    typeof msg?.model === 'string'
      ? msg.model
      : typeof evt.model === 'string'
      ? evt.model
      : undefined;
  if (provider && model && !model.includes('/')) {
    return `${provider}/${model}`;
  }
  return model || undefined;
}

const piCapabilitiesCache = new Map<string, Promise<Set<string>>>();

function getPiCapabilities(piCommand: string): Promise<Set<string>> {
  const key = piCommand.trim() || 'pi';
  const existing = piCapabilitiesCache.get(key);
  if (existing) return existing;

  const probe = new Promise<Set<string>>((resolve) => {
    const supported = new Set<string>();
    try {
      const child = spawn(key, ['--help'], {
        cwd: WORKSPACE_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(supported);
      }, 1500);
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.stderr.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(supported);
      });
      child.on('close', () => {
        clearTimeout(timer);
        const candidates = [
          '--no-extensions',
          '--no-skills',
          '--no-prompt-templates',
          '--no-themes',
          '--no-session',
          '--system-prompt',
          '--append-system-prompt',
        ];
        for (const flag of candidates) {
          if (out.includes(flag)) {
            supported.add(flag);
          }
        }
        resolve(supported);
      });
    } catch {
      resolve(supported);
    }
  });

  piCapabilitiesCache.set(key, probe);
  return probe;
}

function formatPiCommand(piCommand: string, cliArgs: string[]): string {
  const parts = [piCommand];
  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === '--append-system-prompt' && i + 1 < cliArgs.length) {
      parts.push(arg, '"<AGENTS.md>"');
      i++;
    } else if (arg === '--system-prompt' && i + 1 < cliArgs.length) {
      parts.push(arg, '"<compact>"');
      i++;
    } else if (/\s/.test(arg)) {
      parts.push(JSON.stringify(arg));
    } else {
      parts.push(arg);
    }
  }
  return parts.join(' ');
}

export async function detectEnginesStatus(piCommand = 'pi'): Promise<EngineStatus> {
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY);
  const openaiKeyConfigured = Boolean(process.env.OPENAI_API_KEY);

  const [piPath, piCheck] = await Promise.all([
    resolveExecutablePath(piCommand),
    new Promise<{ available: boolean; version?: string }>((resolve) => {
      try {
        const child = spawn(piCommand, ['--version'], {
          cwd: WORKSPACE_ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve({ available: false });
        }, 1500);

        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
        });
        child.on('error', () => {
          clearTimeout(timer);
          resolve({ available: false });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) {
            resolve({ available: true, version: out.trim() || 'installed' });
          } else {
            resolve({ available: false });
          }
        });
      } catch {
        resolve({ available: false });
      }
    }),
  ]);

  return {
    piCliAvailable: piCheck.available,
    piVersion: piCheck.version,
    piPath,
    geminiConfigured,
    openaiKeyConfigured,
  };
}

export interface AgentRunParams {
  engine?: EngineMode;
  messages: ChatMessage[];
  model: string;
  thinkingLevel: ThinkingOption;
  maxSteps?: number;
  baseUrl?: string;
  piCommand?: string;
  piProvider?: string;
  piSlimMode?: boolean;
  contextBudget?: number;
  enabledTools: ToolName[];
  customInstruction?: string;
  signal: AbortSignal;
  emit: (event: string, data: unknown) => void;
}

async function runGeminiAgentStream(params: AgentRunParams): Promise<void> {
  const {
    messages,
    model,
    thinkingLevel,
    maxSteps = 12,
    enabledTools,
    customInstruction,
    signal,
    emit,
  } = params;
  const ai = getAiClient();
  const targetModel = model || 'gemini-4-hydrogen';
  emit('engine_trace', {
    engine: 'gemini',
    resolvedModel: targetModel,
  } satisfies EngineTrace);

  const functionDeclarations = enabledTools.map((t) => TOOL_DECLARATIONS[t]).filter(Boolean);
  const contents = buildInitialContents(messages, enabledTools.includes('read'));
  const systemInstruction = buildSystemInstruction(enabledTools, customInstruction);

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const clampedSteps = Math.min(Math.max(1, maxSteps), 30);

  for (let step = 0; step < clampedSteps; step++) {
    if (signal.aborted) {
      emit('done', { aborted: true });
      return;
    }

    const stream = await ai.models.generateContentStream({
      model: model || 'gemini-4-hydrogen',
      contents,
      config: {
        systemInstruction,
        thinkingConfig: {
          thinkingLevel: mapThinkingLevel(thinkingLevel),
        },
        ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
      },
    });

    const assembledParts: Part[] = [];
    const pendingCalls: Array<{ id: string; name: ToolName; args: Record<string, unknown> }> = [];

    for await (const chunk of stream) {
      if (signal.aborted) {
        emit('done', { aborted: true });
        return;
      }

      if (chunk.usageMetadata) {
        totalInputTokens = chunk.usageMetadata.promptTokenCount ?? totalInputTokens;
        totalOutputTokens += chunk.usageMetadata.candidatesTokenCount ?? 0;
      }

      const candidateParts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (const part of candidateParts) {
        if (part.thought && part.text) {
          emit('thought_delta', { text: part.text });
        } else if (part.text) {
          emit('text_delta', { text: part.text });
        }

        if (part.functionCall) {
          const callId =
            part.functionCall.id ||
            `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          pendingCalls.push({
            id: callId,
            name: part.functionCall.name as ToolName,
            args: (part.functionCall.args as Record<string, unknown>) ?? {},
          });
          assembledParts.push({
            ...part,
            functionCall: {
              ...part.functionCall,
              id: callId,
            },
          });
        } else if (part.thoughtSignature) {
          assembledParts.push(part);
        } else if (typeof part.text === 'string') {
          const last = assembledParts[assembledParts.length - 1];
          if (
            last &&
            typeof last.text === 'string' &&
            Boolean(last.thought) === Boolean(part.thought) &&
            !last.thoughtSignature &&
            !last.functionCall
          ) {
            last.text += part.text;
          } else {
            assembledParts.push({ ...part });
          }
        } else {
          assembledParts.push(part);
        }
      }
    }

    if (assembledParts.length > 0) {
      contents.push({ role: 'model', parts: assembledParts });
    }

    if (pendingCalls.length === 0) {
      emit('turn_done', {
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
        },
      });
      emit('done', { aborted: false });
      return;
    }

    const functionResponseParts: Part[] = [];
    let anyWorkspaceMutated = false;

    for (const call of pendingCalls) {
      if (signal.aborted) {
        emit('done', { aborted: true });
        return;
      }

      const startTime = Date.now();
      emit('tool_start', {
        id: call.id,
        name: call.name,
        args: call.args,
      });

      let toolRes: { output: string; status: 'done' | 'error'; diff?: DiffLine[]; mutated: boolean };
      if (!enabledTools.includes(call.name)) {
        toolRes = {
          output: `Tool "${call.name}" is disabled by the active session allowlist (--tools).`,
          status: 'error',
          mutated: false,
        };
      } else {
        toolRes = await executeTool(call.name, call.args, signal);
      }

      if (toolRes.mutated) {
        anyWorkspaceMutated = true;
      }

      emit('tool_end', {
        id: call.id,
        name: call.name,
        status: toolRes.status,
        result: toolRes.output,
        diff: toolRes.diff,
        durationMs: Date.now() - startTime,
      });

      functionResponseParts.push({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: {
            output: toolRes.output,
            status: toolRes.status,
          },
        },
      });
    }

    if (anyWorkspaceMutated) {
      emit('workspace_changed', {});
    }

    contents.push({
      role: 'user',
      parts: functionResponseParts,
    });
  }

  emit('turn_done', {
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
    },
  });
  emit('done', { aborted: false });
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

function compactOpenAIMessages(messages: OpenAIMessage[], maxInputTokens: number): void {
  if (maxInputTokens <= 0) return;
  const estimateAll = () =>
    messages.reduce((sum, m) => sum + estimateTokens(m.content || '') + 16, 0);

  // Drop oldest non-system messages (keeping system at index 0 and latest user turn)
  while (messages.length > 3 && estimateAll() > maxInputTokens) {
    // If removing an assistant message with tool_calls, also remove its following tool responses
    const idx = 1;
    const removed = messages.splice(idx, 1)[0];
    if (removed?.role === 'assistant' && removed.tool_calls && removed.tool_calls.length > 0) {
      while (messages.length > 2 && messages[idx]?.role === 'tool') {
        messages.splice(idx, 1);
      }
    }
  }

  // If still over budget, trim long tool/assistant messages except the very last message
  if (estimateAll() > maxInputTokens) {
    for (let i = 1; i < messages.length - 1; i++) {
      const m = messages[i];
      if (m.content && estimateTokens(m.content) > 450) {
        m.content = truncateTextToTokens(
          m.content,
          350,
          '... [trimmed to fit context budget]'
        );
      }
    }
  }
}

async function runOpenAICompatStream(params: AgentRunParams): Promise<void> {
  const {
    messages,
    model,
    baseUrl = 'http://localhost:11434/v1',
    maxSteps = 12,
    contextBudget = 0,
    enabledTools,
    customInstruction,
    signal,
    emit,
  } = params;

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/chat/completions')
    ? cleanBase
    : `${cleanBase}/chat/completions`;
  emit('engine_trace', {
    engine: 'openai-compat',
    command: endpoint,
    resolvedModel: model,
  } satisfies EngineTrace);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const hasReadTool = enabledTools.includes('read');
  const systemText =
    contextBudget > 0 && contextBudget <= 16384
      ? buildCompactPiSystemPrompt(enabledTools, customInstruction)
      : buildSystemInstruction(enabledTools, customInstruction);
  const maxAttachmentTokens =
    contextBudget > 0
      ? Math.max(400, Math.floor(contextBudget * 0.28))
      : 3200;

  const chatMessages: OpenAIMessage[] = [{ role: 'system', content: systemText }];

  for (const m of messages) {
    if (m.role === 'user') {
      chatMessages.push({
        role: 'user',
        content: formatUserPromptWithFiles(m, { hasReadTool, maxAttachmentTokens }),
      });
    } else if (m.role === 'assistant' && m.content.trim()) {
      chatMessages.push({ role: 'assistant', content: m.content });
    }
  }

  const tools = enabledTools.length > 0 ? toOpenAITools(enabledTools) : undefined;
  const toolOverhead = enabledTools.length * 210;
  const maxInputTokens =
    contextBudget > 0
      ? Math.max(900, contextBudget - toolOverhead - Math.max(1500, Math.floor(contextBudget * 0.35)))
      : 0;
  const defaultReadLimit = contextBudget > 0 && contextBudget <= 16384 ? 120 : 400;
  const maxToolOutputTokens =
    contextBudget > 0 ? Math.max(500, Math.floor(contextBudget * 0.28)) : 6000;

  const clampedSteps = Math.min(Math.max(1, maxSteps), 30);
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  for (let step = 0; step < clampedSteps; step++) {
    if (signal.aborted) {
      emit('done', { aborted: true });
      return;
    }

    if (maxInputTokens > 0) {
      compactOpenAIMessages(chatMessages, maxInputTokens);
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model,
        messages: chatMessages,
        stream: true,
        ...(tools ? { tools } : {}),
      }),
    });

    if (!res.ok || !res.body) {
      const errBody = await res.text();
      throw new Error(`OpenAI-compatible endpoint error (${res.status}): ${errBody}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let assistantText = '';
    const toolCallMap = new Map<
      number,
      { id: string; name: string; argumentsText: string }
    >();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payloadStr = line.slice(5).trim();
        if (payloadStr === '[DONE]') continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payloadStr);
        } catch {
          continue;
        }

        const usage = parsed.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (usage) {
          totalInputTokens = usage.prompt_tokens ?? totalInputTokens;
          totalOutputTokens += usage.completion_tokens ?? 0;
        }

        const choices = parsed.choices as Array<{
          delta?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }> | undefined;

        const delta = choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.reasoning_content) {
          emit('thought_delta', { text: delta.reasoning_content });
        }
        if (delta.content) {
          assistantText += delta.content;
          emit('text_delta', { text: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const existing = toolCallMap.get(idx) ?? {
              id: tc.id || `call_${Date.now()}_${idx}`,
              name: '',
              argumentsText: '',
            };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name += tc.function.name;
            if (tc.function?.arguments) existing.argumentsText += tc.function.arguments;
            toolCallMap.set(idx, existing);
          }
        }
      }
    }

    const calls = Array.from(toolCallMap.values()).filter((c) => c.name);
    if (calls.length === 0) {
      emit('turn_done', {
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      });
      emit('done', { aborted: false });
      return;
    }

    chatMessages.push({
      role: 'assistant',
      content: assistantText || null,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.argumentsText || '{}' },
      })),
    });

    let anyMutated = false;
    for (const c of calls) {
      if (signal.aborted) {
        emit('done', { aborted: true });
        return;
      }
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(c.argumentsText || '{}');
      } catch {
        parsedArgs = {};
      }
      const toolName = c.name as ToolName;
      const startTime = Date.now();
      emit('tool_start', { id: c.id, name: toolName, args: parsedArgs });

      const toolRes = enabledTools.includes(toolName)
        ? await executeTool(toolName, parsedArgs, signal, defaultReadLimit)
        : {
            output: `Tool "${toolName}" is disabled by the active session allowlist.`,
            status: 'error' as const,
            mutated: false,
          };

      if (toolRes.mutated) anyMutated = true;

      emit('tool_end', {
        id: c.id,
        name: toolName,
        status: toolRes.status,
        result: toolRes.output,
        diff: toolRes.diff,
        durationMs: Date.now() - startTime,
      });

      const modelToolOutput = truncateTextToTokens(
        toolRes.output,
        maxToolOutputTokens,
        '... [output truncated to fit context budget; request smaller offset/limit if needed]'
      );

      chatMessages.push({
        role: 'tool',
        tool_call_id: c.id,
        content: modelToolOutput,
      });
    }

    if (anyMutated) {
      emit('workspace_changed', {});
    }
  }

  emit('turn_done', {
    usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
  });
  emit('done', { aborted: false });
}

interface PiRpcMessage {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: Array<{ type?: string; text?: string; thinking?: string }>;
}

function buildPiPromptText(
  messages: ChatMessage[],
  options: { enabledTools: ToolName[]; contextBudget?: number; slimMode?: boolean }
): string {
  const latestUserIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return i;
    }
    return -1;
  })();
  if (latestUserIdx === -1) return '';

  const hasReadTool = options.enabledTools.includes('read');
  const budget = options.contextBudget && options.contextBudget > 0 ? options.contextBudget : 0;
  const slimMode = options.slimMode !== false;

  const fixedOverhead =
    (slimMode ? 120 : 2500) + options.enabledTools.length * 210;
  const generationReserve =
    budget > 0 ? Math.max(1600, Math.floor(budget * 0.38)) : 0;
  const totalPromptBudget =
    budget > 0
      ? Math.max(700, budget - fixedOverhead - generationReserve)
      : 10000;

  const maxAttachmentTokens = Math.max(350, Math.floor(totalPromptBudget * 0.45));
  let latestPrompt = formatUserPromptWithFiles(messages[latestUserIdx], {
    hasReadTool,
    maxAttachmentTokens,
  });
  latestPrompt = truncateTextToTokens(
    latestPrompt,
    Math.max(500, Math.floor(totalPromptBudget * 0.85)),
    '... [prompt truncated to fit context window]'
  );

  const priorTurns = messages
    .slice(0, latestUserIdx)
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0);

  if (priorTurns.length === 0) {
    return latestPrompt;
  }

  let remainingTokens = totalPromptBudget - estimateTokens(latestPrompt) - 40;
  if (remainingTokens <= 180) {
    return latestPrompt;
  }

  const selectedTurns: string[] = [];
  const recentCandidates = priorTurns.slice(-10);
  let omittedCount = priorTurns.length - recentCandidates.length;

  for (let i = recentCandidates.length - 1; i >= 0; i--) {
    const m = recentCandidates[i];
    const prefix = m.role === 'user' ? 'User' : 'Assistant';
    const perTurnCap = Math.max(180, Math.floor(remainingTokens * 0.55));
    const body = truncateTextToTokens(
      m.content.trim(),
      perTurnCap,
      '... [trimmed]'
    );
    const entry = `${prefix}: ${body}`;
    const entryTokens = estimateTokens(entry) + 4;
    if (entryTokens > remainingTokens) {
      omittedCount += i + 1;
      break;
    }
    selectedTurns.unshift(entry);
    remainingTokens -= entryTokens;
  }

  if (selectedTurns.length === 0) {
    return latestPrompt;
  }

  const omittedNote =
    omittedCount > 0 ? `[...已省略更早 ${omittedCount} 轮对话以控制上下文窗口...]\n\n` : '';
  return `<conversation_history>\n${omittedNote}${selectedTurns.join('\n\n')}\n</conversation_history>\n\n${latestPrompt}`;
}

function extractPiMessageError(evt: Record<string, unknown>): string | undefined {
  if (typeof evt.errorMessage === 'string' && evt.errorMessage.trim()) {
    return evt.errorMessage.trim();
  }
  if (typeof evt.error === 'string' && evt.error.trim()) {
    return evt.error.trim();
  }
  const msg = evt.message as PiRpcMessage | undefined;
  if (msg) {
    if (typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) {
      return msg.errorMessage.trim();
    }
    if (msg.stopReason === 'error') {
      return 'Pi 模型调用失败 (stopReason: error)';
    }
  }
  const ae = evt.assistantMessageEvent as Record<string, unknown> | undefined;
  if (ae) {
    if (typeof ae.errorMessage === 'string' && ae.errorMessage.trim()) {
      return ae.errorMessage.trim();
    }
    const aeErr = ae.error as PiRpcMessage | { message?: string } | undefined;
    if (aeErr && typeof aeErr === 'object') {
      if ('errorMessage' in aeErr && typeof aeErr.errorMessage === 'string' && aeErr.errorMessage.trim()) {
        return aeErr.errorMessage.trim();
      }
      if ('message' in aeErr && typeof aeErr.message === 'string' && aeErr.message.trim()) {
        return aeErr.message.trim();
      }
    }
  }
  if (Array.isArray(evt.messages)) {
    for (let i = evt.messages.length - 1; i >= 0; i--) {
      const m = evt.messages[i] as PiRpcMessage | undefined;
      if (m?.role === 'assistant') {
        if (typeof m.errorMessage === 'string' && m.errorMessage.trim()) {
          return m.errorMessage.trim();
        }
        if (m.stopReason === 'error') {
          return 'Pi 模型调用失败 (stopReason: error)';
        }
      }
    }
  }
  return undefined;
}

async function buildPiCliArgs(options: {
  piCommand: string;
  model: string;
  piProvider?: string;
  thinkingLevel: ThinkingOption;
  enabledTools: ToolName[];
  slimMode: boolean;
  customInstruction?: string;
}): Promise<string[]> {
  const {
    piCommand,
    model,
    piProvider,
    thinkingLevel,
    enabledTools,
    slimMode,
    customInstruction,
  } = options;

  const caps = await getPiCapabilities(piCommand);
  const cliArgs = ['--mode', 'rpc'];

  if (piProvider && model) {
    cliArgs.push('--model', `${piProvider}/${model}`);
  } else if (model) {
    cliArgs.push('--model', model);
  }
  cliArgs.push('--thinking', thinkingLevel.toLowerCase());

  if (enabledTools.length > 0) {
    cliArgs.push('--tools', enabledTools.join(','));
  } else {
    cliArgs.push('--no-tools');
  }

  if (caps.has('--no-session')) {
    cliArgs.push('--no-session');
  }

  if (slimMode) {
    if (caps.has('--no-extensions')) cliArgs.push('--no-extensions');
    if (caps.has('--no-skills')) cliArgs.push('--no-skills');
    if (caps.has('--no-prompt-templates')) cliArgs.push('--no-prompt-templates');
    if (caps.has('--no-themes')) cliArgs.push('--no-themes');
    if (caps.has('--system-prompt')) {
      cliArgs.push('--system-prompt', buildCompactPiSystemPrompt(enabledTools, customInstruction));
    } else if (customInstruction?.trim() && caps.has('--append-system-prompt')) {
      cliArgs.push('--append-system-prompt', customInstruction.trim());
    }
  } else if (customInstruction?.trim()) {
    cliArgs.push('--append-system-prompt', customInstruction.trim());
  }

  return cliArgs;
}

async function runPiRpcStream(params: AgentRunParams): Promise<void> {
  const {
    messages,
    model,
    thinkingLevel,
    piCommand = 'pi',
    piProvider,
    piSlimMode = true,
    contextBudget = 0,
    enabledTools,
    customInstruction,
    signal,
    emit,
  } = params;

  const promptText = buildPiPromptText(messages, {
    enabledTools,
    contextBudget,
    slimMode: piSlimMode,
  });
  if (!promptText) {
    emit('done', { aborted: false });
    return;
  }

  const cliArgs = await buildPiCliArgs({
    piCommand,
    model,
    piProvider,
    thinkingLevel,
    enabledTools,
    slimMode: piSlimMode,
    customInstruction,
  });

  const piPath = await resolveExecutablePath(piCommand);
  const fullCommand = formatPiCommand(piCommand, cliArgs);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(piCommand, cliArgs, {
      cwd: WORKSPACE_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let streamedTextForTurn = false;
    let streamedThoughtForTurn = false;
    let hasAssistantText = false;
    let hasToolCalls = false;
    let emittedError = false;
    let lastErrorMessage: string | undefined;
    const toolTimers = new Map<string, number>();
    let rpcEvents: string[] = [];
    let resolvedModel: string | undefined;

    const emitTrace = () => {
      emit('engine_trace', {
        engine: 'pi-rpc',
        command: fullCommand,
        pid: child.pid,
        piPath,
        resolvedModel,
        cwd: WORKSPACE_ROOT,
        rpcEvents,
      } satisfies EngineTrace);
    };

    const reportError = (msg: string) => {
      const clean = msg.trim();
      if (!clean) return;
      lastErrorMessage = clean;
      if (!emittedError) {
        emittedError = true;
        console.error(`[pi-rpc] error pid=${child.pid}: ${clean}`);
        emit('error', { message: clean });
      }
    };

    if (child.pid) {
      console.log(
        `[pi-rpc] spawn pid=${child.pid} bin=${piPath ?? piCommand} cwd=${WORKSPACE_ROOT} cmd=${fullCommand}`
      );
      emitTrace();
    }

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const onAbort = () => {
      try {
        child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!settled) {
          child.kill('SIGTERM');
          emit('done', { aborted: true });
          finish();
        }
      }, 300);
    };

    if (signal.aborted) {
      child.kill('SIGTERM');
      emit('done', { aborted: true });
      finish();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      finish(
        new Error(
          `无法启动本地 pi CLI (${piCommand})：${err.message}。请确认已安装 @mariozechner/pi-coding-agent（npm i -g @mariozechner/pi-coding-agent）或切换回内置引擎。`
        )
      );
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      if (text.trim()) {
        console.error(`[pi-rpc stderr pid=${child.pid}] ${text.trim()}`);
      }
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';

      for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;

        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }

        const type = String(evt.type ?? '');
        const maybeModel = extractResolvedModel(evt);
        if (maybeModel) {
          resolvedModel = maybeModel;
        }
        const maybeError = extractPiMessageError(evt);
        if (maybeError) {
          lastErrorMessage = maybeError;
        }

        if (type === 'response') {
          const cmd = typeof evt.command === 'string' ? evt.command : 'rpc';
          rpcEvents = appendRpcEvent(rpcEvents, `response(${cmd})`);
          emitTrace();
          if (evt.success === false) {
            reportError(String(evt.error || 'pi RPC command failed'));
          }
        } else if (type === 'message_start') {
          const msg = evt.message as PiRpcMessage | undefined;
          const role = msg?.role;
          if (role === 'assistant') {
            streamedTextForTurn = false;
            streamedThoughtForTurn = false;
          }
          rpcEvents = appendRpcEvent(rpcEvents, role ? `message_start(${role})` : 'message_start');
          emitTrace();
        } else if (type === 'message_update') {
          rpcEvents = appendRpcEvent(rpcEvents, 'message_update');
          const ae = (evt.assistantMessageEvent as Record<string, unknown>) || evt;
          const aeType = String(ae.type ?? '');
          if (aeType === 'text_delta' && typeof ae.delta === 'string') {
            streamedTextForTurn = true;
            hasAssistantText = true;
            emit('text_delta', { text: ae.delta });
          } else if (aeType === 'thinking_delta' && typeof ae.delta === 'string') {
            streamedThoughtForTurn = true;
            emit('thought_delta', { text: ae.delta });
          } else if (aeType === 'error' && maybeError) {
            reportError(maybeError);
          } else if (typeof evt.delta === 'string') {
            streamedTextForTurn = true;
            hasAssistantText = true;
            emit('text_delta', { text: evt.delta });
          }
        } else if (type === 'message_end') {
          const msg = evt.message as PiRpcMessage | undefined;
          const role = msg?.role;
          const stopTag = msg?.stopReason ? `:${msg.stopReason}` : '';
          rpcEvents = appendRpcEvent(
            rpcEvents,
            role ? `message_end(${role}${stopTag})` : 'message_end'
          );
          emitTrace();

          if (msg?.role === 'assistant') {
            if (Array.isArray(msg.content)) {
              if (!streamedThoughtForTurn) {
                const fullThinking = msg.content
                  .filter((c) => c.type === 'thinking' && typeof c.thinking === 'string')
                  .map((c) => c.thinking)
                  .join('');
                if (fullThinking) {
                  emit('thought_delta', { text: fullThinking });
                }
              }
              if (!streamedTextForTurn) {
                const fullText = msg.content
                  .filter((c) => c.type === 'text' && typeof c.text === 'string')
                  .map((c) => c.text)
                  .join('');
                if (fullText) {
                  hasAssistantText = true;
                  emit('text_delta', { text: fullText });
                }
              }
            }

            if (msg.stopReason === 'error' || (typeof msg.errorMessage === 'string' && msg.errorMessage.trim())) {
              reportError(
                msg.errorMessage?.trim() ||
                  'Pi 模型返回错误 (stopReason=error)，请检查模型或工具支持情况。'
              );
            }
          }
        } else if (type === 'tool_execution_start') {
          hasToolCalls = true;
          const id = String(evt.toolCallId || `pi_${Date.now()}`);
          const name = String(evt.toolName || evt.tool || 'bash') as ToolName;
          toolTimers.set(id, Date.now());
          rpcEvents = appendRpcEvent(rpcEvents, `tool_start(${name})`);
          emitTrace();
          emit('tool_start', {
            id,
            name,
            args: (evt.args as Record<string, unknown>) ?? {},
          });
        } else if (type === 'tool_execution_end') {
          const id = String(evt.toolCallId || '');
          const name = String(evt.toolName || evt.tool || 'bash') as ToolName;
          const start = toolTimers.get(id);
          const isErr = Boolean(evt.isError);
          rpcEvents = appendRpcEvent(rpcEvents, `tool_end(${name})`);
          emitTrace();
          let resultText = '';
          const resObj = evt.result as { content?: Array<{ text?: string }> } | string | undefined;
          if (typeof resObj === 'string') {
            resultText = resObj;
          } else if (resObj && Array.isArray(resObj.content)) {
            resultText = resObj.content.map((c) => c.text ?? '').join('\n');
          } else if (evt.result !== undefined) {
            resultText = JSON.stringify(evt.result, null, 2);
          }

          emit('tool_end', {
            id,
            name,
            status: isErr ? 'error' : 'done',
            result: resultText,
            durationMs: start ? Date.now() - start : undefined,
          });
          if (name === 'write' || name === 'edit' || name === 'bash') {
            emit('workspace_changed', {});
          }
        } else if (type === 'agent_end' || type === 'agent_settled') {
          rpcEvents = appendRpcEvent(rpcEvents, type);
          emitTrace();
          if (type === 'agent_settled' || evt.willRetry !== true) {
            if (!emittedError && !hasAssistantText && !hasToolCalls && !signal.aborted) {
              const fallbackErr =
                lastErrorMessage ||
                stderrBuf.trim() ||
                (enabledTools.length > 0
                  ? 'Pi CLI 已结束但模型未返回任何内容（也未产生流式 token）。很可能是当前本地模型或 Provider 网关不支持 Function Calling（--tools）参数导致请求被直接拒绝。请尝试在右侧「工具权限」切换为「纯对话」再试，或检查服务端与模型网关日志。'
                  : 'Pi CLI 已结束但未返回任何文本输出，请检查服务端终端或本地模型日志。');
              reportError(fallbackErr);
            }
            console.log(
              `[pi-rpc] done pid=${child.pid} model=${resolvedModel ?? (model || 'default')} text=${hasAssistantText} tools=${hasToolCalls} events=${rpcEvents.join(' -> ')}`
            );
            emit('done', { aborted: signal.aborted });
            try {
              child.stdin.end();
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
            finish();
          }
        }
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        emitTrace();
        if (!emittedError && !hasAssistantText && !hasToolCalls && !signal.aborted) {
          if (lastErrorMessage) {
            reportError(lastErrorMessage);
          } else if (stderrBuf.trim()) {
            reportError(stderrBuf.trim());
          } else if (code && code !== 0) {
            reportError(`Pi CLI 异常退出 (exit code ${code})`);
          }
        }
        emit('done', { aborted: signal.aborted });
        finish();
      }
    });

    // Send prompt command over stdin JSONL
    child.stdin.write(
      JSON.stringify({
        id: `prompt_${Date.now()}`,
        type: 'prompt',
        message: promptText,
      }) + '\n'
    );
  });
}

export async function runAgentStream(params: AgentRunParams): Promise<void> {
  const engine = params.engine || 'gemini';
  if (engine === 'openai-compat') {
    await runOpenAICompatStream(params);
    return;
  }
  if (engine === 'pi-rpc') {
    await runPiRpcStream(params);
    return;
  }
  await runGeminiAgentStream(params);
}

export interface EngineTestParams {
  engine: EngineMode;
  model: string;
  thinkingLevel?: ThinkingOption;
  baseUrl?: string;
  piCommand?: string;
  piProvider?: string;
  piSlimMode?: boolean;
  contextBudget?: number;
  enabledTools?: ToolName[];
}

export async function testEngineConnection(params: EngineTestParams): Promise<EngineTestResult> {
  const start = Date.now();
  const {
    engine,
    model,
    thinkingLevel = 'LOW',
    baseUrl = 'http://localhost:11434/v1',
    piCommand = 'pi',
    piProvider,
    piSlimMode = true,
    enabledTools = [],
  } = params;

  try {
    if (engine === 'gemini') {
      const ai = getAiClient();
      const targetModel = model || 'gemini-4-hydrogen';
      const response = await ai.models.generateContent({
        model: targetModel,
        contents: 'Reply with OK only.',
        config: {
          thinkingConfig: {
            thinkingLevel: mapThinkingLevel(thinkingLevel),
          },
        },
      });
      return {
        ok: true,
        engine,
        model: targetModel,
        latencyMs: Date.now() - start,
        reply: (response.text ?? '').trim() || 'OK',
        trace: {
          engine: 'gemini',
          resolvedModel: targetModel,
        },
      };
    }

    if (engine === 'openai-compat') {
      const cleanBase = baseUrl.replace(/\/+$/, '');
      const endpoint = cleanBase.endsWith('/chat/completions')
        ? cleanBase
        : `${cleanBase}/chat/completions`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (process.env.OPENAI_API_KEY) {
        headers.Authorization = `Bearer ${process.env.OPENAI_API_KEY}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'Reply with OK only.' }],
            max_tokens: 24,
            stream: false,
          }),
        });
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        const data = (await res.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
        };
        const reply = data.choices?.[0]?.message?.content?.trim() || 'OK';
        return {
          ok: true,
          engine,
          model,
          latencyMs: Date.now() - start,
          reply,
          trace: {
            engine: 'openai-compat',
            command: endpoint,
            resolvedModel: data.model || model,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // pi-rpc test
    const piPath = await resolveExecutablePath(piCommand);
    const cliArgs = await buildPiCliArgs({
      piCommand,
      model,
      piProvider,
      thinkingLevel,
      enabledTools,
      slimMode: piSlimMode,
    });
    const fullCommand = formatPiCommand(piCommand, cliArgs);

    const piResult = await new Promise<{
      ok: boolean;
      reply?: string;
      error?: string;
      pid?: number;
      resolvedModel?: string;
      rpcEvents: string[];
    }>((resolve) => {
      const child = spawn(piCommand, cliArgs, {
        cwd: WORKSPACE_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (child.pid) {
        console.log(`[pi-rpc:test] spawn pid=${child.pid} bin=${piPath ?? piCommand} cmd=${fullCommand}`);
      }

      let stdoutBuf = '';
      let stderrBuf = '';
      let collected = '';
      let settled = false;
      let rpcEvents: string[] = [];
      let resolvedModel: string | undefined;
      let lastErrorMessage: string | undefined;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          resolve({
            ok: false,
            error: 'Pi RPC 测试超时 (15s)',
            pid: child.pid,
            resolvedModel,
            rpcEvents,
          });
        }
      }, 15000);

      const doneOk = (text: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin.end();
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        const trimmed = text.trim();
        if (!trimmed || lastErrorMessage) {
          resolve({
            ok: false,
            error:
              lastErrorMessage ||
              stderrBuf.trim() ||
              (enabledTools.length > 0
                ? 'Pi CLI 未返回任何输出（当前携带 --tools 参数，请检查该模型/网关是否支持 Function Calling，或取消勾选工具后测试）。'
                : 'Pi CLI 未返回任何输出。'),
            pid: child.pid,
            resolvedModel,
            rpcEvents,
          });
          return;
        }
        resolve({
          ok: true,
          reply: trimmed,
          pid: child.pid,
          resolvedModel,
          rpcEvents,
        });
      };

      const doneErr = (errMsg: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin.end();
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve({
          ok: false,
          error: errMsg,
          pid: child.pid,
          resolvedModel,
          rpcEvents,
        });
      };

      child.on('error', (err) => {
        doneErr(`无法启动 "${piCommand}"：${err.message}`);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const t = chunk.toString('utf8');
        stderrBuf += t;
        if (t.trim()) {
          console.error(`[pi-rpc:test stderr pid=${child.pid}] ${t.trim()}`);
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';

        for (const raw of lines) {
          const line = raw.replace(/\r$/, '').trim();
          if (!line) continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          const type = String(evt.type ?? '');
          const maybeModel = extractResolvedModel(evt);
          if (maybeModel) {
            resolvedModel = maybeModel;
          }
          const maybeError = extractPiMessageError(evt);
          if (maybeError) {
            lastErrorMessage = maybeError;
          }

          if (type === 'response') {
            const cmd = typeof evt.command === 'string' ? evt.command : 'rpc';
            rpcEvents = appendRpcEvent(rpcEvents, `response(${cmd})`);
            if (evt.success === false) {
              doneErr(String(evt.error || 'Pi RPC 返回失败'));
              return;
            }
          } else if (type === 'message_start') {
            const msg = evt.message as PiRpcMessage | undefined;
            rpcEvents = appendRpcEvent(
              rpcEvents,
              msg?.role ? `message_start(${msg.role})` : 'message_start'
            );
          } else if (type === 'message_update') {
            rpcEvents = appendRpcEvent(rpcEvents, 'message_update');
            const ae = (evt.assistantMessageEvent as Record<string, unknown>) || evt;
            if (ae.type === 'text_delta' && typeof ae.delta === 'string') {
              collected += ae.delta;
            }
          } else if (type === 'message_end') {
            const msg = evt.message as PiRpcMessage | undefined;
            const stopTag = msg?.stopReason ? `:${msg.stopReason}` : '';
            rpcEvents = appendRpcEvent(
              rpcEvents,
              msg?.role ? `message_end(${msg.role}${stopTag})` : 'message_end'
            );
            if (!collected && msg?.role === 'assistant' && Array.isArray(msg.content)) {
              collected = msg.content
                .filter((c) => c.type === 'text' && typeof c.text === 'string')
                .map((c) => c.text)
                .join('');
            }
          } else if (type === 'agent_settled' || (type === 'agent_end' && evt.willRetry !== true)) {
            rpcEvents = appendRpcEvent(rpcEvents, type);
            doneOk(collected);
            return;
          }
        }
      });

      child.on('close', (code) => {
        if (!settled) {
          if (lastErrorMessage) {
            doneErr(lastErrorMessage);
          } else if (code && code !== 0) {
            doneErr(stderrBuf.trim() || `Pi 进程退出码: ${code}`);
          } else {
            doneOk(collected);
          }
        }
      });

      child.stdin.write(
        JSON.stringify({
          id: `test_${Date.now()}`,
          type: 'prompt',
          message: 'Reply with OK only.',
        }) + '\n'
      );
    });

    console.log(
      `[pi-rpc:test] ok=${piResult.ok} pid=${piResult.pid} model=${piResult.resolvedModel ?? model} events=${piResult.rpcEvents.join(' -> ')}`
    );

    return {
      ok: piResult.ok,
      engine,
      model,
      latencyMs: Date.now() - start,
      reply: piResult.reply,
      error: piResult.error,
      trace: {
        engine: 'pi-rpc',
        command: fullCommand,
        pid: piResult.pid,
        piPath,
        resolvedModel: piResult.resolvedModel,
        cwd: WORKSPACE_ROOT,
        rpcEvents: piResult.rpcEvents,
      },
    };
  } catch (err) {
    return {
      ok: false,
      engine,
      model,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

