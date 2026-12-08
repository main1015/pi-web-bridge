import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { detectEnginesStatus, runAgentStream, testEngineConnection } from './server/agent.ts';
import { deleteSession, getSession, listSessions, saveSession } from './server/sessions.ts';
import {
  WORKSPACE_ROOT,
  browseLocalDirectories,
  buildWorkspaceTree,
  ensureWorkspaceSeeded,
  expandUserPath,
  flattenWorkspaceFiles,
  isDefaultWorkspace,
  listWorkspaceSubtree,
  readWorkspaceFile,
  resolveSafePath,
  runWorkspaceBash,
  searchWorkspaceText,
  setWorkspaceRoot,
  writeWorkspaceFile,
} from './server/workspace.ts';
import {
  abortShellRun,
  shutdownAllShellRuns,
  startShellRun,
  subscribeShellRun,
} from './server/shellRunner.ts';
import { listCheckpoints, rollbackCheckpoint } from './server/checkpoints.ts';
import {
  getGitCommitDetail,
  getGitDiffContent,
  getGitStatus,
  listGitCommits,
} from './server/git.ts';
import { rebuildWorkspaceKnowledgeIndex } from './server/codeIndex.ts';
import {
  clearKnowledgeStore,
  getStorageStatusSnapshot,
  invalidateCachedFiles,
  resetWorkspaceStorageConfig,
  updateStorageConfig,
} from './server/knowledgeStore.ts';
import {
  abortPiSession,
  destroyPiSession,
  listPiPoolEntries,
  shutdownPiPool,
  steerPiSession,
} from './server/piPool.ts';
import type {
  ChatImageAttachment,
  ChatMessage,
  EngineMode,
  ExecutionMode,
  ModelOption,
  SessionRecord,
  StorageConfig,
  ThinkingOption,
  ToolName,
  WorkspaceTemplate,
} from './src/types/pi.ts';

dotenv.config();

interface CliArgs {
  port: number;
  host: string;
  workspace?: string;
  prod: boolean;
}

function printServerHelp(): void {
  console.log(`Pi Web Server

用法:
  tsx server.ts [选项]
  node server.ts [选项]

选项:
  -p, --port <port>        监听端口 (默认: 3000，也可设置 PORT 环境变量)
  -H, --host <host>        监听地址 (默认: 0.0.0.0，也可设置 HOST 环境变量)
  -w, --workspace <dir>    指定工作区目录 (默认: ./pi-workspace，也可设置 PI_WORKSPACE)
      --prod               使用生产模式启动 (提供 dist/ 静态构建产物)
  -h, --help               显示此帮助信息并退出

示例:
  tsx server.ts --port 8080 --workspace ~/projects/my-app
`);
}

function parseCliArgs(argv: string[]): CliArgs {
  let port = Number(process.env.PORT) || 3000;
  let host = process.env.HOST || '0.0.0.0';
  let workspace = process.env.PI_WORKSPACE || undefined;
  let prod = process.env.NODE_ENV === 'production';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printServerHelp();
      process.exit(0);
    } else if (arg === '-p' || arg === '--port') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1 || val > 65535) {
        console.error(`错误: 无效的端口号 "${argv[i] ?? ''}"，请输入 1-65535 之间的整数。`);
        process.exit(1);
      }
      port = val;
    } else if (arg.startsWith('--port=')) {
      const val = Number(arg.slice(7));
      if (!Number.isInteger(val) || val < 1 || val > 65535) {
        console.error(`错误: 无效的端口号 "${arg.slice(7)}"，请输入 1-65535 之间的整数。`);
        process.exit(1);
      }
      port = val;
    } else if (arg === '-H' || arg === '--host') {
      host = argv[++i] || host;
    } else if (arg.startsWith('--host=')) {
      host = arg.slice(7) || host;
    } else if (arg === '-w' || arg === '--workspace') {
      workspace = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      workspace = arg.slice(12);
    } else if (arg === '--prod') {
      prod = true;
    }
  }

  return { port, host, workspace, prod };
}

const cliArgs = parseCliArgs(process.argv.slice(2));

if (cliArgs.workspace) {
  setWorkspaceRoot(cliArgs.workspace);
}

const app = express();
app.use(express.json({ limit: '25mb' }));

// Ensure workspace directory exists; only auto-seed demo files on default sandbox
ensureWorkspaceSeeded('node-ts', false, Boolean(cliArgs.workspace));

// Track active agent runs so clients can abort/steer in real time
const activeRuns = new Map<string, AbortController>();

// --- Workspace APIs ---
app.get('/api/workspace/tree', (req, res) => {
  try {
    const dir = typeof req.query.dir === 'string' ? req.query.dir.trim() : '';
    if (dir && dir !== '.') {
      const tree = listWorkspaceSubtree(dir);
      res.json({ tree });
      return;
    }
    const tree = buildWorkspaceTree();
    const files = flattenWorkspaceFiles(tree);
    res.json({
      workspaceRoot: WORKSPACE_ROOT,
      isDefaultWorkspace: isDefaultWorkspace(),
      tree,
      files,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to read workspace tree' });
  }
});

app.get('/api/workspace/browse', (req, res) => {
  try {
    const dir = typeof req.query.dir === 'string' ? req.query.dir : undefined;
    const result = browseLocalDirectories(dir);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '无法浏览该目录' });
  }
});

app.post('/api/workspace/select', (req, res) => {
  try {
    const { path: rawPath, createIfMissing } = req.body as {
      path?: string;
      createIfMissing?: boolean;
    };
    if (!rawPath || !rawPath.trim()) {
      res.status(400).json({ error: '请提供有效的本地目录路径。' });
      return;
    }
    const expanded = expandUserPath(rawPath);
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(process.cwd(), expanded);

    if (!fs.existsSync(resolved)) {
      if (createIfMissing) {
        fs.mkdirSync(resolved, { recursive: true });
      } else {
        res.status(404).json({ error: `目录不存在：${resolved}` });
        return;
      }
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      res.status(400).json({ error: `路径不是文件夹：${resolved}` });
      return;
    }

    setWorkspaceRoot(resolved);
    console.log(`[workspace] switched to ${WORKSPACE_ROOT}`);
    const tree = buildWorkspaceTree();
    const files = flattenWorkspaceFiles(tree);
    res.json({
      ok: true,
      workspaceRoot: WORKSPACE_ROOT,
      isDefaultWorkspace: isDefaultWorkspace(),
      tree,
      files,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '切换工作区目录失败' });
  }
});

app.get('/api/workspace/file', (req, res) => {
  try {
    const filePath = String(req.query.path ?? '');
    if (!filePath) {
      res.status(400).json({ error: 'Missing path query parameter' });
      return;
    }
    const data = readWorkspaceFile(filePath, 1, 5000);
    res.json({ path: filePath, ...data });
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : 'File not found' });
  }
});

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

app.get('/api/workspace/raw', (req, res) => {
  try {
    const filePath = String(req.query.path ?? '').trim();
    if (!filePath) {
      res.status(400).json({ error: 'path is required' });
      return;
    }
    const cleanPath = filePath.replace(/^\.\/+/, '');
    const fullPath = resolveSafePath(cleanPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.status(404).json({ error: 'Image not found' });
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) {
      res.status(415).json({ error: 'Unsupported image format' });
      return;
    }
    res.setHeader('Content-Type', mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (ext === '.svg') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    res.sendFile(fullPath);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to load image' });
  }
});

app.put('/api/workspace/file', (req, res) => {
  try {
    const { path: filePath, content } = req.body as { path?: string; content?: string };
    if (!filePath || typeof content !== 'string') {
      res.status(400).json({ error: 'path and content are required' });
      return;
    }
    const info = writeWorkspaceFile(filePath, content);
    invalidateCachedFiles([filePath]);
    res.json({ ok: true, path: filePath, ...info });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to write file' });
  }
});

app.post('/api/workspace/file', (req, res) => {
  try {
    const { path: filePath, type, content } = req.body as {
      path?: string;
      type?: 'file' | 'directory';
      content?: string;
    };
    if (!filePath) {
      res.status(400).json({ error: 'path is required' });
      return;
    }
    const fullPath = resolveSafePath(filePath);
    if (type === 'directory') {
      fs.mkdirSync(fullPath, { recursive: true });
      res.json({ ok: true, path: filePath });
    } else {
      const info = writeWorkspaceFile(filePath, content ?? '');
      invalidateCachedFiles([filePath]);
      res.json({ ok: true, path: filePath, ...info });
    }
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create entry' });
  }
});

app.delete('/api/workspace/file', (req, res) => {
  try {
    const filePath = String(req.query.path ?? '');
    if (!filePath || filePath === '.') {
      res.status(400).json({ error: 'Valid path is required' });
      return;
    }
    const fullPath = resolveSafePath(filePath);
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ error: 'Path does not exist' });
      return;
    }
    fs.rmSync(fullPath, { recursive: true, force: true });
    invalidateCachedFiles([filePath]);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete entry' });
  }
});

app.post('/api/workspace/reset', (req, res) => {
  try {
    if (!isDefaultWorkspace()) {
      res.status(400).json({
        error: '当前为本地自定义目录，已禁止模板重置以防止误删您的本地文件。如需试用模板请先切回默认沙盒。',
      });
      return;
    }
    const { template } = req.body as { template?: WorkspaceTemplate };
    ensureWorkspaceSeeded(template ?? 'node-ts', true);
    const tree = buildWorkspaceTree();
    const files = flattenWorkspaceFiles(tree);
    res.json({
      ok: true,
      workspaceRoot: WORKSPACE_ROOT,
      isDefaultWorkspace: true,
      tree,
      files,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to reset workspace' });
  }
});

app.get('/api/workspace/search', (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const isRegex = req.query.regex === 'true' || req.query.regex === '1';
    const caseSensitive = req.query.caseSensitive === 'true' || req.query.caseSensitive === '1';
    if (!q.trim()) {
      res.json({ hits: [] });
      return;
    }
    const hits = searchWorkspaceText(q, { isRegex, caseSensitive, maxHits: 150 });
    res.json({ hits });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '搜索失败' });
  }
});

// --- Direct & Streaming Web Shell APIs ---
app.post('/api/shell', async (req, res) => {
  try {
    const { command } = req.body as { command?: string };
    if (!command || !command.trim()) {
      res.status(400).json({ error: 'Command is required' });
      return;
    }
    const result = await runWorkspaceBash(command);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Shell execution failed' });
  }
});

app.post('/api/shell/start', (req, res) => {
  try {
    const { command } = req.body as { command?: string };
    if (!command || !command.trim()) {
      res.status(400).json({ error: 'Command is required' });
      return;
    }
    const run = startShellRun(command.trim());
    res.json(run);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start shell run' });
  }
});

app.get('/api/shell/stream/:runId', (req, res) => {
  subscribeShellRun(req.params.runId, res);
});

app.post('/api/shell/abort', (req, res) => {
  const { runId } = req.body as { runId?: string };
  if (!runId) {
    res.status(400).json({ error: 'runId is required' });
    return;
  }
  const aborted = abortShellRun(runId);
  res.json({ ok: true, aborted });
});

// --- Session Persistence APIs ---
app.get('/api/sessions', (_req, res) => {
  res.json({ sessions: listSessions() });
});

app.get('/api/sessions/:id', (req, res) => {
  const session = getSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  res.json({ session });
});

app.post('/api/sessions', (req, res) => {
  const session = req.body as SessionRecord;
  if (!session || !session.id) {
    res.status(400).json({ error: 'Invalid session payload' });
    return;
  }
  const saved = saveSession(session);
  res.json({ session: saved });
});

app.delete('/api/sessions/:id', (req, res) => {
  const ok = deleteSession(req.params.id);
  res.json({ ok });
});

// --- Engine Detection & Agent Streaming APIs ---
app.get('/api/engines/status', async (req, res) => {
  const piCommand = typeof req.query.piCommand === 'string' && req.query.piCommand.trim()
    ? req.query.piCommand.trim()
    : 'pi';
  const status = await detectEnginesStatus(piCommand);
  res.json(status);
});

app.post('/api/engines/test', async (req, res) => {
  const {
    engine = 'gemini',
    model = 'gemini-4-hydrogen',
    thinkingLevel = 'LOW',
    baseUrl,
    piCommand,
    piProvider,
    piSlimMode,
    contextBudget,
    enabledTools,
  } = req.body as {
    engine?: EngineMode;
    model?: string;
    thinkingLevel?: ThinkingOption;
    baseUrl?: string;
    piCommand?: string;
    piProvider?: string;
    piSlimMode?: boolean;
    contextBudget?: number;
    enabledTools?: ToolName[];
  };

  const result = await testEngineConnection({
    engine,
    model,
    thinkingLevel,
    baseUrl,
    piCommand,
    piProvider,
    piSlimMode,
    contextBudget,
    enabledTools,
  });
  res.status(result.ok ? 200 : 400).json(result);
});

app.get('/api/engines/pool', (_req, res) => {
  res.json({ pool: listPiPoolEntries() });
});

app.delete('/api/engines/pool/:sessionId', (req, res) => {
  const ok = destroyPiSession(req.params.sessionId);
  res.json({ ok });
});

app.get('/api/checkpoints', (req, res) => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
  res.json({ checkpoints: listCheckpoints(sessionId) });
});

app.post('/api/checkpoints/rollback', (req, res) => {
  try {
    const { checkpointId, path: targetPath } = req.body as {
      checkpointId?: string;
      path?: string;
    };
    if (!checkpointId) {
      res.status(400).json({ error: 'checkpointId is required' });
      return;
    }
    const result = rollbackCheckpoint(checkpointId, targetPath);
    if (targetPath) {
      invalidateCachedFiles([targetPath]);
    } else if (result.checkpoint?.changedFiles) {
      invalidateCachedFiles(result.checkpoint.changedFiles.map((f) => f.path));
    }
    const tree = buildWorkspaceTree();
    const files = flattenWorkspaceFiles(tree);
    res.json({ ...result, tree, files });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '回滚失败' });
  }
});

// --- Git History & Diff APIs ---
app.get('/api/git/status', async (_req, res) => {
  try {
    const status = await getGitStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : '读取 Git 状态失败' });
  }
});

app.get('/api/git/commits', async (req, res) => {
  try {
    const limit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 35;
    const skip = typeof req.query.skip === 'string' ? Number.parseInt(req.query.skip, 10) : 0;
    const filePath = typeof req.query.path === 'string' ? req.query.path : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const data = await listGitCommits({ limit, skip, filePath, search });
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '读取 Git 提交历史失败' });
  }
});

app.get('/api/git/commit/:hash', async (req, res) => {
  try {
    const commit = await getGitCommitDetail(req.params.hash);
    res.json({ commit });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '读取提交详情失败' });
  }
});

app.get('/api/git/diff', async (req, res) => {
  try {
    const rawMode = String(req.query.mode ?? 'working');
    const mode =
      rawMode === 'commit' || rawMode === 'commit-vs-working' ? rawMode : 'working';
    const filePath = String(req.query.path ?? '').trim();
    const oldPath = typeof req.query.oldPath === 'string' ? req.query.oldPath.trim() : undefined;
    const hash = typeof req.query.hash === 'string' ? req.query.hash.trim() : undefined;
    const staged = req.query.staged === '1';

    if (!filePath) {
      res.status(400).json({ error: 'path is required' });
      return;
    }
    if ((mode === 'commit' || mode === 'commit-vs-working') && !hash) {
      res.status(400).json({ error: 'hash is required for commit diff' });
      return;
    }

    const diff = await getGitDiffContent({
      mode,
      path: filePath,
      oldPath,
      hash,
      staged,
    });
    res.json(diff);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '读取 Git Diff 失败' });
  }
});

// --- Configurable Knowledge Storage APIs ---
app.get('/api/storage/status', (_req, res) => {
  try {
    res.json({ status: getStorageStatusSnapshot(WORKSPACE_ROOT) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : '读取存储状态失败' });
  }
});

app.put('/api/storage/config', (req, res) => {
  try {
    const { config, applyAsDefault, migrateExisting } = req.body as {
      config?: Partial<StorageConfig>;
      applyAsDefault?: boolean;
      migrateExisting?: boolean;
    };
    if (!config || typeof config !== 'object') {
      res.status(400).json({ error: '无效的存储配置参数' });
      return;
    }
    const status = updateStorageConfig({
      config,
      applyAsDefault: Boolean(applyAsDefault),
      migrateExisting: Boolean(migrateExisting),
    });
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '保存存储配置失败' });
  }
});

app.post('/api/storage/config/reset', (_req, res) => {
  try {
    const status = resetWorkspaceStorageConfig();
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '恢复默认配置失败' });
  }
});

app.post('/api/storage/rebuild', async (req, res) => {
  try {
    const { path: targetPath } = (req.body ?? {}) as { path?: string };
    const status = await rebuildWorkspaceKnowledgeIndex(targetPath);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : '重建索引失败' });
  }
});

app.post('/api/storage/clear', (req, res) => {
  try {
    const { mode = 'all', path: targetPath } = (req.body ?? {}) as {
      mode?: 'all' | 'expired' | 'file';
      path?: string;
    };
    const status = clearKnowledgeStore(mode, targetPath);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '清理缓存失败' });
  }
});

app.post('/api/agent/steer', (req, res) => {
  const { sessionId, message, images } = req.body as {
    sessionId?: string;
    message?: string;
    images?: ChatImageAttachment[];
  };
  const hasImages = Array.isArray(images) && images.length > 0;
  if (!sessionId || (!message?.trim() && !hasImages)) {
    res.status(400).json({ error: 'sessionId and message or images are required' });
    return;
  }
  const steeredInPlace = steerPiSession(
    sessionId,
    message?.trim() || '请查看我附带的截图并继续处理。',
    images
  );
  res.json({ ok: true, steeredInPlace });
});

app.post('/api/agent/abort', (req, res) => {
  const { runId, sessionId } = req.body as { runId?: string; sessionId?: string };
  let aborted = false;
  if (sessionId && abortPiSession(sessionId)) {
    aborted = true;
  }
  if (runId && activeRuns.has(runId)) {
    activeRuns.get(runId)?.abort();
    activeRuns.delete(runId);
    aborted = true;
  }
  res.json({ ok: true, aborted });
});

app.post('/api/agent/stream', async (req, res) => {
  const {
    runId,
    sessionId,
    engine = 'gemini',
    executionMode,
    bypassCache,
    messages,
    model = 'gemini-4-hydrogen',
    thinkingLevel = 'HIGH',
    maxSteps = 12,
    baseUrl,
    piCommand,
    piProvider,
    piSlimMode,
    contextBudget,
    enabledTools = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'],
    customInstruction,
  } = req.body as {
    runId?: string;
    sessionId?: string;
    engine?: EngineMode;
    executionMode?: ExecutionMode;
    bypassCache?: boolean;
    messages?: ChatMessage[];
    model?: ModelOption;
    thinkingLevel?: ThinkingOption;
    maxSteps?: number;
    baseUrl?: string;
    piCommand?: string;
    piProvider?: string;
    piSlimMode?: boolean;
    contextBudget?: number;
    enabledTools?: ToolName[];
    customInstruction?: string;
  };

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'messages array is required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const controller = new AbortController();
  if (runId) {
    activeRuns.set(runId, controller);
  }

  res.on('close', () => {
    if (!res.writableEnded) {
      controller.abort();
      if (runId) activeRuns.delete(runId);
    }
  });

  const emit = (event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    await runAgentStream({
      sessionId,
      engine,
      executionMode,
      bypassCache: Boolean(bypassCache),
      messages,
      model,
      thinkingLevel,
      maxSteps,
      baseUrl,
      piCommand,
      piProvider,
      piSlimMode,
      contextBudget,
      enabledTools,
      customInstruction,
      signal: controller.signal,
      emit,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit('error', { message });
    emit('done', { aborted: controller.signal.aborted });
  } finally {
    if (runId) activeRuns.delete(runId);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

async function startServer() {
  const { port, host, prod } = cliArgs;

  if (!prod) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (!fs.existsSync(distDir)) {
      console.error('错误: 未找到 dist/ 目录，请先运行 npm run build。');
      process.exit(1);
    }
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`Pi Web 已启动: http://${displayHost}:${port} (绑定 ${host}:${port})`);
    console.log(`当前工作区: ${WORKSPACE_ROOT}`);
  });

  const gracefulShutdown = () => {
    shutdownPiPool();
    shutdownAllShellRuns();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };

  process.once('SIGINT', gracefulShutdown);
  process.once('SIGTERM', gracefulShutdown);
}

startServer();
