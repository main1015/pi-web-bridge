import fs from 'node:fs';
import os from 'node:os';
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
  ChatImageAttachment,
  ChatMessage,
  DecomposedStep,
  DiffLine,
  EngineMode,
  EngineStatus,
  EngineTestResult,
  EngineTrace,
  ExecutionMode,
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
  resolveSafePath,
  runWorkspaceBash,
  writeWorkspaceFile,
} from './workspace.ts';
import {
  extractCompactProjectBrief,
  extractFileOutline,
  extractFileOutlineSync,
  isCodeProgramFile,
  searchWorkspaceRag,
  type FileOutline,
  type RagFileMatch,
} from './codeIndex.ts';
import {
  buildFreshWorkspaceDirectorySnapshot,
  checkPathsExistenceInWorkspace,
  getCachedFileKnowledge,
  getCachedSliceSummary,
  getRecentTurnArtifacts,
  invalidateCachedFiles,
  listValidCachedSlicesForFile,
  recordTurnArtifact,
  upsertCachedSliceSummary,
} from './knowledgeStore.ts';
import { abortPiSession, acquirePooledPiProcess, destroyPiSession } from './piPool.ts';
import { createCheckpoint, finalizeCheckpoint } from './checkpoints.ts';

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
    'Be concise. NEVER read an entire large file or call `ls` blindly on large repos: always pass `read` with explicit `offset` and `limit<=80`.',
  ];
  if (customInstruction?.trim()) {
    lines.push(`Workspace rules:\n${customInstruction.trim()}`);
  }
  return lines.join('\n');
}

function sanitizeChatImages(images?: ChatImageAttachment[]): ChatImageAttachment[] {
  if (!Array.isArray(images) || images.length === 0) return [];
  const valid: ChatImageAttachment[] = [];
  for (const img of images) {
    if (!img || typeof img.data !== 'string' || typeof img.mimeType !== 'string') continue;
    const mimeType = img.mimeType.trim().toLowerCase();
    if (!mimeType.startsWith('image/')) continue;
    const cleanBase64 = img.data.replace(/^data:[^;]+;base64,/, '').trim();
    if (!cleanBase64) continue;
    valid.push({
      id: img.id || `img_${valid.length}`,
      name: img.name || `image_${valid.length + 1}`,
      mimeType,
      data: cleanBase64,
      sizeBytes: typeof img.sizeBytes === 'number' ? img.sizeBytes : Math.floor((cleanBase64.length * 3) / 4),
      width: img.width,
      height: img.height,
    });
    if (valid.length >= 6) break;
  }
  return valid;
}

function toPiRpcImages(
  images?: ChatImageAttachment[]
): Array<{ type: 'image'; data: string; mimeType: string }> {
  return sanitizeChatImages(images).map((img) => ({
    type: 'image' as const,
    data: img.data,
    mimeType: img.mimeType,
  }));
}

function formatUserPromptWithFiles(
  msg: ChatMessage,
  options?: { hasReadTool?: boolean; maxAttachmentTokens?: number }
): string {
  const safeImages = sanitizeChatImages(msg.attachedImages);
  let text = msg.content.trim()
    ? msg.content
    : safeImages.length > 0
    ? '请查看我附带的图片并回答。'
    : msg.content;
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
          } else if (isCodeProgramFile(filePath)) {
            const outline = extractFileOutlineSync(filePath);
            const clippedOutline = truncateTextToTokens(
              outline.rendered,
              Math.min(520, perFileBudget),
              '  ... [remaining AST symbols capped]'
            );
            snippets.push(
              `<attached_file path="${filePath}" total_lines="${totalLines}" size_bytes="${size}" mode="ast_outline">\n${clippedOutline}\n</attached_file>\n[AST Auto-Outline: "${filePath}" is a ${totalLines}-line code file. Use \`read\` with explicit \`offset\` and \`limit<=80\` on the [Lstart-Lend] ranges you need rather than reading the whole file.]`
            );
          } else {
            const preview = readWorkspaceFile(filePath, 1, 20);
            const clippedPreview = truncateTextToTokens(
              preview.numbered,
              Math.min(320, perFileBudget),
              '... [preview truncated]'
            );
            snippets.push(
              `<attached_file path="${filePath}" total_lines="${totalLines}" size_bytes="${size}" preview_lines="1-20">\n${clippedPreview}\n</attached_file>\n[Context hint: Only a short preview of "${filePath}" is inline. Use \`read\` with offset/limit (e.g. limit=80) to inspect the rest as needed.]`
            );
          }
        } else if (isCodeProgramFile(filePath)) {
          const info = readWorkspaceFile(filePath, 1, 45);
          if (info.totalLines <= 45 && estimateTokens(info.numbered) <= perFileBudget) {
            snippets.push(`<attached_file path="${filePath}">\n${info.numbered}\n</attached_file>`);
          } else {
            const outline = extractFileOutlineSync(filePath);
            const clippedOutline = truncateTextToTokens(
              outline.rendered,
              perFileBudget,
              '  ... [AST outline capped]'
            );
            snippets.push(`<attached_file path="${filePath}" mode="ast_outline">\n${clippedOutline}\n</attached_file>`);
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
      const parts: Part[] = [];
      for (const img of sanitizeChatImages(msg.attachedImages)) {
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.data,
          },
        });
      }
      parts.push({
        text: formatUserPromptWithFiles(msg, { hasReadTool, maxAttachmentTokens: 4000 }),
      });
      contents.push({
        role: 'user',
        parts,
      });
    } else if (msg.role === 'assistant' && msg.content.trim()) {
      contents.push({ role: 'model', parts: [{ text: msg.content }] });
    }
  }
  return contents;
}

function stableToolSignature(name: string, args: Record<string, unknown>): string {
  const sortVal = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortVal);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = sortVal((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return `${name}\u0000${JSON.stringify(sortVal(args))}`;
}

function detectPkillSelfKillHint(
  toolName: string,
  args: Record<string, unknown>,
  output: string,
  isError: boolean
): string | null {
  if (toolName !== 'bash') return null;
  const command = String(args.command ?? '');
  if (!/\bpkill\b[^\n;|&]*-f\b/.test(command)) return null;
  const hit143 =
    isError && /(?:exited with code 143|exit code:\s*143|\b143\b)/i.test(output);
  const empty143 = isError && !output.trim();
  if (!hit143 && !empty143) return null;
  return (
    '[诊断提示：pkill -f 会匹配完整命令行，导致正在执行的 sh -c 父进程因命令行包含该模式而被自身发送 SIGTERM（退出码 143）直接杀掉。' +
    '请勿原样重试！请改用字符类技巧避开自身命令行（例如 pkill -f "[p]ython.*demo/web/app.py"），或用 lsof -ti :端口 / pgrep -f 排除 $$ 后再 kill。]'
  );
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
        const hasExplicitRange =
          typeof args.offset === 'number' || typeof args.limit === 'number';
        const offset = typeof args.offset === 'number' ? args.offset : 1;
        const limit = typeof args.limit === 'number' ? args.limit : defaultReadLimit;
        const res = readWorkspaceFile(filePath, offset, limit);

        // Automatically return AST outline + compact head slice when reading an un-ranged large code file
        if (!hasExplicitRange && isCodeProgramFile(filePath) && res.totalLines > 85) {
          try {
            const outline = await extractFileOutline(filePath);
            const head = readWorkspaceFile(filePath, 1, 30);
            const boundedOutline = truncateTextToTokens(
              outline.rendered,
              900,
              '  ... [remaining AST symbols capped]'
            );
            return {
              output: [
                `[AST Auto-Outline for "${filePath}" (${res.totalLines} lines, ${res.size} bytes)]`,
                boundedOutline,
                '',
                `Head preview (L1-30):`,
                head.numbered,
                '',
                `Note: To avoid overflowing context, call \`read\` with explicit \`offset\` and \`limit\` (<=80) on the specific [Lstart-Lend] range(s) you want to inspect.`,
              ].join('\n'),
              status: 'done',
              mutated: false,
            };
          } catch {
            // Fall back to regular read output if AST extraction fails
          }
        }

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
        invalidateCachedFiles([filePath]);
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
        invalidateCachedFiles([filePath]);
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
        const rawOut = parts.join('\n\n');
        const pkillHint = detectPkillSelfKillHint('bash', args, rawOut, res.exitCode !== 0);
        return {
          output: pkillHint ? `${rawOut}\n\n${pkillHint}` : rawOut,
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
          '--no-context-files',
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
  sessionId?: string;
  usePool?: boolean;
  engine?: EngineMode;
  executionMode?: ExecutionMode;
  bypassCache?: boolean;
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
  systemPromptOverride?: string;
  cwdOverride?: string;
  piThinkingOverride?: 'off' | 'minimal' | 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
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
  let lastFailSig = '';
  let consecutiveSameFailCount = 0;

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

      let modelOutput = toolRes.output;
      if (toolRes.status === 'error') {
        const sig = stableToolSignature(call.name, call.args);
        if (sig === lastFailSig) {
          consecutiveSameFailCount += 1;
        } else {
          lastFailSig = sig;
          consecutiveSameFailCount = 1;
        }
        if (consecutiveSameFailCount === 2) {
          modelOutput +=
            '\n\n[LOOP WARNING: You already ran this exact tool with identical arguments and it failed twice. Do NOT repeat the exact same call; change approach or explain the failure.]';
        }
      } else {
        lastFailSig = '';
        consecutiveSameFailCount = 0;
      }

      functionResponseParts.push({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: {
            output: modelOutput,
            status: toolRes.status,
          },
        },
      });
    }

    if (anyWorkspaceMutated) {
      emit('workspace_changed', {});
    }

    if (consecutiveSameFailCount >= 3) {
      const msg =
        '\n\n⚠️ 已自动熔断重复失败循环：连续 3 次调用完全相同的工具与参数均执行失败，已停止重试以避免死循环。请检查上方失败命令输出并调整策略。';
      emit('text_delta', { text: msg });
      emit('turn_done', {
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
        },
      });
      emit('done', { aborted: false });
      return;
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

type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAIContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

function estimateOpenAIMessageTokens(content: OpenAIMessage['content']): number {
  if (!content) return 0;
  if (typeof content === 'string') return estimateTokens(content);
  let sum = 0;
  for (const part of content) {
    if (part.type === 'text') {
      sum += estimateTokens(part.text);
    } else {
      sum += 256;
    }
  }
  return sum;
}

function compactOpenAIMessages(messages: OpenAIMessage[], maxInputTokens: number): void {
  if (maxInputTokens <= 0) return;
  const estimateAll = () =>
    messages.reduce((sum, m) => sum + estimateOpenAIMessageTokens(m.content) + 16, 0);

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
      if (typeof m.content === 'string' && estimateTokens(m.content) > 450) {
        m.content = truncateTextToTokens(
          m.content,
          350,
          '... [trimmed to fit context budget]'
        );
      } else if (Array.isArray(m.content)) {
        m.content = m.content.map((part) =>
          part.type === 'text' && estimateTokens(part.text) > 450
            ? {
                type: 'text',
                text: truncateTextToTokens(
                  part.text,
                  350,
                  '... [trimmed to fit context budget]'
                ),
              }
            : part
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
  const systemText = params.systemPromptOverride
    ? params.systemPromptOverride
    : contextBudget > 0 && contextBudget <= 16384
    ? buildCompactPiSystemPrompt(enabledTools, customInstruction)
    : buildSystemInstruction(enabledTools, customInstruction);
  const maxAttachmentTokens =
    contextBudget > 0
      ? Math.max(400, Math.floor(contextBudget * 0.28))
      : 3200;

  const chatMessages: OpenAIMessage[] = [{ role: 'system', content: systemText }];

  for (const m of messages) {
    if (m.role === 'user') {
      const formattedText = formatUserPromptWithFiles(m, { hasReadTool, maxAttachmentTokens });
      const imgs = sanitizeChatImages(m.attachedImages);
      if (imgs.length > 0) {
        const parts: OpenAIContentPart[] = [
          { type: 'text', text: formattedText },
          ...imgs.map((img) => ({
            type: 'image_url' as const,
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ];
        chatMessages.push({
          role: 'user',
          content: parts,
        });
      } else {
        chatMessages.push({
          role: 'user',
          content: formattedText,
        });
      }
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
  let lastFailSig = '';
  let consecutiveSameFailCount = 0;

  for (let step = 0; step < clampedSteps; step++) {
    if (signal.aborted) {
      emit('done', { aborted: true });
      return;
    }

    if (maxInputTokens > 0) {
      compactOpenAIMessages(chatMessages, maxInputTokens);
    }

    const maxOutTokens =
      params.maxOutputTokens ??
      (contextBudget > 0 ? Math.min(2400, Math.floor(contextBudget * 0.35)) : undefined);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model,
        messages: chatMessages,
        stream: true,
        ...(maxOutTokens ? { max_tokens: maxOutTokens } : {}),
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

      let modelToolOutput = truncateTextToTokens(
        toolRes.output,
        maxToolOutputTokens,
        '... [output truncated to fit context budget; request smaller offset/limit if needed]'
      );

      if (toolRes.status === 'error') {
        const sig = stableToolSignature(toolName, parsedArgs);
        if (sig === lastFailSig) {
          consecutiveSameFailCount += 1;
        } else {
          lastFailSig = sig;
          consecutiveSameFailCount = 1;
        }
        if (consecutiveSameFailCount === 2) {
          modelToolOutput +=
            '\n\n[LOOP WARNING: Identical failing tool call repeated twice. Change command/arguments or explain the failure instead of retrying identically.]';
        }
      } else {
        lastFailSig = '';
        consecutiveSameFailCount = 0;
      }

      chatMessages.push({
        role: 'tool',
        tool_call_id: c.id,
        content: modelToolOutput,
      });
    }

    if (anyMutated) {
      emit('workspace_changed', {});
    }

    if (consecutiveSameFailCount >= 3) {
      const msg =
        '\n\n⚠️ 已自动熔断重复失败循环：连续 3 次调用完全相同的工具与参数均执行失败，已停止重试以避免死循环。请检查上方失败命令输出并调整策略。';
      emit('text_delta', { text: msg });
      emit('turn_done', {
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      });
      emit('done', { aborted: false });
      return;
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
  content?: Array<{
    type?: string;
    text?: string;
    thinking?: string;
    data?: string;
    mimeType?: string;
  }>;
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
    .filter(
      (m) =>
        (m.role === 'user' || m.role === 'assistant') &&
        (m.content.trim().length > 0 || (m.attachedImages?.length ?? 0) > 0)
    );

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
    const imageNote =
      m.attachedImages && m.attachedImages.length > 0
        ? `[附带 ${m.attachedImages.length} 张图片] `
        : '';
    const body = truncateTextToTokens(
      `${imageNote}${m.content.trim()}`,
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
  piThinkingOverride?: 'off' | 'minimal' | 'low' | 'medium' | 'high';
  enabledTools: ToolName[];
  slimMode: boolean;
  customInstruction?: string;
  systemPromptOverride?: string;
}): Promise<string[]> {
  const {
    piCommand,
    model,
    piProvider,
    thinkingLevel,
    piThinkingOverride,
    enabledTools,
    slimMode,
    customInstruction,
    systemPromptOverride,
  } = options;

  const caps = await getPiCapabilities(piCommand);
  const cliArgs = ['--mode', 'rpc'];

  if (piProvider && model) {
    cliArgs.push('--model', `${piProvider}/${model}`);
  } else if (model) {
    cliArgs.push('--model', model);
  }
  cliArgs.push('--thinking', piThinkingOverride || thinkingLevel.toLowerCase());

  if (enabledTools.length > 0) {
    cliArgs.push('--tools', enabledTools.join(','));
  } else {
    cliArgs.push('--no-tools');
  }

  if (caps.has('--no-session')) {
    cliArgs.push('--no-session');
  }

  if (slimMode || systemPromptOverride) {
    if (caps.has('--no-extensions')) cliArgs.push('--no-extensions');
    if (caps.has('--no-skills')) cliArgs.push('--no-skills');
    if (caps.has('--no-prompt-templates')) cliArgs.push('--no-prompt-templates');
    if (caps.has('--no-themes')) cliArgs.push('--no-themes');
    if (caps.has('--no-context-files')) cliArgs.push('--no-context-files');
    if (caps.has('--system-prompt')) {
      cliArgs.push(
        '--system-prompt',
        systemPromptOverride || buildCompactPiSystemPrompt(enabledTools, customInstruction)
      );
    } else if (customInstruction?.trim() && caps.has('--append-system-prompt')) {
      cliArgs.push('--append-system-prompt', customInstruction.trim());
    }
  } else if (customInstruction?.trim()) {
    cliArgs.push('--append-system-prompt', customInstruction.trim());
  }

  return cliArgs;
}

function getIsolatedPiCwd(): string {
  const dir = path.join(os.tmpdir(), 'pi-web-isolated-cwd');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

async function runPiRpcStream(params: AgentRunParams): Promise<void> {
  const {
    sessionId,
    usePool = false,
    messages,
    model,
    thinkingLevel,
    piCommand = 'pi',
    piProvider,
    piSlimMode = true,
    contextBudget = 0,
    enabledTools,
    customInstruction,
    systemPromptOverride,
    cwdOverride,
    piThinkingOverride,
    signal,
    emit,
  } = params;

  const effectiveCwd = cwdOverride || WORKSPACE_ROOT;
  const latestUserMsg = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i];
    }
    return undefined;
  })();
  const latestPiImages = toPiRpcImages(latestUserMsg?.attachedImages);

  const fullPromptText = buildPiPromptText(messages, {
    enabledTools,
    contextBudget,
    slimMode: piSlimMode,
  });
  if (!fullPromptText && latestPiImages.length === 0) {
    emit('done', { aborted: false });
    return;
  }

  const cliArgs = await buildPiCliArgs({
    piCommand,
    model,
    piProvider,
    thinkingLevel,
    piThinkingOverride,
    enabledTools,
    slimMode: piSlimMode,
    customInstruction,
    systemPromptOverride,
  });

  const piPath = await resolveExecutablePath(piCommand);
  const fullCommand = formatPiCommand(piCommand, cliArgs);
  const shouldPool = Boolean(usePool && sessionId && !cwdOverride);

  let pooledEntry: ReturnType<typeof acquirePooledPiProcess>['entry'] | undefined;
  let reusedFromPool = false;

  if (shouldPool && sessionId) {
    const acquired = acquirePooledPiProcess({
      sessionId,
      piCommand,
      cliArgs,
      cwd: effectiveCwd,
      model: model || 'default',
    });
    pooledEntry = acquired.entry;
    reusedFromPool = acquired.reused;
  }

  const latestUserOnlyPrompt = (() => {
    if (!reusedFromPool || !latestUserMsg) return fullPromptText;
    return buildPiPromptText([latestUserMsg], {
      enabledTools,
      contextBudget,
      slimMode: piSlimMode,
    });
  })();
  const promptToSend = latestUserOnlyPrompt || fullPromptText || '请查看我附带的图片并回答。';

  await new Promise<void>((resolve, reject) => {
    const child = pooledEntry
      ? pooledEntry.child
      : spawn(piCommand, cliArgs, {
          cwd: effectiveCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let streamedTextForTurn = false;
    let streamedThoughtForTurn = false;
    let hasAssistantText = false;
    let hasAssistantThought = false;
    let hasToolCalls = false;
    let emittedError = false;
    let lastErrorMessage: string | undefined;
    const clampedMaxSteps = Math.min(Math.max(1, params.maxSteps ?? 12), 40);
    const maxTotalToolCalls = Math.max(clampedMaxSteps * 2, 16);
    const toolCallArgsMap = new Map<
      string,
      { name: ToolName; args: Record<string, unknown>; signature: string }
    >();
    const signatureCallCounts = new Map<string, number>();
    let lastFailSignature = '';
    let consecutiveSameFailCount = 0;
    let assistantTurnCount = 0;
    let toolExecutionCount = 0;
    let circuitBroken = false;
    let lastSteeredSignature = '';
    const toolTimers = new Map<string, number>();
    let rpcEvents: string[] = [];
    let resolvedModel: string | undefined;

    const sendPiSteer = (steerMessage: string) => {
      try {
        child.stdin.write(
          JSON.stringify({
            id: `loop_guard_${Date.now()}`,
            type: 'steer',
            message: steerMessage,
          }) + '\n'
        );
      } catch {
        // ignore
      }
    };

    const triggerLoopCircuitBreaker = (reason: string) => {
      if (circuitBroken || settled) return;
      circuitBroken = true;
      hasAssistantText = true;
      console.warn(`[pi-rpc] circuit breaker triggered pid=${child.pid}: ${reason}`);
      emit('text_delta', { text: `\n\n⚠️ ${reason}` });
      reportError(reason);

      if (pooledEntry && sessionId) {
        abortPiSession(sessionId);
      } else {
        try {
          child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n');
        } catch {
          // ignore
        }
      }

      setTimeout(() => {
        if (!settled) {
          if (pooledEntry && sessionId) {
            destroyPiSession(sessionId);
          } else {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
          emit('done', { aborted: false });
          finish();
        }
      }, 600);
    };

    const emitTrace = () => {
      emit('engine_trace', {
        engine: 'pi-rpc',
        command: fullCommand,
        pid: child.pid,
        piPath,
        resolvedModel,
        cwd: effectiveCwd,
        rpcEvents,
        pooled: Boolean(pooledEntry),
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
        `[pi-rpc] ${reusedFromPool ? 'reuse-pool' : 'spawn'} pid=${child.pid} bin=${piPath ?? piCommand} cwd=${effectiveCwd} cmd=${fullCommand}`
      );
      emitTrace();
    }

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (pooledEntry) {
        pooledEntry.activeTurn = null;
        pooledEntry.busy = false;
        pooledEntry.lastActiveAt = Date.now();
      }
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const onAbort = () => {
      if (pooledEntry && sessionId) {
        abortPiSession(sessionId);
      } else {
        try {
          child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n');
        } catch {
          // ignore
        }
      }
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          emit('done', { aborted: true });
          finish();
        }
      }, 350);
    };

    if (signal.aborted) {
      if (!pooledEntry) {
        child.kill('SIGTERM');
      }
      emit('done', { aborted: true });
      finish();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const handleJsonEvent = (evt: Record<string, unknown>) => {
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
          assistantTurnCount += 1;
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
          hasAssistantThought = true;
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
                hasAssistantThought = true;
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
            for (const c of msg.content) {
              if (
                c.type === 'image' &&
                typeof c.data === 'string' &&
                typeof c.mimeType === 'string' &&
                c.mimeType.startsWith('image/')
              ) {
                const cleanB64 = c.data.replace(/^data:[^;]+;base64,/, '');
                if (cleanB64) {
                  hasAssistantText = true;
                  emit('image_attachment', {
                    image: {
                      id: `pi_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                      name: `pi_output.${c.mimeType.split('/')[1] || 'png'}`,
                      mimeType: c.mimeType,
                      data: cleanB64,
                      sizeBytes: Math.floor((cleanB64.length * 3) / 4),
                    } satisfies ChatImageAttachment,
                  });
                }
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
        if (circuitBroken) return;
        hasToolCalls = true;
        toolExecutionCount += 1;
        const id = String(evt.toolCallId || `pi_${Date.now()}`);
        const name = String(evt.toolName || evt.tool || 'bash') as ToolName;
        const args = (evt.args as Record<string, unknown>) ?? {};
        const signature = stableToolSignature(name, args);
        const totalForSig = (signatureCallCounts.get(signature) ?? 0) + 1;
        signatureCallCounts.set(signature, totalForSig);
        toolCallArgsMap.set(id, { name, args, signature });
        toolTimers.set(id, Date.now());
        rpcEvents = appendRpcEvent(rpcEvents, `tool_start(${name})`);
        emitTrace();
        emit('tool_start', {
          id,
          name,
          args,
        });

        if (toolExecutionCount > maxTotalToolCalls || assistantTurnCount > clampedMaxSteps + 1) {
          triggerLoopCircuitBreaker(
            `已自动熔断：本轮工具调用次数超过上限（工具调用 ${toolExecutionCount} 次 / 轮次 ${assistantTurnCount}，上限 ${clampedMaxSteps} 步）。`
          );
          return;
        }
        if (totalForSig >= 4) {
          triggerLoopCircuitBreaker(
            `已自动熔断重复工具死循环：\`${name}\` 使用完全相同参数已连续/累计调用 ${totalForSig} 次。`
          );
          return;
        }
      } else if (type === 'tool_execution_end') {
        const id = String(evt.toolCallId || '');
        const name = String(evt.toolName || evt.tool || 'bash') as ToolName;
        const start = toolTimers.get(id);
        const callMeta = toolCallArgsMap.get(id);
        toolCallArgsMap.delete(id);
        const isErr = Boolean(evt.isError);
        rpcEvents = appendRpcEvent(rpcEvents, `tool_end(${name})`);
        emitTrace();
        let resultText = '';
        const resObj = evt.result as
          | {
              content?: Array<{
                type?: string;
                text?: string;
                data?: string;
                mimeType?: string;
              }>;
            }
          | string
          | undefined;
        if (typeof resObj === 'string') {
          resultText = resObj;
        } else if (resObj && Array.isArray(resObj.content)) {
          resultText = resObj.content.map((c) => c.text ?? '').join('\n');
          for (const c of resObj.content) {
            if (
              c.type === 'image' &&
              typeof c.data === 'string' &&
              typeof c.mimeType === 'string' &&
              c.mimeType.startsWith('image/')
            ) {
              const cleanB64 = c.data.replace(/^data:[^;]+;base64,/, '');
              if (cleanB64) {
                emit('image_attachment', {
                  image: {
                    id: `pi_tool_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    name: `${name}_image.${c.mimeType.split('/')[1] || 'png'}`,
                    mimeType: c.mimeType,
                    data: cleanB64,
                    sizeBytes: Math.floor((cleanB64.length * 3) / 4),
                  } satisfies ChatImageAttachment,
                });
              }
            }
          }
        } else if (evt.result !== undefined) {
          resultText = JSON.stringify(evt.result, null, 2);
        }

        const pkillHint = callMeta
          ? detectPkillSelfKillHint(name, callMeta.args, resultText, isErr)
          : null;
        const displayResult = pkillHint
          ? `${resultText ? resultText + '\n\n' : ''}${pkillHint}`
          : resultText;

        emit('tool_end', {
          id,
          name,
          status: isErr ? 'error' : 'done',
          result: displayResult,
          durationMs: start ? Date.now() - start : undefined,
        });
        if (name === 'write' || name === 'edit' || name === 'bash') {
          emit('workspace_changed', {});
        }

        if (!circuitBroken && isErr && callMeta) {
          if (callMeta.signature === lastFailSignature) {
            consecutiveSameFailCount += 1;
          } else {
            lastFailSignature = callMeta.signature;
            consecutiveSameFailCount = 1;
          }

          if (consecutiveSameFailCount >= 3) {
            triggerLoopCircuitBreaker(
              pkillHint
                ? `已自动熔断重复失败循环：\`bash\` 连续 ${consecutiveSameFailCount} 次因 pkill -f 匹配到自身命令行返回 143（SIGTERM）而失败。请改用 pkill -f "[p]ython..." 或 lsof/pgrep 精准杀进程。`
                : `已自动熔断重复失败循环：工具 \`${name}\` 使用完全相同参数连续失败 ${consecutiveSameFailCount} 次，已停止重试。`
            );
          } else if (
            (pkillHint || consecutiveSameFailCount === 2) &&
            lastSteeredSignature !== callMeta.signature
          ) {
            lastSteeredSignature = callMeta.signature;
            sendPiSteer(
              pkillHint
                ? '警告：刚才的 bash 命令返回了退出码 143（SIGTERM），因为 `pkill -f` 匹配到了当前 bash 自身的命令行导致自杀！严禁再执行相同的 pkill -f 命令！请改用字符类写法如 `pkill -f "[p]ython.*demo/web/app.py"` 或先用 `lsof -ti :端口` / `pgrep -f` 查 PID 再 kill。'
                : `警告：你已经连续 2 次以完全相同的参数调用 \`${name}\` 且均失败。严禁原样重试！请先排查失败原因、更换命令或参数，或直接向用户说明阻塞原因。`
            );
          }
        } else if (!isErr) {
          lastFailSignature = '';
          consecutiveSameFailCount = 0;
        }
      } else if (type === 'agent_end' || type === 'agent_settled') {
        rpcEvents = appendRpcEvent(rpcEvents, type);
        emitTrace();
        if (type === 'agent_settled' || evt.willRetry !== true || circuitBroken) {
          if (!emittedError && !hasAssistantText && !hasToolCalls && !signal.aborted) {
            const fallbackErr =
              lastErrorMessage ||
              stderrBuf.trim() ||
              (hasAssistantThought
                ? 'Pi CLI 仅返回了推理思考过程（未输出正文，可能被上下文长度或推理预算截断）。'
                : enabledTools.length > 0
                ? 'Pi CLI 已结束但模型未返回任何内容（也未产生流式 token）。很可能是当前本地模型或 Provider 网关不支持 Function Calling（--tools）参数导致请求被直接拒绝。请尝试在右侧「工具权限」切换为「纯对话」再试，或检查服务端与模型网关日志。'
                : 'Pi CLI 已结束但未返回任何文本输出，请检查服务端终端或本地模型日志。');
            reportError(fallbackErr);
          }
          console.log(
            `[pi-rpc] done pid=${child.pid} pooled=${Boolean(pooledEntry)} model=${resolvedModel ?? (model || 'default')} images=${latestPiImages.length} text=${hasAssistantText} tools=${hasToolCalls} circuitBroken=${circuitBroken} events=${rpcEvents.join(' -> ')}`
          );
          if (pooledEntry) {
            pooledEntry.turnsServed += 1;
            if (circuitBroken && sessionId) {
              // Evict poisoned/interrupted process so next turn starts cleanly
              destroyPiSession(sessionId);
            }
          } else {
            try {
              child.stdin.end();
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
          emit('done', { aborted: signal.aborted && !circuitBroken });
          finish();
        }
      }
    };

    if (pooledEntry) {
      pooledEntry.busy = true;
      pooledEntry.lastActiveAt = Date.now();
      pooledEntry.activeTurn = {
        onJsonEvent: handleJsonEvent,
        onStderr: (text) => {
          stderrBuf += text;
        },
        onExit: (code, err) => {
          if (settled) return;
          if (err) {
            finish(
              new Error(
                `无法启动本地 pi CLI (${piCommand})：${err.message}。请确认已安装 @mariozechner/pi-coding-agent（npm i -g @mariozechner/pi-coding-agent）或切换回内置引擎。`
              )
            );
            return;
          }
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
        },
      };
    } else {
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
          handleJsonEvent(evt);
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
    }

    // Send prompt command over stdin JSONL (with optional Pi RPC image blocks)
    child.stdin.write(
      JSON.stringify({
        id: `prompt_${Date.now()}`,
        type: 'prompt',
        message: promptToSend,
        ...(latestPiImages.length > 0 ? { images: latestPiImages } : {}),
      }) + '\n'
    );
  });
}

async function runSingleEngineStream(params: AgentRunParams): Promise<void> {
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

interface SubTurnResult {
  text: string;
  thinking: string;
  error?: string;
  trace?: EngineTrace;
  inputTokens: number;
  outputTokens: number;
  aborted: boolean;
  mutatedTools: Array<{ name: ToolName; summary: string }>;
}

async function runIsolatedSubTurn(
  baseParams: AgentRunParams,
  opts: {
    prompt: string;
    attachedImages?: ChatImageAttachment[];
    systemPrompt: string;
    tools: ToolName[];
    thinkingLevel: ThinkingOption;
    piThinkingOverride?: 'off' | 'minimal' | 'low' | 'medium' | 'high';
    maxOutputTokens?: number;
    streamTextToClient?: boolean;
    streamThinkingToClient?: boolean;
    forwardToolsToClient?: boolean;
  }
): Promise<SubTurnResult> {
  let text = '';
  let thinking = '';
  let error: string | undefined;
  let trace: EngineTrace | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let aborted = false;
  const mutatedTools: Array<{ name: ToolName; summary: string }> = [];

  const subEmit = (event: string, data: unknown) => {
    const payload = (data ?? {}) as Record<string, unknown>;
    if (event === 'text_delta') {
      const delta = String(payload.text ?? '');
      text += delta;
      if (opts.streamTextToClient) {
        baseParams.emit('text_delta', { text: delta });
      }
    } else if (event === 'thought_delta') {
      const delta = String(payload.text ?? '');
      thinking += delta;
      if (opts.streamThinkingToClient) {
        baseParams.emit('thought_delta', { text: delta });
      }
    } else if (event === 'engine_trace') {
      trace = payload as unknown as EngineTrace;
    } else if (event === 'error') {
      error = String(payload.message ?? 'Sub-step failed');
    } else if (event === 'turn_done') {
      const usage = payload.usage as { inputTokens?: number; outputTokens?: number } | undefined;
      if (usage) {
        inputTokens = usage.inputTokens ?? inputTokens;
        outputTokens = usage.outputTokens ?? outputTokens;
      }
    } else if (event === 'done') {
      if (payload.aborted) aborted = true;
    } else {
      if (event === 'tool_end') {
        const toolName = String(payload.name ?? '') as ToolName;
        const status = String(payload.status ?? '');
        if (status === 'done' && (toolName === 'write' || toolName === 'edit' || toolName === 'bash')) {
          const resultText = String(payload.result ?? '').split('\n')[0]?.trim() || `${toolName} done`;
          mutatedTools.push({ name: toolName, summary: resultText });
        }
      }
      if (
        opts.forwardToolsToClient &&
        (event === 'tool_start' || event === 'tool_end' || event === 'workspace_changed')
      ) {
        baseParams.emit(event, data);
      }
    }
  };

  const subMessage: ChatMessage = {
    id: `sub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    role: 'user',
    content: opts.prompt,
    attachedImages: opts.attachedImages?.length ? opts.attachedImages : undefined,
    timestamp: Date.now(),
  };

  try {
    await runSingleEngineStream({
      ...baseParams,
      usePool: false,
      executionMode: 'single',
      messages: [subMessage],
      thinkingLevel: opts.thinkingLevel,
      piThinkingOverride: opts.piThinkingOverride,
      maxOutputTokens: opts.maxOutputTokens,
      piSlimMode: true,
      enabledTools: opts.tools,
      systemPromptOverride: opts.systemPrompt,
      cwdOverride: opts.tools.length === 0 ? getIsolatedPiCwd() : undefined,
      emit: subEmit,
    });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return {
    text: text.trim(),
    thinking: thinking.trim(),
    error,
    trace,
    inputTokens,
    outputTokens,
    aborted,
    mutatedTools,
  };
}

interface PlannedSubTask {
  id: string;
  title: string;
  kind: 'inspect' | 'execute';
  action: 'slice' | 'grep' | 'list_dir' | 'execute';
  path?: string;
  startLine?: number;
  endLine?: number;
  reason?: string;
  pattern?: string;
  instruction: string;
  tools?: ToolName[];
}

function extractMentionedWorkspaceFiles(text: string): string[] {
  const candidates = text.match(/[\w./-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|sh|go|rs|java|cpp|c|h|css|html|sql)\b/g);
  if (!candidates) return [];
  const valid: string[] = [];
  for (const raw of candidates) {
    if (valid.includes(raw)) continue;
    try {
      const abs = resolveSafePath(raw);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        valid.push(raw);
      }
    } catch {
      // ignore invalid path
    }
    if (valid.length >= 3) break;
  }
  return valid;
}

function parseJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeRequestedSlice(
  relPath: string,
  rawStart: number,
  rawEnd: number,
  totalLines: number,
  maxChunkLines: number
): Array<{ startLine: number; endLine: number }> {
  const safeTotal = Math.max(1, totalLines);
  const start = Math.max(1, Math.min(safeTotal, Math.floor(rawStart || 1)));
  const end = Math.max(start, Math.min(safeTotal, Math.floor(rawEnd || start + maxChunkLines - 1)));
  const out: Array<{ startLine: number; endLine: number }> = [];
  let cursor = start;
  while (cursor <= end && out.length < 2) {
    const winEnd = Math.min(end, cursor + maxChunkLines - 1);
    out.push({ startLine: cursor, endLine: winEnd });
    cursor = winEnd + 1;
  }
  return out;
}

function buildFallbackSlicesFromOutline(
  outline: FileOutline,
  maxChunkLines: number
): Array<{ startLine: number; endLine: number; reason: string }> {
  const picked: Array<{ startLine: number; endLine: number; reason: string }> = [];
  const total = Math.max(1, outline.totalLines);

  if (outline.symbols.length === 0) {
    picked.push({
      startLine: 1,
      endLine: Math.min(total, maxChunkLines),
      reason: '文件首段概览（未检测到顶层 AST 符号）',
    });
    return picked;
  }

  // Prioritize routes, top-level functions, classes, and __main__
  const priorityScore = (kind: string, name: string) => {
    if (kind === 'route') return 100;
    if (name === '__main__' || name === 'main') return 90;
    if (kind === 'function') return 70;
    if (kind === 'class') return 60;
    if (kind === 'method') return 40;
    return 20;
  };

  const ranked = [...outline.symbols].sort(
    (a, b) => priorityScore(b.kind, b.name) - priorityScore(a.kind, a.name) || a.startLine - b.startLine
  );

  for (const sym of ranked) {
    if (picked.length >= 3) break;
    const s = Math.max(1, sym.startLine);
    const e = Math.min(total, Math.min(sym.endLine, s + maxChunkLines - 1));
    const overlaps = picked.some((p) => !(e < p.startLine || s > p.endLine));
    if (overlaps) continue;
    picked.push({
      startLine: s,
      endLine: e,
      reason: `AST 关键符号 ${sym.name}`,
    });
  }

  return picked;
}

function extractFollowUpSlice(
  text: string,
  maxChunkLines: number
): { cleanedText: string; followUp?: { path: string; startLine: number; endLine: number; reason: string } } {
  const match = /(?:^|\n)FOLLOW_UP:\s*(\{[^\n]*\})\s*$/i.exec(text.trim());
  if (!match) {
    return { cleanedText: text.trim() };
  }
  const cleanedText = text.trim().slice(0, match.index).trim();
  try {
    const parsed = JSON.parse(match[1]) as {
      path?: unknown;
      startLine?: unknown;
      endLine?: unknown;
      reason?: unknown;
    };
    const rel = typeof parsed.path === 'string' ? parsed.path.trim() : '';
    if (!rel) return { cleanedText };
    const abs = resolveSafePath(rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { cleanedText };
    const info = readWorkspaceFile(rel, 1, 1);
    const s = Math.max(1, Math.min(info.totalLines, Number(parsed.startLine) || 1));
    const rawE = Number(parsed.endLine) || s + maxChunkLines - 1;
    const e = Math.max(s, Math.min(info.totalLines, s + maxChunkLines - 1, rawE));
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim()
        : '按符号调用链补充精读';
    return {
      cleanedText,
      followUp: { path: rel, startLine: s, endLine: e, reason },
    };
  } catch {
    return { cleanedText };
  }
}

interface ExtractedFileOp {
  action: 'write' | 'edit' | 'bash';
  path?: string;
  content?: string;
  oldText?: string;
  newText?: string;
  command?: string;
}

function extractPlannedFileTarget(text: string): string | undefined {
  const matches = text.match(
    /[\w./-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|sh|go|rs|java|cpp|c|h|css|html|sql)\b/g
  );
  if (!matches || matches.length === 0) return undefined;
  for (const m of matches) {
    try {
      const abs = resolveSafePath(m);
      if (!fs.existsSync(abs)) return m;
    } catch {
      // ignore invalid path
    }
  }
  return matches[matches.length - 1];
}

function detectExecutionIntent(latestUserText: string): {
  wantsExecution: boolean;
  wantsFileCreation: boolean;
} {
  const trimmed = latestUserText.trim();
  const wantsFileCreation =
    /(?:生成(?:代码|文件|脚本|服务|项目|新文件)?|新建|创建|写入|写一个|写个|保存|落地|输出文件|generate|create\s+file|write\s+file|new\s+file)/i.test(
      trimmed
    );
  const asksForAction =
    wantsFileCreation ||
    /(?:修改(?:一下|代码|文件)?|改写|重构代码|改造为|修复|实现|运行|执行|测试|edit|write|create|implement|fix|run|test)/i.test(
      trimmed
    );
  const asksForPlanOnly =
    /(?:出个?方案|给个?方案|设计方案|怎么改|怎么修改|如何改|如何修改|什么方案|建议|思路|分析一下|看看.*怎么|how\s+to|what\s+plan|propose)/i.test(
      trimmed
    ) && !wantsFileCreation && !/(?:直接改|动手改|帮我改|立刻改|apply|implement\s+now)/i.test(trimmed);

  return {
    wantsExecution: asksForAction && !asksForPlanOnly,
    wantsFileCreation,
  };
}

function extractFallbackFileOperations(
  rawText: string,
  fallbackTargetPath?: string
): ExtractedFileOp[] {
  const ops: ExtractedFileOp[] = [];
  const parsedJson = parseJsonObjectFromText(rawText);
  if (parsedJson && Array.isArray(parsedJson.operations)) {
    for (const item of parsedJson.operations) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const action = String(rec.action ?? '').toLowerCase();
      if (
        action === 'write' &&
        typeof rec.path === 'string' &&
        rec.path.trim() &&
        typeof rec.content === 'string'
      ) {
        ops.push({ action: 'write', path: rec.path.trim(), content: rec.content });
      } else if (
        action === 'edit' &&
        typeof rec.path === 'string' &&
        rec.path.trim() &&
        typeof rec.oldText === 'string' &&
        typeof rec.newText === 'string'
      ) {
        ops.push({
          action: 'edit',
          path: rec.path.trim(),
          oldText: rec.oldText,
          newText: rec.newText,
        });
      } else if (action === 'bash' && typeof rec.command === 'string' && rec.command.trim()) {
        ops.push({ action: 'bash', command: rec.command.trim() });
      }
    }
    if (ops.length > 0) return ops;
  }

  // Fallback: extract complete fenced code block(s) with an unambiguous file path comment or heading
  const fenceRe = /```[a-zA-Z0-9_+-]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(rawText)) !== null) {
    const code = match[1];
    const lines = code.split('\n');
    if (lines.length < 5) continue;
    if (/(?:\.\.\.\s*existing\s+code\s*\.\.\.|#\s*\.\.\.\s*rest\s+of)/i.test(code)) continue;

    let detectedPath: string | undefined;
    const firstLine = lines[0].trim();
    const headerPathMatch =
      /^(?:#|\/\/|\/\*|--)\s*(?:file:\s*)?([\w./-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|sh|go|rs|java|cpp|c|h|css|html|sql))\b/i.exec(
        firstLine
      );
    if (headerPathMatch) {
      detectedPath = headerPathMatch[1].trim();
    } else {
      const beforeBlock = rawText.slice(Math.max(0, match.index - 180), match.index);
      const headingMatch =
        /([\w./-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|sh|go|rs|java|cpp|c|h|css|html|sql))/gi;
      let lastPath: string | undefined;
      let hm: RegExpExecArray | null;
      while ((hm = headingMatch.exec(beforeBlock)) !== null) {
        lastPath = hm[1].trim();
      }
      if (lastPath) {
        detectedPath = lastPath;
      } else if (fallbackTargetPath) {
        try {
          if (!fs.existsSync(resolveSafePath(fallbackTargetPath))) {
            detectedPath = fallbackTargetPath;
          }
        } catch {
          // ignore
        }
      }
    }

    if (detectedPath) {
      ops.push({ action: 'write', path: detectedPath, content: code });
    }
    if (ops.length >= 3) break;
  }

  return ops;
}

async function runServerExecutedOperations(
  ops: ExtractedFileOp[],
  enabledTools: ToolName[],
  signal: AbortSignal,
  emit: (event: string, data: unknown) => void
): Promise<Array<{ name: ToolName; summary: string }>> {
  const executed: Array<{ name: ToolName; summary: string }> = [];
  let anyMutated = false;

  for (const op of ops) {
    if (signal.aborted) break;

    let toolName: ToolName = op.action;
    let args: Record<string, unknown> = {};

    if (op.action === 'write' && op.path && typeof op.content === 'string') {
      if (enabledTools.includes('write')) {
        toolName = 'write';
        args = { path: op.path, content: op.content };
      } else if (enabledTools.includes('bash')) {
        // Respect tool allowlist: create/write file via bash python script if write tool is unchecked
        toolName = 'bash';
        const b64 = Buffer.from(op.content, 'utf8').toString('base64');
        const safePathJson = JSON.stringify(op.path);
        args = {
          command: `python3 -c "import os,base64; p=${safePathJson}; os.makedirs(os.path.dirname(p) or '.', exist_ok=True); open(p,'wb').write(base64.b64decode('${b64}')); print('Wrote', p)"`,
        };
      } else {
        continue;
      }
    } else if (op.action === 'edit' && op.path && typeof op.oldText === 'string' && typeof op.newText === 'string') {
      if (!enabledTools.includes('edit')) continue;
      toolName = 'edit';
      args = { path: op.path, oldText: op.oldText, newText: op.newText };
    } else if (op.action === 'bash' && op.command) {
      if (!enabledTools.includes('bash')) continue;
      toolName = 'bash';
      args = { command: op.command };
    } else {
      continue;
    }

    const callId = `exec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const startTime = Date.now();
    emit('tool_start', { id: callId, name: toolName, args });

    const res = await executeTool(toolName, args, signal, 120);
    if (res.mutated && res.status === 'done') {
      anyMutated = true;
      executed.push({
        name: toolName,
        summary: op.path ? `${toolName} ${op.path}` : res.output.split('\n')[0] || `${toolName} done`,
      });
    }

    emit('tool_end', {
      id: callId,
      name: toolName,
      status: res.status,
      result: res.output,
      diff: res.diff,
      durationMs: Date.now() - startTime,
    });
  }

  if (anyMutated) {
    emit('workspace_changed', {});
  }

  return executed;
}

function extractQueryPathCandidates(text: string): string[] {
  const found = new Set<string>();
  const pathRegex =
    /(?:`([^`\n]+)`|((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]*\/?))/g;
  let m: RegExpExecArray | null;
  while ((m = pathRegex.exec(text)) !== null) {
    const raw = (m[1] || m[2] || '').trim();
    if (!raw || raw.startsWith('http://') || raw.startsWith('https://')) continue;
    if (raw.includes(' ') && !raw.includes('/')) continue;
    if (raw.length > 1 && raw.length < 140) {
      found.add(raw);
    }
    if (found.size >= 6) break;
  }
  return Array.from(found);
}

function extractSuggestedPathsFromText(text: string): string[] {
  const found = new Set<string>();
  const re =
    /(?:`([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?)`|\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const candidate = (m[1] || m[2] || '').trim();
    if (!candidate || candidate.startsWith('http') || candidate.startsWith('api/')) continue;
    if (candidate.length >= 4 && candidate.length <= 120) {
      found.add(candidate);
    }
    if (found.size >= 12) break;
  }
  return Array.from(found);
}

function isDirectoryOrArtifactLookupQuery(text: string, wantsExecution: boolean): boolean {
  const hasExplicitImperativeMutation =
    /(?:帮我|请|立刻|现在|直接)(?:创建|生成|写入|新建|建立|修改|补全|实现)/i.test(text);
  if (wantsExecution && hasExplicitImperativeMutation) return false;

  return /(?:目录在哪里|目录在哪|路径在哪|在哪里|在哪儿|没看见|没有看见|没看到|没有看到|找不到|不存在|为什么没有|没生成|没有生成|没有创建|有哪些文件|哪些目录|工作区里有什么|where\s+is|don'?t\s+see|not\s+found)/i.test(
    text
  );
}

async function runDecomposedAgentStream(params: AgentRunParams): Promise<void> {
  const {
    messages,
    enabledTools,
    contextBudget = 0,
    customInstruction,
    bypassCache = false,
    signal,
    emit,
  } = params;

  let latestUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      latestUserIdx = i;
      break;
    }
  }
  if (latestUserIdx === -1) {
    emit('done', { aborted: false });
    return;
  }

  const latestUserMsg = messages[latestUserIdx];
  const latestImages = sanitizeChatImages(latestUserMsg.attachedImages);
  const rawLatestText = latestUserMsg.content.trim();
  let userGoal = rawLatestText || (latestImages.length > 0 ? '请分析我附带的截图/图片。' : '');
  const explicitAttachedFiles = [...(latestUserMsg.attachedFiles ?? [])];
  const latestMentionedFiles = extractMentionedWorkspaceFiles(rawLatestText);
  const targetFiles = [...explicitAttachedFiles];
  for (const mf of latestMentionedFiles) {
    if (!targetFiles.includes(mf)) targetFiles.push(mf);
  }

  const { wantsExecution, wantsFileCreation } = detectExecutionIntent(rawLatestText);
  const dirCheckIntent = isDirectoryOrArtifactLookupQuery(rawLatestText, wantsExecution);
  const referencesPriorCode =
    wantsExecution ||
    /(?:这个文件|那个文件|上述代码|该脚本|继续改|照此|按方案|根据方案|基于刚才)/i.test(
      rawLatestText
    );

  // Inherit prior turn's attached files ONLY when the latest prompt actually refers to prior code or asks for execution,
  // avoiding blind full-code re-reading on unrelated questions like directory checks.
  if (targetFiles.length === 0 && !dirCheckIntent && referencesPriorCode) {
    for (let i = latestUserIdx - 1; i >= 0; i--) {
      if (messages[i].role !== 'user') continue;
      const prevAttached = messages[i].attachedFiles;
      if (prevAttached && prevAttached.length > 0) {
        for (const f of prevAttached) {
          if (!targetFiles.includes(f)) targetFiles.push(f);
        }
        break;
      }
    }
  }

  const isFollowUpTurn =
    rawLatestText.length <= 72 ||
    /(?:上面|刚才|按方案|按此|照此|根据方案|这个文件|它|继续|下一步|落实|落地|生成代码|为什么|怎么|解释)/i.test(
      rawLatestText
    );

  let priorPlanDigest = '';
  if (isFollowUpTurn) {
    let substantiveGoal = '';
    for (let i = latestUserIdx - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant' && !priorPlanDigest && messages[i].content.trim()) {
        const cleanedAssistant = messages[i].content
          .replace(/```[\s\S]*?```/g, '[code block omitted]')
          .trim();
        priorPlanDigest = truncateTextToTokens(cleanedAssistant, 210, '...');
      }
      if (messages[i].role !== 'user') continue;
      const prevContent = messages[i].content.trim();
      if (!substantiveGoal && prevContent.length > 18) {
        substantiveGoal = prevContent;
      }
      if (substantiveGoal && priorPlanDigest) break;
    }
    if (substantiveGoal && !dirCheckIntent) {
      userGoal = `${substantiveGoal}\n（当前最新指令：${rawLatestText}）`;
    }
  }

  if (!dirCheckIntent && targetFiles.length === 0) {
    for (const mentioned of extractMentionedWorkspaceFiles(userGoal)) {
      if (!targetFiles.includes(mentioned)) {
        targetFiles.push(mentioned);
      }
    }
  }

  // Fast-path trivial non-workspace chat or pure image Q&A directly
  const isWorkspaceTask =
    dirCheckIntent ||
    targetFiles.length > 0 ||
    (latestImages.length === 0 && userGoal.length > 48) ||
    /(?:代码|文件|目录|项目|仓库|修改|重构|分析|审查|测试|报错|接口|服务|脚本|生成|创建|写入|怎么改|方案|bug|fix|test|web|api|refactor|review|generate|create|write)/i.test(
      userGoal
    );

  if (!isWorkspaceTask) {
    await runSingleEngineStream(params);
    return;
  }

  const effectiveBudget = contextBudget > 0 ? contextBudget : 8192;
  const maxChunkLines = effectiveBudget <= 8192 ? 80 : effectiveBudget <= 16384 ? 120 : 170;
  const maxChunkTokens = effectiveBudget <= 8192 ? 1050 : effectiveBudget <= 16384 ? 1700 : 2500;
  const intermediateThinking: ThinkingOption = effectiveBudget <= 16384 ? 'LOW' : params.thinkingLevel;
  const synthThinking: ThinkingOption =
    effectiveBudget <= 8192 && params.thinkingLevel === 'HIGH' ? 'MEDIUM' : params.thinkingLevel;

  let subRunsCount = 0;
  let totalInTok = 0;
  let totalOutTok = 0;
  const collectedPids: number[] = [];
  let lastTrace: EngineTrace | undefined;
  let cacheHitFilesCount = 0;
  let cacheHitSlicesCount = 0;
  let freshlyReadSlicesCount = 0;
  let skippedSubCallsCount = 0;
  let routeKind: EngineTrace['routeKind'] = 'full';

  const trackSubResult = (res: SubTurnResult) => {
    subRunsCount++;
    totalInTok += res.inputTokens;
    totalOutTok += res.outputTokens;
    if (res.trace) {
      lastTrace = res.trace;
      if (res.trace.pid && !collectedPids.includes(res.trace.pid)) {
        collectedPids.push(res.trace.pid);
      }
    }
    emit('engine_trace', {
      engine: params.engine || 'gemini',
      command: lastTrace?.command,
      pid: collectedPids[collectedPids.length - 1],
      piPath: lastTrace?.piPath,
      resolvedModel: lastTrace?.resolvedModel || params.model,
      cwd: WORKSPACE_ROOT,
      rpcEvents: lastTrace?.rpcEvents,
      subRunsCount,
      cacheHitFiles: cacheHitFilesCount,
      cacheHitSlices: cacheHitSlicesCount,
      freshlyReadSlices: freshlyReadSlicesCount,
      skippedSubCalls: skippedSubCallsCount,
      routeKind,
      bypassedCache: bypassCache,
    } satisfies EngineTrace);
  };

  // --- Tier 1 Fast-Path: Directory / Workspace Existence & Artifact Ledger Lookup (0 code slice LLM calls) ---
  if (dirCheckIntent) {
    routeKind = 'dir-check';
    skippedSubCallsCount = 4;
    const dirSteps: DecomposedStep[] = [
      {
        id: 'dir_check_snapshot',
        index: 1,
        total: 2,
        title: '核验工作区实时目录与会话产物账本',
        kind: 'plan',
        status: 'running',
      },
      {
        id: 'dir_check_answer',
        index: 2,
        total: 2,
        title: '直出目录定位与原因说明',
        kind: 'synthesize',
        status: 'pending',
      },
    ];
    emit('plan_update', { steps: dirSteps.map((s) => ({ ...s })) });

    const snapStart = Date.now();
    const snapshot = buildFreshWorkspaceDirectorySnapshot(160);
    const candidatePaths = extractQueryPathCandidates(rawLatestText);
    const existenceChecks = checkPathsExistenceInWorkspace(candidatePaths, snapshot);
    const ledgerRecords = getRecentTurnArtifacts(params.sessionId, 5);

    const dirsOnly = snapshot.filter((e) => e.type === 'dir').slice(0, 45).map((e) => e.path);
    const filesSample = snapshot.filter((e) => e.type === 'file').slice(0, 50).map((e) => e.path);

    const checkSummary =
      existenceChecks.length > 0
        ? existenceChecks
            .map((c) =>
              c.exists
                ? `${c.queryPath} 存在于磁盘 (${c.type})`
                : `${c.queryPath} 在磁盘上不存在${c.nearestExistingParent ? `（最近父目录：${c.nearestExistingParent}）` : ''}`
            )
            .join('；')
        : `已扫描 ${dirsOnly.length} 个目录与 ${filesSample.length} 个文件`;

    dirSteps[0].status = 'done';
    dirSteps[0].durationMs = Date.now() - snapStart;
    dirSteps[0].estimatedTokens = 0;
    dirSteps[0].summary = `${checkSummary}（跳过源码精读 · 0 LLM Token）`;
    dirSteps[1].status = 'running';
    emit('plan_update', { steps: dirSteps.map((s) => ({ ...s })) });

    const ledgerText =
      ledgerRecords.length > 0
        ? ledgerRecords
            .map((r, idx) => {
              const written = r.writtenPaths.length > 0 ? r.writtenPaths.join(', ') : '无文件写入磁盘';
              const suggested = r.suggestedPaths.length > 0 ? r.suggestedPaths.join(', ') : '无';
              return `Turn ${idx + 1}: "${truncateTextToTokens(r.userPrompt, 50, '...')}" | 实际写盘: [${written}] | 仅文本提及/建议路径: [${suggested}]`;
            })
            .join('\n')
        : '(尚无本工作区历史产物账本记录)';

    const existenceText =
      existenceChecks.length > 0
        ? existenceChecks
            .map((c) => {
              const sim = c.similarEntries.length > 0 ? `相近真实条目: ${c.similarEntries.join(', ')}` : '无相近条目';
              return `- 查询 "${c.queryPath}": ${c.exists ? `EXISTS (${c.type})` : 'NOT FOUND ON DISK'}${c.nearestExistingParent ? ` | 最近存在的父目录: ${c.nearestExistingParent}` : ''} | ${sim}`;
            })
            .join('\n')
        : '(用户未指定具体路径)';

    const dirPrompt = [
      `User Question: ${rawLatestText}`,
      `Workspace Root: ${WORKSPACE_ROOT}`,
      `<filesystem_verification>\n${existenceText}\n</filesystem_verification>`,
      `<workspace_directories>\n${dirsOnly.join(', ') || '(无子目录)'}\n</workspace_directories>`,
      `<workspace_files_sample>\n${filesSample.join(', ') || '(工作区为空)'}\n</workspace_files_sample>`,
      `<turn_artifact_ledger>\n${ledgerText}\n</turn_artifact_ledger>`,
      priorPlanDigest ? `<previous_assistant_reply_digest>\n${priorPlanDigest}\n</previous_assistant_reply_digest>` : '',
      'Answer directly and accurately in the user language based STRICTLY on <filesystem_verification>, <workspace_directories>, and <turn_artifact_ledger>. If the requested path does not exist on disk and was only proposed in an earlier text/plan or failed to write, state that clearly and list what actually exists on disk, plus offer to create it if asked.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const ansStart = Date.now();
    dirSteps[1].estimatedTokens = estimateTokens(dirPrompt) + 80;
    emit('plan_update', { steps: dirSteps.map((s) => ({ ...s })) });

    const dirRes = await runIsolatedSubTurn(params, {
      prompt: dirPrompt,
      attachedImages: latestImages,
      systemPrompt:
        'You are Pi IDE assistant. Answer directory/file location questions directly from verified filesystem checks and artifact ledger without hallucinating missing paths. Keep thinking ultra-brief (<=80 words).',
      tools: [],
      thinkingLevel: 'LOW',
      piThinkingOverride: effectiveBudget <= 16384 ? 'low' : undefined,
      maxOutputTokens: 1200,
      streamTextToClient: true,
      streamThinkingToClient: true,
    });
    trackSubResult(dirRes);

    dirSteps[1].durationMs = Date.now() - ansStart;
    if (dirRes.error && !dirRes.text) {
      dirSteps[1].status = 'error';
      dirSteps[1].summary = dirRes.error;
      emit('plan_update', { steps: dirSteps.map((s) => ({ ...s })) });
      emit('error', { message: dirRes.error });
    } else {
      dirSteps[1].status = 'done';
      dirSteps[1].summary = '已基于目录快照与历史账本直接回复（节省 4+ 次代码精读）';
      emit('plan_update', { steps: dirSteps.map((s) => ({ ...s })) });
    }

    if (params.sessionId) {
      recordTurnArtifact({
        turnId: `turn_${Date.now()}`,
        sessionId: params.sessionId,
        userPrompt: rawLatestText.slice(0, 160),
        writtenPaths: [],
        suggestedPaths: extractSuggestedPathsFromText(dirRes.text),
        summary: checkSummary,
        timestamp: Date.now(),
      });
    }

    emit('turn_done', { usage: { inputTokens: totalInTok, outputTokens: totalOutTok } });
    emit('done', { aborted: signal.aborted || dirRes.aborted });
    return;
  }

  // --- Tier 2 Fast-Path: Conversational Follow-Up Without New Code Files ---
  const followUpIntent =
    targetFiles.length === 0 &&
    !wantsExecution &&
    Boolean(priorPlanDigest) &&
    rawLatestText.length <= 90 &&
    /(?:为什么|刚才|上面|那段|那个方案|怎么理解|解释|第[一二三四五六1-6]步|详细说说|什么意思)/i.test(
      rawLatestText
    );

  if (followUpIntent) {
    routeKind = 'follow-up';
    skippedSubCallsCount = 3;
    const fuSteps: DecomposedStep[] = [
      {
        id: 'followup_context',
        index: 1,
        total: 2,
        title: '读取上文方案摘要与会话产物账本',
        kind: 'plan',
        status: 'done',
        durationMs: 5,
        estimatedTokens: 0,
        summary: '已命中本会话上文记忆（跳过源码重读）',
      },
      {
        id: 'followup_reply',
        index: 2,
        total: 2,
        title: '结合上下文直接生成回复',
        kind: 'synthesize',
        status: 'running',
      },
    ];
    emit('plan_update', { steps: fuSteps.map((s) => ({ ...s })) });

    const ledgerRecords = getRecentTurnArtifacts(params.sessionId, 3);
    const ledgerSummary = ledgerRecords
      .map((r, idx) => `Turn ${idx + 1}: written=[${r.writtenPaths.join(', ') || 'none'}] suggested=[${r.suggestedPaths.join(', ') || 'none'}]`)
      .join('\n');

    const fuPrompt = [
      `Follow-up Question: ${rawLatestText}`,
      `<previous_assistant_reply>\n${priorPlanDigest}\n</previous_assistant_reply>`,
      ledgerSummary ? `<turn_artifact_ledger>\n${ledgerSummary}\n</turn_artifact_ledger>` : '',
      'Respond concisely and directly in the user language based on the prior context.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const fuStart = Date.now();
    const fuRes = await runIsolatedSubTurn(params, {
      prompt: fuPrompt,
      attachedImages: latestImages,
      systemPrompt:
        'You are Pi IDE assistant. Answer follow-up questions concisely using prior turn context without unnecessary file reads.',
      tools: [],
      thinkingLevel: intermediateThinking,
      piThinkingOverride: effectiveBudget <= 16384 ? 'low' : undefined,
      maxOutputTokens: 1600,
      streamTextToClient: true,
      streamThinkingToClient: true,
    });
    trackSubResult(fuRes);

    fuSteps[1].durationMs = Date.now() - fuStart;
    fuSteps[1].status = fuRes.error && !fuRes.text ? 'error' : 'done';
    fuSteps[1].summary = fuRes.error && !fuRes.text ? fuRes.error : '已基于会话上下文直接完成回复';
    emit('plan_update', { steps: fuSteps.map((s) => ({ ...s })) });
    if (fuRes.error && !fuRes.text) {
      emit('error', { message: fuRes.error });
    }
    emit('turn_done', { usage: { inputTokens: totalInTok, outputTokens: totalOutTok } });
    emit('done', { aborted: signal.aborted || fuRes.aborted });
    return;
  }

  const steps: DecomposedStep[] = [
    {
      id: 'step_index',
      index: 1,
      total: 3,
      title: '校验本地代码知识库与提取 AST 大纲',
      kind: 'plan',
      status: 'running',
    },
  ];
  const emitPlan = () => {
    const total = steps.length;
    for (let i = 0; i < steps.length; i++) {
      steps[i].index = i + 1;
      steps[i].total = total;
    }
    emit('plan_update', { steps: steps.map((s) => ({ ...s })) });
  };
  emitPlan();

  // Phase 1: Zero-token server-side Knowledge Store Check + AST Outline + Local RAG Retrieval
  const indexStart = Date.now();
  const primaryOutlines: FileOutline[] = [];
  const cachedFileSlicesMap = new Map<string, ReturnType<typeof listValidCachedSlicesForFile>>();
  for (const f of targetFiles.slice(0, 3)) {
    try {
      const preCheck = getCachedFileKnowledge(f, { bypassCache, trackMetrics: false });
      if (preCheck.hit) cacheHitFilesCount++;
      const outline = await extractFileOutline(f, bypassCache);
      primaryOutlines.push(outline);
      const validSlices = listValidCachedSlicesForFile(f, { bypassCache });
      if (validSlices.length > 0) {
        cachedFileSlicesMap.set(f, validSlices);
      }
    } catch {
      // ignore missing file
    }
  }

  let ragMatches: RagFileMatch[] = [];
  try {
    ragMatches = await searchWorkspaceRag(
      userGoal,
      primaryOutlines.map((o) => o.path),
      3
    );
  } catch {
    ragMatches = [];
  }

  let topDirEntries: string[] = [];
  try {
    topDirEntries = listWorkspaceDir('.').slice(0, 24);
  } catch {
    topDirEntries = [];
  }

  let projectBrief = '';
  try {
    projectBrief = truncateTextToTokens(extractCompactProjectBrief(680), 220, '...');
  } catch {
    projectBrief = '';
  }

  const allOutlines = new Map<string, FileOutline>();
  for (const o of primaryOutlines) allOutlines.set(o.path, o);
  for (const m of ragMatches) {
    if (!allOutlines.has(m.path)) allOutlines.set(m.path, m.outline);
  }

  const totalSymbols = Array.from(allOutlines.values()).reduce(
    (sum, o) => sum + o.symbols.length,
    0
  );
  const totalPreCachedSlices = Array.from(cachedFileSlicesMap.values()).reduce(
    (sum, arr) => sum + arr.length,
    0
  );
  steps[0].status = 'done';
  steps[0].durationMs = Date.now() - indexStart;
  steps[0].estimatedTokens = 0;
  steps[0].summary = `提取 ${allOutlines.size} 个文件 AST 大纲（${totalSymbols} 符号）、${ragMatches.length} 份 RAG 命中${
    cacheHitFilesCount > 0 || totalPreCachedSlices > 0
      ? ` · 命中本地存储 ${cacheHitFilesCount} 文件 AST / ${totalPreCachedSlices} 段摘要`
      : ''
  }`;

  const outlineBudget = Math.max(580, Math.floor(effectiveBudget * 0.11));
  const outlineBlocks: string[] = [];
  const perOutlineCap = Math.max(200, Math.floor(outlineBudget / Math.max(1, allOutlines.size)));
  for (const outline of allOutlines.values()) {
    outlineBlocks.push(
      truncateTextToTokens(outline.rendered, perOutlineCap, '  ... [remaining outline symbols capped]')
    );
  }

  // --- Tier 3 Fast-Path: Full Cache-Hit Code Q&A (skip Planner + Slice Reader LLM calls) ---
  const canModifyOrRun = enabledTools.some((t) => t === 'write' || t === 'edit' || t === 'bash');
  const explicitLineMention = /(?:第\s*\d+\s*行|\bL\d+|\bline\s+\d+)/i.test(rawLatestText);
  const allTargetsWellCached =
    !bypassCache &&
    !wantsExecution &&
    !explicitLineMention &&
    primaryOutlines.length > 0 &&
    primaryOutlines.every((o) => {
      const slices = cachedFileSlicesMap.get(o.path) ?? [];
      return o.totalLines <= 120 ? slices.length >= 1 : slices.length >= 2;
    });

  if (allTargetsWellCached) {
    routeKind = 'cache-hit';
    const cachedFindings: Array<{ title: string; summary: string }> = [];
    for (const o of primaryOutlines) {
      const slices = cachedFileSlicesMap.get(o.path) ?? [];
      for (const sl of slices) {
        cacheHitSlicesCount++;
        skippedSubCallsCount++;
        cachedFindings.push({
          title: `复用缓存摘要 ${o.path} (L${sl.startLine}-${sl.endLine})`,
          summary: sl.summary,
        });
      }
    }
    skippedSubCallsCount++; // Also skipped Planner LLM call!

    steps[0].summary = `Hash 校验通过 · 命中本地存储 ${cacheHitFilesCount} 文件 AST 与 ${cacheHitSlicesCount} 段精读摘要（跳过 ${skippedSubCallsCount} 次模型调用）`;
    const cacheSynthStep: DecomposedStep = {
      id: 'step_cache_synth',
      index: 2,
      total: 2,
      title: '基于本地存储摘要直接生成完整回答',
      kind: 'synthesize',
      status: 'running',
    };
    steps.push(cacheSynthStep);
    emitPlan();

    const cacheFindingsBudget =
      effectiveBudget <= 8192
        ? Math.min(1850, Math.floor(effectiveBudget * 0.25))
        : Math.min(3600, Math.floor(effectiveBudget * 0.3));
    const perCap = Math.min(
      360,
      Math.max(160, Math.floor(cacheFindingsBudget / Math.max(1, cachedFindings.length)))
    );
    const cachedFindingsText = cachedFindings
      .map(
        (f, idx) =>
          `### Cached Slice ${idx + 1}: ${f.title}\n${truncateTextToTokens(f.summary, perCap, '...')}`
      )
      .join('\n\n');

    const cacheSynthPrompt = [
      `User Request:\n${truncateTextToTokens(userGoal, 280, '...')}`,
      projectBrief ? `<project_rules>\n${truncateTextToTokens(projectBrief, 180, '...')}\n</project_rules>` : '',
      outlineBlocks.length > 0
        ? `<ast_outlines>\n${truncateTextToTokens(outlineBlocks.join('\n\n'), outlineBudget, '...')}\n</ast_outlines>`
        : '',
      `<cached_slice_summaries>\n${truncateTextToTokens(
        cachedFindingsText,
        cacheFindingsBudget,
        '... [capped]'
      )}\n</cached_slice_summaries>`,
      customInstruction?.trim() ? `Additional Workspace Rules:\n${customInstruction.trim()}` : '',
      'The code files have NOT changed since last analysis. Synthesize an accurate, actionable answer directly from the verified AST outlines and cached slice summaries, citing file paths and line ranges.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const cacheSynthStart = Date.now();
    cacheSynthStep.estimatedTokens = estimateTokens(cacheSynthPrompt) + 80;
    emitPlan();

    const cacheSynthRes = await runIsolatedSubTurn(params, {
      prompt: cacheSynthPrompt,
      attachedImages: latestImages,
      systemPrompt:
        'You are Pi. Answer accurately from verified cached AST outlines and slice summaries. Keep internal thinking brief (<=160 words).',
      tools: [],
      thinkingLevel: synthThinking,
      piThinkingOverride: effectiveBudget <= 8192 ? 'low' : undefined,
      maxOutputTokens: effectiveBudget <= 8192 ? 2600 : 4000,
      streamTextToClient: true,
      streamThinkingToClient: true,
    });
    trackSubResult(cacheSynthRes);

    cacheSynthStep.durationMs = Date.now() - cacheSynthStart;
    if (cacheSynthRes.error && !cacheSynthRes.text) {
      cacheSynthStep.status = 'error';
      cacheSynthStep.summary = cacheSynthRes.error;
      emitPlan();
      emit('error', { message: cacheSynthRes.error });
    } else {
      cacheSynthStep.status = 'done';
      cacheSynthStep.summary = `已直接复用 ${cacheHitSlicesCount} 段本地缓存摘要完成回答（跳过 ${skippedSubCallsCount} 次模型精读）`;
      emitPlan();
    }

    if (params.sessionId) {
      recordTurnArtifact({
        turnId: `turn_${Date.now()}`,
        sessionId: params.sessionId,
        userPrompt: rawLatestText.slice(0, 160),
        writtenPaths: [],
        suggestedPaths: extractSuggestedPathsFromText(cacheSynthRes.text),
        summary: `命中本地缓存 ${cacheHitSlicesCount} 段摘要`,
        timestamp: Date.now(),
      });
    }

    emit('turn_done', { usage: { inputTokens: totalInTok, outputTokens: totalOutTok } });
    emit('done', { aborted: signal.aborted || cacheSynthRes.aborted });
    return;
  }

  const planStep: DecomposedStep = {
    id: 'step_plan',
    index: 2,
    total: 3,
    title: '模型基于 AST 大纲自主决策待读行段',
    kind: 'plan',
    status: 'running',
  };
  steps.push(planStep);
  emitPlan();

  const ragHitsText = ragMatches
    .map((m) => {
      const linesStr = m.matchedLines
        .map((l) => `L${l.line}: ${l.preview}`)
        .join(' | ');
      return `- ${m.path} (score ${m.score}): ${linesStr || 'outline matched'}`;
    })
    .join('\n');

  const plannerPrompt = [
    `Latest User Request: ${truncateTextToTokens(rawLatestText, 160, '...')}`,
    userGoal !== rawLatestText
      ? `Background Context: ${truncateTextToTokens(userGoal, 160, '...')}`
      : '',
    priorPlanDigest ? `<prior_plan>\n${priorPlanDigest}\n</prior_plan>` : '',
    projectBrief ? `<project_rules>\n${projectBrief}\n</project_rules>` : '',
    outlineBlocks.length > 0
      ? `<ast_outlines>\n${truncateTextToTokens(
          outlineBlocks.join('\n\n'),
          outlineBudget,
          '... [outlines capped]'
        )}\n</ast_outlines>`
      : `Workspace top-level entries: ${topDirEntries.join(', ') || '(empty)'}`,
    ragHitsText
      ? `<rag_hits>\n${truncateTextToTokens(ragHitsText, 220, '...')}\n</rag_hits>`
      : '',
    `Enabled execution tools: ${enabledTools.join(', ') || 'none'}`,
    '',
    `Select ONLY the specific [startLine..endLine] code slices from <ast_outlines> or <rag_hits> you need to read (up to 4 slices; each <= ${maxChunkLines} lines). Keep internal thinking ultra-brief (<=120 words) and output compact JSON immediately:`,
    '{"slices":[{"path":"relative/path.py","startLine":120,"endLine":180,"reason":"why this range"}],"grepQueries":[{"pattern":"keyword","path":"."}],"executeTasks":[{"title":"...","instruction":"...","tools":["read","write","edit"]}]}',
    wantsExecution
      ? 'The user explicitly requested generating/creating/modifying files or running commands. Include concrete "executeTasks" to apply the changes to disk.'
      : 'Include "executeTasks" ONLY if the user explicitly requested creating, generating, modifying files, or running commands (not just asking for a plan/review).',
  ]
    .filter(Boolean)
    .join('\n');

  const planStart = Date.now();
  planStep.estimatedTokens = estimateTokens(plannerPrompt) + 100;
  emitPlan();

  const planRes = await runIsolatedSubTurn(params, {
    prompt: plannerPrompt,
    attachedImages: latestImages,
    systemPrompt:
      'You are a modern IDE code-navigation planner. Use the AST symbol spans [Lstart-Lend], project rules, and RAG hits to pick ONLY exact line ranges. Think for <=120 words and output compact JSON immediately.',
    tools: [],
    thinkingLevel: 'LOW',
    piThinkingOverride: effectiveBudget <= 16384 ? 'off' : 'low',
    maxOutputTokens: 700,
  });
  trackSubResult(planRes);

  if (signal.aborted || planRes.aborted) {
    emit('done', { aborted: true });
    return;
  }

  const isFatalTransportErr =
    Boolean(planRes.error) &&
    /(?:无法启动|ENOENT|ECONNREFUSED|HTTP 401|HTTP 403|HTTP 404|API_KEY)/i.test(planRes.error || '');

  if (isFatalTransportErr || (planRes.error && !planRes.text && !planRes.thinking && allOutlines.size === 0)) {
    planStep.status = 'error';
    planStep.summary = planRes.error;
    planStep.durationMs = Date.now() - planStart;
    emitPlan();
    emit('error', { message: planRes.error });
    emit('done', { aborted: false });
    return;
  }

  const parsedPlan = parseJsonObjectFromText(planRes.text || planRes.thinking) ?? {};
  const plannerUsedFallback = !planRes.text && (!Array.isArray(parsedPlan.slices) || parsedPlan.slices.length === 0);

  // Phase 2: Build validated slice sub-tasks from the model's autonomous AST decisions
  const subTasks: PlannedSubTask[] = [];
  const seenSlices: Array<{ path: string; startLine: number; endLine: number }> = [];

  const pushValidatedSlice = (
    relPath: string,
    rawStart: number,
    rawEnd: number,
    reason: string,
    maxTotalSlices = 6
  ) => {
    if (subTasks.filter((t) => t.action === 'slice').length >= maxTotalSlices) return;
    let totalLines = allOutlines.get(relPath)?.totalLines;
    if (!totalLines) {
      try {
        const abs = resolveSafePath(relPath);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
        totalLines = readWorkspaceFile(relPath, 1, 1).totalLines;
      } catch {
        return;
      }
    }
    const windows = normalizeRequestedSlice(relPath, rawStart, rawEnd, totalLines, maxChunkLines);
    for (const win of windows) {
      if (subTasks.filter((t) => t.action === 'slice').length >= maxTotalSlices) break;
      const duplicate = seenSlices.some(
        (s) =>
          s.path === relPath &&
          win.startLine >= s.startLine &&
          win.endLine <= s.endLine
      );
      if (duplicate) continue;
      seenSlices.push({ path: relPath, startLine: win.startLine, endLine: win.endLine });
      subTasks.push({
        id: `slice_${subTasks.length}_${relPath}_${win.startLine}`,
        title: `精读 ${relPath} (L${win.startLine}-${win.endLine})`,
        kind: 'inspect',
        action: 'slice',
        path: relPath,
        startLine: win.startLine,
        endLine: win.endLine,
        reason,
        instruction: `Inspect ${relPath} lines ${win.startLine}-${win.endLine} (${reason}) for the user goal.`,
      });
    }
  };

  const modelSlices = Array.isArray(parsedPlan.slices) ? parsedPlan.slices : [];
  for (const item of modelSlices) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { path?: unknown; startLine?: unknown; endLine?: unknown; reason?: unknown };
    const rel = typeof rec.path === 'string' ? rec.path.trim() : '';
    if (!rel) continue;
    const startLine = Number(rec.startLine) || 1;
    const endLine = Number(rec.endLine) || startLine + maxChunkLines - 1;
    const reason =
      typeof rec.reason === 'string' && rec.reason.trim()
        ? rec.reason.trim()
        : '模型基于 AST 大纲选定片段';
    pushValidatedSlice(rel, startLine, endLine, reason, 5);
  }

  // Ensure every primary attached file & top RAG match gets key AST slices if planner omitted them or only emitted thinking
  for (const primary of primaryOutlines) {
    const hasPrimarySlice = seenSlices.some((s) => s.path === primary.path);
    if (!hasPrimarySlice) {
      for (const fb of buildFallbackSlicesFromOutline(primary, maxChunkLines)) {
        pushValidatedSlice(primary.path, fb.startLine, fb.endLine, fb.reason, 6);
      }
    }
  }
  if (plannerUsedFallback) {
    for (const ragMatch of ragMatches.slice(0, 1)) {
      const hasRagSlice = seenSlices.some((s) => s.path === ragMatch.path);
      if (!hasRagSlice) {
        for (const fb of buildFallbackSlicesFromOutline(ragMatch.outline, maxChunkLines).slice(0, 1)) {
          pushValidatedSlice(ragMatch.path, fb.startLine, fb.endLine, `RAG 关联命中 (${fb.reason})`, 6);
        }
      }
    }
  }

  // Optional bounded grep queries suggested by planner
  const grepQueries = Array.isArray(parsedPlan.grepQueries) ? parsedPlan.grepQueries : [];
  let addedGreps = 0;
  for (const gq of grepQueries) {
    if (addedGreps >= 1) break;
    if (!gq || typeof gq !== 'object') continue;
    const rec = gq as { pattern?: unknown; path?: unknown };
    const pattern = typeof rec.pattern === 'string' ? rec.pattern.trim() : '';
    if (!pattern) continue;
    const targetPath = typeof rec.path === 'string' && rec.path.trim() ? rec.path.trim() : '.';
    subTasks.push({
      id: `grep_${addedGreps}`,
      title: `精确检索 "${pattern}" (${targetPath})`,
      kind: 'inspect',
      action: 'grep',
      pattern,
      path: targetPath,
      instruction: `Analyze grep matches for "${pattern}" in "${targetPath}" relative to the user goal.`,
    });
    addedGreps++;
  }

  if (subTasks.length === 0 && topDirEntries.length > 0) {
    subTasks.push({
      id: 'dir_overview',
      title: '梳理工作区结构与相关模块',
      kind: 'inspect',
      action: 'list_dir',
      path: '.',
      instruction: 'Identify which top-level directories/files relate to the user request.',
    });
  }

  // Optional execute tasks when latest user message asks to generate/create/edit files or run commands
  const rawExecTasks =
    canModifyOrRun && Array.isArray(parsedPlan.executeTasks) ? parsedPlan.executeTasks : [];
  const requestedTargetPath = extractPlannedFileTarget(rawLatestText);

  let executionPermissionWarning = '';
  if (wantsExecution && !canModifyOrRun) {
    executionPermissionWarning =
      '当前会话仅开启了只读/对话权限（未启用 `write`、`edit` 或 `bash` 工具），因此无法直接向工作区磁盘生成或修改代码文件。请在右侧栏「工具权限控制」中启用 `write`/`edit` 或切换至「精简代理」后重试。';
  } else if (wantsExecution && canModifyOrRun) {
    let addedExec = 0;
    for (const et of rawExecTasks) {
      if (addedExec >= 2) break;
      if (!et || typeof et !== 'object') continue;
      const rec = et as { title?: unknown; instruction?: unknown; tools?: unknown };
      const title =
        typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '生成或修改工作区代码文件';
      const instr =
        typeof rec.instruction === 'string' && rec.instruction.trim() ? rec.instruction.trim() : title;
      const reqTools = Array.isArray(rec.tools)
        ? (rec.tools.filter((t) => typeof t === 'string' && enabledTools.includes(t as ToolName)) as ToolName[])
        : [];
      const fallbackExecTools = ['read', 'write', 'edit', 'bash'].filter((t) =>
        enabledTools.includes(t as ToolName)
      ) as ToolName[];
      const stepTools = reqTools.length > 0 ? reqTools : fallbackExecTools;
      if (wantsFileCreation && enabledTools.includes('write') && !stepTools.includes('write')) {
        stepTools.push('write');
      }
      subTasks.push({
        id: `exec_${addedExec}`,
        title,
        kind: 'execute',
        action: 'execute',
        instruction: instr,
        tools: stepTools,
      });
      addedExec++;
    }

    if (addedExec === 0) {
      const execTools = ['read', 'write', 'edit', 'bash'].filter((t) =>
        enabledTools.includes(t as ToolName)
      ) as ToolName[];
      const refFile = requestedTargetPath || primaryOutlines[0]?.path;
      subTasks.push({
        id: 'exec_auto',
        title: requestedTargetPath
          ? `生成代码文件 ${requestedTargetPath}`
          : wantsFileCreation
          ? '生成并写入目标代码文件'
          : '执行代码修改与验证',
        kind: 'execute',
        action: 'execute',
        instruction: refFile
          ? `Fulfill the user's request ("${rawLatestText}") by writing/creating or updating the target code file on disk (reference/source: ${refFile}). Persist real file changes to the workspace instead of only printing code.`
          : `Fulfill the user's request ("${rawLatestText}") by writing/creating or modifying the target code file(s) on disk. Persist real file changes to the workspace instead of only printing code.`,
        tools: execTools,
      });
      addedExec++;
    }
  }

  const sliceSummaryList = subTasks
    .filter((t) => t.action === 'slice')
    .map((t) => `${t.path}:L${t.startLine}-${t.endLine}`);

  planStep.status = 'done';
  planStep.durationMs = Date.now() - planStart;
  planStep.summary =
    sliceSummaryList.length > 0
      ? plannerUsedFallback
        ? `模型规划正文为空，已自动按 AST 大纲与 RAG 命中选定 ${sliceSummaryList.length} 段切片（${sliceSummaryList.join('、')}）`
        : `模型选定 ${sliceSummaryList.length} 段按需精读切片（${sliceSummaryList.join('、')}）`
      : `已规划 ${subTasks.length} 个独立微上下文子步骤`;

  for (const task of subTasks) {
    steps.push({
      id: task.id,
      index: steps.length + 1,
      total: 0,
      title: task.title,
      kind: task.kind,
      status: 'pending',
    });
  }
  const synthStepId = 'step_synthesize';
  steps.push({
    id: synthStepId,
    index: steps.length + 1,
    total: 0,
    title: '汇总各片段结论并生成完整回答',
    kind: 'synthesize',
    status: 'pending',
  });
  emitPlan();

  // Compact symbol directory so slice sub-agents can request a 1-hop follow-up slice if needed
  const compactDirectory = truncateTextToTokens(
    Array.from(allOutlines.values())
      .map(
        (o) =>
          `${o.path}: ${o.symbols
            .slice(0, 12)
            .map((s) => `${s.name}[L${s.startLine}-${s.endLine}]`)
            .join(', ')}`
      )
      .join('\n'),
    170,
    '...'
  );

  // Phase 3: Execute each isolated micro-context sub-task (with up to 2 dynamic follow-up hops)
  const findings: Array<{ title: string; summary: string }> = [];
  const executedMutations: string[] = [];
  if (executionPermissionWarning) {
    findings.push({ title: '文件写入权限提示', summary: executionPermissionWarning });
  }
  let followUpsUsed = 0;

  const piCaps =
    params.engine === 'pi-rpc'
      ? await getPiCapabilities(params.piCommand || 'pi')
      : new Set<string>();

  for (let i = 0; i < subTasks.length; i++) {
    const task = subTasks[i];
    if (signal.aborted) {
      emit('done', { aborted: true });
      return;
    }

    const uiStep = steps.find((s) => s.id === task.id)!;
    uiStep.status = 'running';
    emitPlan();
    const stepStart = Date.now();

    let subPrompt = '';
    let subTools: ToolName[] = [];
    let isStructuredExecFallback = false;

    if (task.action === 'slice') {
      try {
        const lineCount = Math.max(1, (task.endLine ?? 1) - (task.startLine ?? 1) + 1);
        const res = readWorkspaceFile(task.path!, task.startLine ?? 1, lineCount);
        const cachedSlice = getCachedSliceSummary(
          task.path!,
          task.startLine ?? 1,
          task.endLine ?? 1,
          res.numbered,
          { bypassCache }
        );
        if (cachedSlice) {
          cacheHitSlicesCount++;
          skippedSubCallsCount++;
          routeKind = 'incremental';
          uiStep.status = 'done';
          uiStep.durationMs = Date.now() - stepStart;
          uiStep.estimatedTokens = 0;
          uiStep.summary = `[命中本地缓存摘要 · 跳过模型精读]\n${cachedSlice.summary}`;
          findings.push({ title: task.title, summary: cachedSlice.summary });
          emitPlan();
          emit('engine_trace', {
            engine: params.engine || 'gemini',
            command: lastTrace?.command,
            pid: collectedPids[collectedPids.length - 1],
            piPath: lastTrace?.piPath,
            resolvedModel: lastTrace?.resolvedModel || params.model,
            cwd: WORKSPACE_ROOT,
            rpcEvents: lastTrace?.rpcEvents,
            subRunsCount,
            cacheHitFiles: cacheHitFilesCount,
            cacheHitSlices: cacheHitSlicesCount,
            freshlyReadSlices: freshlyReadSlicesCount,
            skippedSubCalls: skippedSubCallsCount,
            routeKind,
            bypassedCache: bypassCache,
          } satisfies EngineTrace);
          continue;
        }

        const boundedSlice = truncateTextToTokens(
          res.numbered,
          maxChunkTokens,
          '... [slice capped to fit context budget]'
        );
        (task as PlannedSubTask & { _rawSliceNumbered?: string })._rawSliceNumbered = res.numbered;
        subPrompt = [
          `User Goal: ${truncateTextToTokens(userGoal, 200, '...')}`,
          `Selected Reason: ${task.reason || 'relevant code section'}`,
          compactDirectory && followUpsUsed < 2 ? `Available AST Symbols:\n${compactDirectory}` : '',
          `<code_slice path="${task.path}" lines="${task.startLine}-${task.endLine}" total_lines="${res.totalLines}">`,
          boundedSlice,
          '</code_slice>',
          'Think briefly (<=120 words) and summarize concrete behavior, symbols, parameters, and exact changes needed in concise bullets (<=150 words).',
          followUpsUsed < 2
            ? 'If this slice calls an uninspected symbol from Available AST Symbols that is critical, optionally end with a single line: FOLLOW_UP: {"path":"...","startLine":1,"endLine":60,"reason":"..."}'
            : '',
        ]
          .filter(Boolean)
          .join('\n\n');
      } catch (err) {
        uiStep.status = 'error';
        uiStep.summary = err instanceof Error ? err.message : '读取代码片段失败';
        uiStep.durationMs = Date.now() - stepStart;
        emitPlan();
        continue;
      }
    } else if (task.action === 'grep') {
      try {
        const matches = grepWorkspace(task.pattern!, task.path || '.').slice(0, 20);
        const matchText =
          matches.length > 0
            ? truncateTextToTokens(matches.join('\n'), maxChunkTokens, '... [matches capped]')
            : '(no matches found)';
        subPrompt = [
          `User Goal: ${truncateTextToTokens(userGoal, 200, '...')}`,
          `Sub-task: ${task.instruction}`,
          `<grep_results pattern="${task.pattern}" path="${task.path || '.'}">`,
          matchText,
          '</grep_results>',
          'Summarize the relevant matches concisely (<= 140 words).',
        ].join('\n\n');
      } catch (err) {
        uiStep.status = 'error';
        uiStep.summary = err instanceof Error ? err.message : '检索失败';
        uiStep.durationMs = Date.now() - stepStart;
        emitPlan();
        continue;
      }
    } else if (task.action === 'list_dir') {
      subPrompt = [
        `User Goal: ${truncateTextToTokens(userGoal, 220, '...')}`,
        `Workspace top-level entries:\n${topDirEntries.join('\n')}`,
        'Summarize which files matter for the user goal concisely.',
      ].join('\n\n');
    } else {
      const configuredTools = task.tools && task.tools.length > 0 ? task.tools : [];
      isStructuredExecFallback =
        params.engine === 'pi-rpc' &&
        effectiveBudget <= 16384 &&
        !piCaps.has('--no-context-files');
      subTools = isStructuredExecFallback ? [] : configuredTools;

      const compactFindings = truncateTextToTokens(
        findings.map((f, idx) => `${idx + 1}. [${f.title}]\n${f.summary}`).join('\n\n'),
        Math.min(1350, Math.max(550, Math.floor(effectiveBudget * 0.2))),
        '... [earlier findings trimmed]'
      );

      if (isStructuredExecFallback) {
        subPrompt = [
          `Latest Request: ${truncateTextToTokens(rawLatestText, 180, '...')}`,
          priorPlanDigest ? `<prior_plan>\n${priorPlanDigest}\n</prior_plan>` : '',
          compactFindings ? `Inspected Code Findings:\n${compactFindings}` : '',
          `Execution Sub-task: ${task.instruction}`,
          'Output ONLY valid JSON containing the exact file operations to execute on disk (no markdown chatter outside JSON):',
          '{"operations":[{"action":"write","path":"relative/path.py","content":"full file content"}],"summary":"what was written"}',
          'Supported actions: "write" (path + full content), "edit" (path + oldText + newText), "bash" (command).',
        ]
          .filter(Boolean)
          .join('\n\n');
      } else {
        const writeHint =
          !configuredTools.includes('write') && configuredTools.includes('bash')
            ? 'Note: `write` tool is disabled; to create a new file, use `bash` (e.g., `python3` or `cat <<\'EOF\' > path`).'
            : 'Use `write` to create new files, `edit` for targeted edits, and `bash` to verify.';
        subPrompt = [
          `Latest Request: ${truncateTextToTokens(rawLatestText, 180, '...')}`,
          priorPlanDigest ? `<prior_plan>\n${priorPlanDigest}\n</prior_plan>` : '',
          compactFindings ? `Inspected Code Findings:\n${compactFindings}` : '',
          `Execution Sub-task: ${task.instruction}`,
          `CRITICAL: You MUST persist changes to disk by calling the enabled tools (${configuredTools.join(', ')}). ${writeHint} Do NOT merely print code in text without calling tools. If calling \`read\`, pass explicit \`offset\` and \`limit<=80\`.`,
        ]
          .filter(Boolean)
          .join('\n\n');
      }
    }

    const estTok = estimateTokens(subPrompt) + 80 + subTools.length * 200;
    uiStep.estimatedTokens = estTok;
    emitPlan();

    const subRes = await runIsolatedSubTurn(params, {
      prompt: subPrompt,
      attachedImages: task.kind === 'execute' ? latestImages : undefined,
      systemPrompt:
        task.kind === 'execute'
          ? isStructuredExecFallback
            ? 'You are a precise code-generation executor. Keep internal thinking ultra-brief (<=120 words) and output ONLY the JSON {"operations":[...],"summary":"..."} so the server can write the file(s) to disk.'
            : buildCompactPiSystemPrompt(subTools, customInstruction)
          : 'You are a focused code-slice analyzer. Keep internal thinking brief (<=120 words) and analyze ONLY the provided lines accurately; never invent unseen code.',
      tools: subTools,
      thinkingLevel: intermediateThinking,
      piThinkingOverride:
        task.kind === 'execute'
          ? effectiveBudget <= 8192
            ? 'low'
            : undefined
          : subTools.length === 0 && effectiveBudget <= 16384
          ? 'minimal'
          : undefined,
      maxOutputTokens:
        task.kind === 'execute'
          ? effectiveBudget <= 8192
            ? 2600
            : 4000
          : 1100,
      forwardToolsToClient: task.kind === 'execute' && !isStructuredExecFallback,
    });
    trackSubResult(subRes);

    if (signal.aborted || subRes.aborted) {
      emit('done', { aborted: true });
      return;
    }

    if (task.kind === 'execute') {
      if (subRes.mutatedTools.length > 0) {
        for (const m of subRes.mutatedTools) {
          executedMutations.push(`${m.name}: ${m.summary}`);
        }
      } else {
        const fallbackOps = extractFallbackFileOperations(
          subRes.text || subRes.thinking,
          requestedTargetPath
        );
        if (fallbackOps.length > 0) {
          const applied = await runServerExecutedOperations(
            fallbackOps,
            enabledTools,
            signal,
            emit
          );
          for (const m of applied) {
            subRes.mutatedTools.push(m);
            executedMutations.push(`${m.name}: ${m.summary}`);
          }
        }
      }
    }

    uiStep.durationMs = Date.now() - stepStart;
    if (subRes.error && !subRes.text && !subRes.thinking && subRes.mutatedTools.length === 0) {
      uiStep.status = 'error';
      uiStep.summary = subRes.error;
      findings.push({ title: task.title, summary: `[Step failed: ${subRes.error}]` });
    } else {
      const distilledThinking = subRes.thinking
        ? subRes.thinking
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-6)
            .join('\n')
        : '';
      const parsedExecSummary =
        task.kind === 'execute' && isStructuredExecFallback
          ? (() => {
              const obj = parseJsonObjectFromText(subRes.text || subRes.thinking);
              return typeof obj?.summary === 'string' ? obj.summary.trim() : '';
            })()
          : '';
      let summaryText =
        (subRes.mutatedTools.length > 0
          ? `已执行落盘操作：${subRes.mutatedTools.map((m) => m.summary).join('；')}${
              parsedExecSummary
                ? `\n${parsedExecSummary}`
                : subRes.text && !isStructuredExecFallback
                ? `\n${truncateTextToTokens(subRes.text, 160, '...')}`
                : ''
            }`
          : '') ||
        subRes.text ||
        (distilledThinking
          ? `[由推理末尾提炼]\n${truncateTextToTokens(distilledThinking, 160, '...')}`
          : '(无输出)');
      if (task.action === 'slice' && followUpsUsed < 2) {
        const extracted = extractFollowUpSlice(summaryText, maxChunkLines);
        summaryText = extracted.cleanedText || summaryText;
        if (extracted.followUp) {
          const fu = extracted.followUp;
          const alreadySeen = seenSlices.some(
            (s) => s.path === fu.path && fu.startLine >= s.startLine && fu.endLine <= s.endLine
          );
          if (!alreadySeen) {
            followUpsUsed++;
            seenSlices.push({ path: fu.path, startLine: fu.startLine, endLine: fu.endLine });
            const fuTask: PlannedSubTask = {
              id: `followup_${followUpsUsed}_${fu.path}_${fu.startLine}`,
              title: `追踪精读 ${fu.path} (L${fu.startLine}-${fu.endLine})`,
              kind: 'inspect',
              action: 'slice',
              path: fu.path,
              startLine: fu.startLine,
              endLine: fu.endLine,
              reason: fu.reason,
              instruction: `Follow-up inspect ${fu.path} lines ${fu.startLine}-${fu.endLine} (${fu.reason}).`,
            };
            // Insert before execute tasks (or at end of inspect queue)
            const insertIdx = subTasks.findIndex((t, idx) => idx > i && t.kind === 'execute');
            const taskInsertPos = insertIdx === -1 ? subTasks.length : insertIdx;
            subTasks.splice(taskInsertPos, 0, fuTask);

            const uiInsertPos = steps.findIndex(
              (s) => s.id === synthStepId || s.kind === 'execute'
            );
            const newUiStep: DecomposedStep = {
              id: fuTask.id,
              index: 0,
              total: 0,
              title: fuTask.title,
              kind: 'inspect',
              status: 'pending',
            };
            if (uiInsertPos === -1) {
              steps.push(newUiStep);
            } else {
              steps.splice(uiInsertPos, 0, newUiStep);
            }
          }
        }
      }
      uiStep.status = 'done';
      const clippedSummary = truncateTextToTokens(summaryText, 260, '...');
      uiStep.summary = clippedSummary;
      findings.push({ title: task.title, summary: clippedSummary });

      if (task.action === 'slice' && task.path) {
        freshlyReadSlicesCount++;
        const rawSliceNumbered = (task as PlannedSubTask & { _rawSliceNumbered?: string })
          ._rawSliceNumbered;
        if (rawSliceNumbered) {
          upsertCachedSliceSummary(task.path, {
            startLine: task.startLine ?? 1,
            endLine: task.endLine ?? 1,
            sliceContent: rawSliceNumbered,
            summary: clippedSummary,
            model: params.model,
            outline: allOutlines.get(task.path),
          });
        }
      }
    }
    emitPlan();
  }

  // Phase 4: Final Synthesis in a clean isolated context (--no-tools)
  if (signal.aborted) {
    emit('done', { aborted: true });
    return;
  }

  const synthStep = steps.find((s) => s.id === synthStepId)!;
  synthStep.status = 'running';
  emitPlan();
  const synthStart = Date.now();

  const synthFindingBudget =
    effectiveBudget <= 8192
      ? Math.min(1850, Math.floor(effectiveBudget * 0.23))
      : Math.min(3600, Math.floor(effectiveBudget * 0.28));
  const perFindingCap = Math.min(
    340,
    Math.max(150, Math.floor(synthFindingBudget / Math.max(1, findings.length)))
  );
  const findingsText = findings
    .map(
      (f, idx) =>
        `### Step ${idx + 1}: ${f.title}\n${truncateTextToTokens(f.summary, perFindingCap, '...')}`
    )
    .join('\n\n');

  const synthPrompt = [
    `User Request:\n${truncateTextToTokens(userGoal, 280, '...')}`,
    projectBrief
      ? `<project_rules>\n${truncateTextToTokens(projectBrief, 180, '...')}\n</project_rules>`
      : '',
    outlineBlocks.length > 0
      ? `AST File Map:\n${truncateTextToTokens(
          Array.from(allOutlines.values())
            .map((o) => `${o.path} (${o.totalLines} lines, ${o.symbols.length} symbols)`)
            .join(', '),
          140,
          '...'
        )}`
      : '',
    executedMutations.length > 0
      ? `<completed_disk_actions>\n${executedMutations.join('\n')}\n</completed_disk_actions>`
      : '',
    findingsText
      ? `Distilled Findings from AST-Guided Line-Slice Inspection & Execution:\n${truncateTextToTokens(
          findingsText,
          synthFindingBudget,
          '... [findings capped]'
        )}`
      : '',
    customInstruction?.trim() ? `Additional Workspace Rules:\n${customInstruction.trim()}` : '',
    executedMutations.length > 0
      ? 'Keep internal reasoning concise (<=150 words). Files have ALREADY been written/updated on disk in <completed_disk_actions>. Summarize the exact created/modified file paths, key changes, and next verification steps concisely in the user language. Do NOT re-print full file code blocks.'
      : 'Keep internal reasoning concise (<=200 words) so plenty of budget remains for the final answer. Synthesize all verified findings into a clear, actionable, well-structured final response in the same language as the user, citing exact file paths and line ranges.',
  ]
    .filter(Boolean)
    .join('\n\n');

  synthStep.estimatedTokens = estimateTokens(synthPrompt) + 80;
  emitPlan();

  const synthRes = await runIsolatedSubTurn(params, {
    prompt: synthPrompt,
    attachedImages: latestImages,
    systemPrompt:
      'You are Pi. Keep internal thinking concise (<=200 words) and synthesize the AST-guided line-slice findings into a clear, accurate, actionable final response for the user.',
    tools: [],
    thinkingLevel: synthThinking,
    piThinkingOverride: effectiveBudget <= 8192 ? 'low' : undefined,
    maxOutputTokens: effectiveBudget <= 8192 ? 2600 : 4000,
    streamTextToClient: true,
    streamThinkingToClient: true,
  });
  trackSubResult(synthRes);

  synthStep.durationMs = Date.now() - synthStart;
  if (synthRes.error && !synthRes.text) {
    if (findings.length > 0) {
      const fallbackReply = [
        '已完成 AST 分步代码片段精读（汇总阶段模型未输出完整正文，以下为各关键代码段的已验证结论）：',
        '',
        ...findings.map((f, idx) => `### ${idx + 1}. ${f.title}\n${f.summary}`),
      ].join('\n');
      emit('text_delta', { text: fallbackReply });
      synthStep.status = 'done';
      synthStep.summary = `汇总生成受限，已直接输出 ${findings.length} 项分段精读验证结果`;
      emitPlan();
    } else if (synthRes.thinking) {
      emit('text_delta', { text: truncateTextToTokens(synthRes.thinking, 600, '...') });
      synthStep.status = 'done';
      synthStep.summary = `已提取推理结论作为最终回复（共 ${subRunsCount} 次微上下文调用）`;
      emitPlan();
    } else {
      synthStep.status = 'error';
      synthStep.summary = synthRes.error;
      emitPlan();
      emit('error', { message: synthRes.error });
    }
  } else {
    synthStep.status = 'done';
    synthStep.summary = `已输出最终回答（共 ${subRunsCount} 次微上下文调用${
      cacheHitSlicesCount > 0 ? ` · 复用 ${cacheHitSlicesCount} 段本地缓存` : ''
    }）`;
    emitPlan();
  }

  if (params.sessionId) {
    const writtenPaths = executedMutations
      .map((m) => m.replace(/^(?:write|edit|bash):\s*/i, '').trim())
      .filter(Boolean);
    const suggestedPaths = extractSuggestedPathsFromText(synthRes.text).filter(
      (p) => !writtenPaths.some((w) => w.includes(p))
    );
    recordTurnArtifact({
      turnId: `turn_${Date.now()}`,
      sessionId: params.sessionId,
      userPrompt: rawLatestText.slice(0, 160),
      writtenPaths,
      suggestedPaths,
      summary: synthStep.summary || '',
      timestamp: Date.now(),
    });
  }

  emit('turn_done', {
    usage: {
      inputTokens: totalInTok,
      outputTokens: totalOutTok,
    },
  });
  emit('done', { aborted: signal.aborted || synthRes.aborted });
}

export async function runAgentStream(params: AgentRunParams): Promise<void> {
  const mode =
    params.executionMode ?? ((params.engine || 'gemini') === 'gemini' ? 'single' : 'decomposed');
  const canMutate = params.enabledTools.some((t) => t === 'write' || t === 'edit' || t === 'bash');

  let checkpointId: string | null = null;
  if (canMutate && params.sessionId) {
    const latestUserText =
      [...params.messages].reverse().find((m) => m.role === 'user')?.content.trim() || 'Agent 修改';
    try {
      checkpointId = await createCheckpoint(params.sessionId, latestUserText.slice(0, 60));
    } catch {
      checkpointId = null;
    }
  }

  const originalEmit = params.emit;
  let pendingDone: unknown | null = null;
  let checkpointFinalized = false;

  const finalizeAndEmitCheckpoint = async () => {
    if (checkpointFinalized || !checkpointId) return;
    checkpointFinalized = true;
    try {
      const ckpt = await finalizeCheckpoint(checkpointId);
      if (ckpt && ckpt.changedFiles.length > 0) {
        originalEmit('checkpoint', { checkpoint: ckpt });
      }
    } catch {
      // ignore checkpoint failures
    }
  };

  const wrappedEmit = (event: string, data: unknown) => {
    if (event === 'done') {
      pendingDone = data;
      return;
    }
    originalEmit(event, data);
  };

  try {
    if (mode === 'decomposed') {
      await runDecomposedAgentStream({
        ...params,
        usePool: false,
        emit: wrappedEmit,
      });
    } else {
      await runSingleEngineStream({
        ...params,
        usePool: params.usePool ?? (params.engine === 'pi-rpc' && Boolean(params.sessionId)),
        emit: wrappedEmit,
      });
    }
  } finally {
    await finalizeAndEmitCheckpoint();
    if (pendingDone !== null) {
      originalEmit('done', pendingDone);
    }
  }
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

