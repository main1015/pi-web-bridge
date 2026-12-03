import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ChatImageAttachment, PiPoolEntryInfo } from '../src/types/pi.ts';

interface TurnHandler {
  onJsonEvent: (evt: Record<string, unknown>) => void;
  onStderr: (text: string) => void;
  onExit: (code: number | null, err?: Error) => void;
}

interface PooledPiEntry {
  sessionId: string;
  fingerprint: string;
  cwd: string;
  model: string;
  piCommand: string;
  child: ChildProcessWithoutNullStreams;
  stdoutBuf: string;
  busy: boolean;
  turnsServed: number;
  lastActiveAt: number;
  activeTurn: TurnHandler | null;
}

const MAX_POOL_SIZE = 4;
const IDLE_TTL_MS = 10 * 60 * 1000;

const pool = new Map<string, PooledPiEntry>();

function killEntry(entry: PooledPiEntry): void {
  pool.delete(entry.sessionId);
  try {
    entry.child.stdin.end();
  } catch {
    // ignore
  }
  try {
    entry.child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

function evictIfNeeded(): void {
  if (pool.size < MAX_POOL_SIZE) return;
  let oldestIdle: PooledPiEntry | undefined;
  for (const entry of pool.values()) {
    if (!entry.busy && (!oldestIdle || entry.lastActiveAt < oldestIdle.lastActiveAt)) {
      oldestIdle = entry;
    }
  }
  if (oldestIdle) {
    killEntry(oldestIdle);
  }
}

const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const entry of pool.values()) {
    if (!entry.busy && now - entry.lastActiveAt > IDLE_TTL_MS) {
      killEntry(entry);
    }
  }
}, 60_000);
sweepTimer.unref?.();

export function acquirePooledPiProcess(opts: {
  sessionId: string;
  piCommand: string;
  cliArgs: string[];
  cwd: string;
  model: string;
}): { entry: PooledPiEntry; reused: boolean } {
  const fingerprint = `${opts.cwd}\u0000${opts.piCommand}\u0000${opts.cliArgs.join('\u0000')}`;
  const existing = pool.get(opts.sessionId);

  if (
    existing &&
    !existing.child.killed &&
    existing.child.exitCode === null &&
    existing.fingerprint === fingerprint &&
    !existing.busy
  ) {
    existing.lastActiveAt = Date.now();
    return { entry: existing, reused: true };
  }

  if (existing) {
    killEntry(existing);
  }
  evictIfNeeded();

  const child = spawn(opts.piCommand, opts.cliArgs, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const entry: PooledPiEntry = {
    sessionId: opts.sessionId,
    fingerprint,
    cwd: opts.cwd,
    model: opts.model,
    piCommand: opts.piCommand,
    child,
    stdoutBuf: '',
    busy: false,
    turnsServed: 0,
    lastActiveAt: Date.now(),
    activeTurn: null,
  };

  child.stdout.on('data', (chunk: Buffer) => {
    entry.stdoutBuf += chunk.toString('utf8');
    const lines = entry.stdoutBuf.split('\n');
    entry.stdoutBuf = lines.pop() ?? '';

    for (const raw of lines) {
      const line = raw.replace(/\r$/, '').trim();
      if (!line) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      entry.activeTurn?.onJsonEvent(evt);
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (text.trim()) {
      console.error(`[pi-pool stderr pid=${child.pid}] ${text.trim()}`);
    }
    entry.activeTurn?.onStderr(text);
  });

  child.on('error', (err) => {
    pool.delete(entry.sessionId);
    entry.activeTurn?.onExit(1, err);
    entry.activeTurn = null;
    entry.busy = false;
  });

  child.on('close', (code) => {
    pool.delete(entry.sessionId);
    entry.activeTurn?.onExit(code);
    entry.activeTurn = null;
    entry.busy = false;
  });

  pool.set(opts.sessionId, entry);
  return { entry, reused: false };
}

export function steerPiSession(
  sessionId: string,
  message: string,
  images?: ChatImageAttachment[]
): boolean {
  const entry = pool.get(sessionId);
  if (!entry || !entry.busy || entry.child.killed || entry.child.exitCode !== null) {
    return false;
  }
  const piImages = Array.isArray(images)
    ? images
        .filter((img) => img && typeof img.data === 'string' && typeof img.mimeType === 'string' && img.mimeType.startsWith('image/'))
        .map((img) => ({
          type: 'image' as const,
          data: img.data.replace(/^data:[^;]+;base64,/, ''),
          mimeType: img.mimeType,
        }))
        .filter((img) => img.data.length > 0)
    : [];
  try {
    const payload =
      piImages.length > 0
        ? {
            id: `steer_${Date.now()}`,
            type: 'prompt',
            streamingBehavior: 'steer',
            message: message || '请查看我附带的截图并继续处理。',
            images: piImages,
          }
        : {
            id: `steer_${Date.now()}`,
            type: 'steer',
            message,
          };
    entry.child.stdin.write(JSON.stringify(payload) + '\n');
    entry.lastActiveAt = Date.now();
    return true;
  } catch {
    return false;
  }
}

export function abortPiSession(sessionId: string): boolean {
  const entry = pool.get(sessionId);
  if (!entry || !entry.busy || entry.child.killed || entry.child.exitCode !== null) {
    return false;
  }
  try {
    entry.child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n');
    entry.lastActiveAt = Date.now();
    return true;
  } catch {
    return false;
  }
}

export function destroyPiSession(sessionId: string): boolean {
  const entry = pool.get(sessionId);
  if (!entry) return false;
  killEntry(entry);
  return true;
}

export function listPiPoolEntries(): PiPoolEntryInfo[] {
  const out: PiPoolEntryInfo[] = [];
  for (const entry of pool.values()) {
    out.push({
      sessionId: entry.sessionId,
      pid: entry.child.pid,
      cwd: entry.cwd,
      model: entry.model,
      busy: entry.busy,
      turnsServed: entry.turnsServed,
      lastActiveAt: entry.lastActiveAt,
    });
  }
  return out;
}

export function shutdownPiPool(): void {
  for (const entry of Array.from(pool.values())) {
    killEntry(entry);
  }
}
