import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WORKSPACE_ROOT, computeDiff, resolveSafePath } from './workspace.ts';
import type { CheckpointFileDiff, CheckpointRecord } from '../src/types/pi.ts';

interface InternalCheckpoint {
  record: CheckpointRecord;
  workspaceRoot: string;
  beforeTreeSha?: string;
  beforeSnapshot?: Map<string, string>;
}

const MAX_CHECKPOINTS = 40;
const MAX_SNAPSHOT_FILES = 450;
const MAX_FILE_BYTES = 400_000;
const IGNORED_SNAPSHOT_DIRS = new Set([
  'node_modules',
  '.git',
  '.pi',
  '.pi-knowledge',
  '.pi-cache',
  '.aistudio',
  'dist',
  '.next',
  '__pycache__',
  '.venv',
  '.turbo',
  'target',
  'models',
  'checkpoints',
]);

const checkpoints = new Map<string, InternalCheckpoint>();

function pruneCheckpoints(): void {
  if (checkpoints.size <= MAX_CHECKPOINTS) return;
  const oldestKey = checkpoints.keys().next().value;
  if (oldestKey) checkpoints.delete(oldestKey);
}

function runGit(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ code: 124, stdout, stderr: stderr || 'git timed out' });
    }, 6000);

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 1_500_000) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 100_000) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function isGitRepository(cwd: string): Promise<boolean> {
  const res = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  return res.code === 0 && res.stdout.trim() === 'true';
}

async function captureGitTreeSha(cwd: string): Promise<string | undefined> {
  const tmpIdx = path.join(
    os.tmpdir(),
    `pi-idx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  );
  try {
    const env = { GIT_INDEX_FILE: tmpIdx };
    const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], cwd);
    if (headCheck.code === 0) {
      await runGit(['read-tree', 'HEAD'], cwd, env);
    }
    const addRes = await runGit(['add', '-A'], cwd, env);
    if (addRes.code !== 0) return undefined;
    const treeRes = await runGit(['write-tree'], cwd, env);
    if (treeRes.code !== 0) return undefined;
    const sha = treeRes.stdout.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
  } finally {
    try {
      if (fs.existsSync(tmpIdx)) fs.unlinkSync(tmpIdx);
    } catch {
      // ignore
    }
  }
}

function captureDirectorySnapshot(rootDir: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  const queue: string[] = [rootDir];
  let head = 0;

  while (head < queue.length && snapshot.size < MAX_SNAPSHOT_FILES) {
    const current = queue[head++];
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (IGNORED_SNAPSHOT_DIRS.has(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > MAX_FILE_BYTES) continue;
          const content = fs.readFileSync(fullPath, 'utf8');
          if (content.includes('\u0000')) continue;
          const rel = path.relative(rootDir, fullPath);
          snapshot.set(rel, content);
          if (snapshot.size >= MAX_SNAPSHOT_FILES) break;
        } catch {
          // ignore unreadable files
        }
      }
    }
  }
  return snapshot;
}

function countDiffStats(before: string, after: string): { additions: number; deletions: number } {
  if (!before && after) return { additions: after.split('\n').length, deletions: 0 };
  if (before && !after) return { additions: 0, deletions: before.split('\n').length };
  const diff = computeDiff(before, after);
  let additions = 0;
  let deletions = 0;
  for (const line of diff) {
    if (line.type === 'add') additions++;
    else if (line.type === 'remove') deletions++;
  }
  return { additions, deletions };
}

export async function createCheckpoint(sessionId: string, label: string): Promise<string> {
  pruneCheckpoints();
  const id = `ckpt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const rootDir = WORKSPACE_ROOT;
  const hasGit = await isGitRepository(rootDir);

  if (hasGit) {
    const beforeTreeSha = await captureGitTreeSha(rootDir);
    if (beforeTreeSha) {
      checkpoints.set(id, {
        workspaceRoot: rootDir,
        beforeTreeSha,
        record: {
          id,
          sessionId,
          createdAt: Date.now(),
          kind: 'git',
          label,
          changedFiles: [],
        },
      });
      return id;
    }
  }

  const beforeSnapshot = captureDirectorySnapshot(rootDir);
  checkpoints.set(id, {
    workspaceRoot: rootDir,
    beforeSnapshot,
    record: {
      id,
      sessionId,
      createdAt: Date.now(),
      kind: 'snapshot',
      label,
      changedFiles: [],
    },
  });
  return id;
}

export async function finalizeCheckpoint(
  checkpointId: string,
  messageId?: string
): Promise<CheckpointRecord | null> {
  const entry = checkpoints.get(checkpointId);
  if (!entry) return null;
  if (messageId) entry.record.messageId = messageId;

  const changedFiles: CheckpointFileDiff[] = [];

  if (entry.record.kind === 'git' && entry.beforeTreeSha) {
    const afterTreeSha = await captureGitTreeSha(entry.workspaceRoot);
    if (!afterTreeSha || afterTreeSha === entry.beforeTreeSha) {
      checkpoints.delete(checkpointId);
      return null;
    }
    const diffRes = await runGit(
      ['diff-tree', '-r', '--name-status', '-z', entry.beforeTreeSha, afterTreeSha],
      entry.workspaceRoot
    );
    if (diffRes.code === 0 && diffRes.stdout) {
      const tokens = diffRes.stdout.split('\u0000').filter(Boolean);
      for (let i = 0; i + 1 < tokens.length && changedFiles.length < 30; i += 2) {
        const statusFlag = tokens[i][0];
        const relPath = tokens[i + 1];
        const status: CheckpointFileDiff['status'] =
          statusFlag === 'A' ? 'added' : statusFlag === 'D' ? 'deleted' : 'modified';

        let beforeContent = '';
        let afterContent = '';

        if (status !== 'added') {
          const b = await runGit(
            ['show', `${entry.beforeTreeSha}:${relPath}`],
            entry.workspaceRoot
          );
          if (b.code === 0 && b.stdout.length <= MAX_FILE_BYTES) beforeContent = b.stdout;
        }
        if (status !== 'deleted') {
          const a = await runGit(['show', `${afterTreeSha}:${relPath}`], entry.workspaceRoot);
          if (a.code === 0 && a.stdout.length <= MAX_FILE_BYTES) afterContent = a.stdout;
        }

        const stats = countDiffStats(beforeContent, afterContent);
        changedFiles.push({
          path: relPath,
          status,
          beforeContent,
          afterContent,
          additions: stats.additions,
          deletions: stats.deletions,
        });
      }
    }
  } else if (entry.beforeSnapshot) {
    const afterSnapshot = captureDirectorySnapshot(entry.workspaceRoot);
    const allPaths = new Set<string>([
      ...entry.beforeSnapshot.keys(),
      ...afterSnapshot.keys(),
    ]);
    for (const relPath of allPaths) {
      if (changedFiles.length >= 30) break;
      const before = entry.beforeSnapshot.get(relPath);
      const after = afterSnapshot.get(relPath);
      if (before === after) continue;

      if (before === undefined && after !== undefined) {
        const stats = countDiffStats('', after);
        changedFiles.push({
          path: relPath,
          status: 'added',
          beforeContent: '',
          afterContent: after,
          additions: stats.additions,
          deletions: 0,
        });
      } else if (before !== undefined && after === undefined) {
        const stats = countDiffStats(before, '');
        changedFiles.push({
          path: relPath,
          status: 'deleted',
          beforeContent: before,
          afterContent: '',
          additions: 0,
          deletions: stats.deletions,
        });
      } else if (before !== undefined && after !== undefined) {
        const stats = countDiffStats(before, after);
        changedFiles.push({
          path: relPath,
          status: 'modified',
          beforeContent: before,
          afterContent: after,
          additions: stats.additions,
          deletions: stats.deletions,
        });
      }
    }
  }

  if (changedFiles.length === 0) {
    checkpoints.delete(checkpointId);
    return null;
  }

  entry.record.changedFiles = changedFiles;
  return entry.record;
}

export function listCheckpoints(sessionId?: string): CheckpointRecord[] {
  const list: CheckpointRecord[] = [];
  for (const entry of checkpoints.values()) {
    if (!sessionId || entry.record.sessionId === sessionId) {
      list.push(entry.record);
    }
  }
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

export function rollbackCheckpoint(
  checkpointId: string,
  targetPath?: string
): { ok: boolean; restoredPaths: string[]; checkpoint: CheckpointRecord } {
  const entry = checkpoints.get(checkpointId);
  if (!entry) {
    throw new Error('找不到对应的检查点快照，可能已过期。');
  }
  if (path.resolve(entry.workspaceRoot) !== path.resolve(WORKSPACE_ROOT)) {
    throw new Error('当前工作区已切换，无法跨工作区回滚该检查点。');
  }

  const targets = targetPath
    ? entry.record.changedFiles.filter((f) => f.path === targetPath)
    : entry.record.changedFiles;

  if (targets.length === 0) {
    throw new Error('检查点中没有匹配的变更文件。');
  }

  const restoredPaths: string[] = [];
  for (const fileDiff of targets) {
    const abs = resolveSafePath(fileDiff.path);
    if (fileDiff.status === 'added') {
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, fileDiff.beforeContent, 'utf8');
    }
    restoredPaths.push(fileDiff.path);
  }

  if (!targetPath) {
    entry.record.rolledBack = true;
  }

  return {
    ok: true,
    restoredPaths,
    checkpoint: entry.record,
  };
}
