import { spawn, type ChildProcess } from 'node:child_process';
import type { Response } from 'express';
import { WORKSPACE_ROOT } from './workspace.ts';

export type ShellRunStatus = 'running' | 'done' | 'aborted' | 'error';

export interface ShellChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

interface ShellRunState {
  runId: string;
  command: string;
  startedAt: number;
  finishedAt?: number;
  status: ShellRunStatus;
  exitCode: number | null;
  chunks: ShellChunk[];
  totalBytes: number;
  truncated: boolean;
  child: ChildProcess;
  listeners: Set<(event: string, data: unknown) => void>;
}

const MAX_BUFFERED_BYTES = 180_000;
const MAX_STORED_RUNS = 40;
const runs = new Map<string, ShellRunState>();

function pruneOldRuns(): void {
  if (runs.size <= MAX_STORED_RUNS) return;
  for (const [id, run] of runs.entries()) {
    if (run.status !== 'running' && run.listeners.size === 0) {
      runs.delete(id);
      if (runs.size <= MAX_STORED_RUNS) break;
    }
  }
}

function killRunProcess(run: ShellRunState, sig: NodeJS.Signals): void {
  const pid = run.child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      run.child.kill(sig);
    } catch {
      // ignore already exited
    }
  }
}

export function startShellRun(
  command: string,
  timeoutMs = 180_000
): { runId: string; command: string; startedAt: number } {
  pruneOldRuns();
  const runId = `sh_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const startedAt = Date.now();

  const child = spawn('bash', ['-lc', command], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, FORCE_COLOR: '0' },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const run: ShellRunState = {
    runId,
    command,
    startedAt,
    status: 'running',
    exitCode: null,
    chunks: [],
    totalBytes: 0,
    truncated: false,
    child,
    listeners: new Set(),
  };
  runs.set(runId, run);

  const emitToListeners = (event: string, data: unknown) => {
    for (const fn of run.listeners) {
      try {
        fn(event, data);
      } catch {
        // ignore closed listener
      }
    }
  };

  const pushChunk = (stream: 'stdout' | 'stderr', raw: Buffer) => {
    const text = raw.toString('utf8');
    if (!text) return;
    if (run.totalBytes < MAX_BUFFERED_BYTES) {
      const allowed = text.slice(0, MAX_BUFFERED_BYTES - run.totalBytes);
      run.chunks.push({ stream, text: allowed });
      run.totalBytes += allowed.length;
    } else if (!run.truncated) {
      run.truncated = true;
      const notice = '\n[输出已超过缓冲上限，后续内容已截断]\n';
      run.chunks.push({ stream: 'stderr', text: notice });
      emitToListeners('chunk', { stream: 'stderr', text: notice });
    }
    emitToListeners('chunk', { stream, text: run.truncated ? '' : text });
  };

  let settled = false;
  const finalize = (exitCode: number | null, forcedStatus?: ShellRunStatus) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    run.finishedAt = Date.now();
    run.exitCode = exitCode;
    if (forcedStatus) {
      run.status = forcedStatus;
    } else if (run.status === 'running') {
      run.status = exitCode === 0 ? 'done' : 'error';
    }
    emitToListeners('done', {
      runId: run.runId,
      status: run.status,
      exitCode: run.exitCode,
      durationMs: run.finishedAt - run.startedAt,
    });
  };

  const timer = setTimeout(() => {
    if (run.status !== 'running') return;
    const msg = `\n[命令超时 (${Math.round(timeoutMs / 1000)}s)，已强制终止]\n`;
    run.chunks.push({ stream: 'stderr', text: msg });
    emitToListeners('chunk', { stream: 'stderr', text: msg });
    killRunProcess(run, 'SIGTERM');
    setTimeout(() => killRunProcess(run, 'SIGKILL'), 500);
    finalize(124, 'error');
  }, timeoutMs);

  child.stdout?.on('data', (chunk: Buffer) => pushChunk('stdout', chunk));
  child.stderr?.on('data', (chunk: Buffer) => pushChunk('stderr', chunk));

  child.on('error', (err) => {
    const msg = `\n[启动失败] ${err.message}\n`;
    run.chunks.push({ stream: 'stderr', text: msg });
    emitToListeners('chunk', { stream: 'stderr', text: msg });
    finalize(1, 'error');
  });

  child.on('close', (code) => {
    finalize(code);
  });

  return { runId, command, startedAt };
}

export function abortShellRun(runId: string): boolean {
  const run = runs.get(runId);
  if (!run || run.status !== 'running') return false;
  run.status = 'aborted';
  const msg = '\n[进程已由用户中止]\n';
  run.chunks.push({ stream: 'stderr', text: msg });
  for (const fn of run.listeners) {
    try {
      fn('chunk', { stream: 'stderr', text: msg });
    } catch {
      // ignore
    }
  }
  killRunProcess(run, 'SIGTERM');
  setTimeout(() => {
    if (run.exitCode === null) {
      killRunProcess(run, 'SIGKILL');
    }
  }, 500);
  return true;
}

export function subscribeShellRun(runId: string, res: Response): void {
  const run = runs.get(runId);
  if (!run) {
    res.status(404).json({ error: 'Shell run not found' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  sendEvent('init', {
    runId: run.runId,
    command: run.command,
    startedAt: run.startedAt,
    status: run.status,
  });

  for (const chunk of run.chunks) {
    sendEvent('chunk', chunk);
  }

  if (run.status !== 'running') {
    sendEvent('done', {
      runId: run.runId,
      status: run.status,
      exitCode: run.exitCode,
      durationMs: (run.finishedAt ?? Date.now()) - run.startedAt,
    });
    res.end();
    return;
  }

  const listener = (event: string, data: unknown) => {
    if (event === 'chunk') {
      const payload = data as { stream: 'stdout' | 'stderr'; text: string };
      if (payload.text) {
        sendEvent('chunk', payload);
      }
    } else if (event === 'done') {
      sendEvent('done', data);
      run.listeners.delete(listener);
      if (!res.writableEnded) res.end();
    }
  };

  run.listeners.add(listener);
  res.on('close', () => {
    run.listeners.delete(listener);
  });
}

export function shutdownAllShellRuns(): void {
  for (const run of runs.values()) {
    if (run.status === 'running') {
      killRunProcess(run, 'SIGTERM');
    }
  }
}
