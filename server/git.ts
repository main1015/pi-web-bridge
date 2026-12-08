import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WORKSPACE_ROOT, resolveSafePath } from './workspace.ts';
import type {
  GitCommitDetail,
  GitCommitSummary,
  GitDiffFileEntry,
  GitStatusSnapshot,
} from '../src/types/pi.ts';

const MAX_DIFF_BYTES = 500_000;

function runGit(
  args: string[],
  cwd: string = WORKSPACE_ROOT,
  timeoutMs = 8000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C.UTF-8' },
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
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 3_000_000) {
        stdout += d.toString('utf8');
      }
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 200_000) {
        stderr += d.toString('utf8');
      }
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

async function isGitRepo(cwd: string = WORKSPACE_ROOT): Promise<boolean> {
  const res = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, 3000);
  return res.code === 0 && res.stdout.trim() === 'true';
}

function validateCommitHash(hash: string): string {
  const clean = hash.trim();
  if (!/^[0-9a-f]{4,40}$/i.test(clean)) {
    throw new Error('无效的 Git 提交哈希');
  }
  return clean;
}

function normalizeStatusChar(ch: string): GitDiffFileEntry['status'] {
  const upper = ch.trim().toUpperCase();
  if (upper.startsWith('A')) return 'added';
  if (upper.startsWith('D')) return 'deleted';
  if (upper.startsWith('R')) return 'renamed';
  if (upper === '?') return 'untracked';
  return 'modified';
}

function normalizeRelativeRepoPath(relPath: string): string {
  const cleaned = relPath.trim().replace(/^\.\/+/, '');
  resolveSafePath(cleaned || '.');
  return cleaned;
}

async function getGitRepoPrefix(cwd: string = WORKSPACE_ROOT): Promise<string> {
  const prefixRes = await runGit(['rev-parse', '--show-prefix'], cwd, 3000);
  if (prefixRes.code !== 0) return '';
  return prefixRes.stdout.trim();
}

function toWorkspaceRelative(repoRelPath: string, prefix: string): string {
  if (!prefix) return repoRelPath;
  if (repoRelPath.startsWith(prefix)) {
    return repoRelPath.slice(prefix.length);
  }
  return repoRelPath;
}

function parseNumstatOutput(
  stdout: string
): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const rawPath = parts.slice(2).join('\t').trim();
    // Handle rename notation in numstat like "dir/{a => b}.ts" or "a => b"
    const arrowIdx = rawPath.indexOf(' => ');
    let resolvedPath = rawPath;
    if (arrowIdx !== -1) {
      const braceMatch = /^(.*)\{([^}]*) => ([^}]*)\}(.*)$/.exec(rawPath);
      if (braceMatch) {
        resolvedPath = `${braceMatch[1]}${braceMatch[3]}${braceMatch[4]}`.replace(/\/+/g, '/');
      } else {
        resolvedPath = rawPath.slice(arrowIdx + 4).trim();
      }
    }
    const prev = stats.get(resolvedPath);
    if (prev) {
      stats.set(resolvedPath, { additions: prev.additions + add, deletions: prev.deletions + del });
    } else {
      stats.set(resolvedPath, { additions: add, deletions: del });
    }
  }
  return stats;
}

function countTextLines(absPath: string): number {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_DIFF_BYTES) return 0;
    const content = fs.readFileSync(absPath, 'utf8');
    if (content.includes('\u0000')) return 0;
    if (!content) return 0;
    return content.split('\n').length;
  } catch {
    return 0;
  }
}

export async function getGitStatus(): Promise<GitStatusSnapshot> {
  const ok = await isGitRepo();
  if (!ok) {
    return {
      isGitRepo: false,
      workspaceRoot: WORKSPACE_ROOT,
      workingChanges: [],
    };
  }

  const [branchRes, headRes, statusRes, unstagedNumRes, stagedNumRes] = await Promise.all([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(['rev-parse', '--short', 'HEAD']),
    runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '.']),
    runGit(['diff', '--numstat', '--relative']),
    runGit(['diff', '--cached', '--numstat', '--relative']),
  ]);

  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : undefined;
  const headHash = headRes.code === 0 ? headRes.stdout.trim() : undefined;

  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const abRes = await runGit(['rev-list', '--left-right', '--count', '@{u}...HEAD']);
  if (abRes.code === 0) {
    const [bStr, aStr] = abRes.stdout.trim().split(/\s+/);
    behind = Number.parseInt(bStr ?? '0', 10) || 0;
    ahead = Number.parseInt(aStr ?? '0', 10) || 0;
    const upRes = await runGit(['rev-parse', '--abbrev-ref', '@{u}']);
    if (upRes.code === 0) upstream = upRes.stdout.trim();
  }

  const unstagedStats = parseNumstatOutput(unstagedNumRes.stdout);
  const stagedStats = parseNumstatOutput(stagedNumRes.stdout);

  const changesByPath = new Map<string, GitDiffFileEntry>();
  const rawTokens = statusRes.stdout.split('\u0000');
  const prefix = await getGitRepoPrefix();

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const rawRel = token.slice(3);
    const relPath = toWorkspaceRelative(rawRel, prefix);

    let oldPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origRaw = rawTokens[++i];
      if (origRaw) {
        oldPath = toWorkspaceRelative(origRaw, prefix);
      }
    }

    const isUntracked = x === '?' && y === '?';
    const isStaged = !isUntracked && x !== ' ' && x !== '?';
    const statusChar = isUntracked ? '?' : y !== ' ' ? y : x;
    const status = normalizeStatusChar(statusChar);

    const uStat = unstagedStats.get(relPath);
    const sStat = stagedStats.get(relPath);
    let additions = (uStat?.additions ?? 0) + (sStat?.additions ?? 0);
    let deletions = (uStat?.deletions ?? 0) + (sStat?.deletions ?? 0);

    if (isUntracked && additions === 0) {
      try {
        additions = countTextLines(resolveSafePath(relPath));
      } catch {
        // ignore
      }
    }

    changesByPath.set(relPath, {
      path: relPath,
      oldPath,
      status,
      additions,
      deletions,
      staged: isStaged,
    });
  }

  return {
    isGitRepo: true,
    workspaceRoot: WORKSPACE_ROOT,
    branch,
    headHash,
    upstream,
    ahead,
    behind,
    workingChanges: Array.from(changesByPath.values()),
  };
}

export async function listGitCommits(options?: {
  limit?: number;
  skip?: number;
  filePath?: string;
  search?: string;
}): Promise<{
  isGitRepo: boolean;
  branch?: string;
  commits: GitCommitSummary[];
  hasMore: boolean;
}> {
  const ok = await isGitRepo();
  if (!ok) {
    return { isGitRepo: false, commits: [], hasMore: false };
  }

  const limit = Math.min(Math.max(1, options?.limit ?? 40), 100);
  const skip = Math.max(0, options?.skip ?? 0);
  const filePath = options?.filePath ? normalizeRelativeRepoPath(options.filePath) : undefined;
  const search = options?.search?.trim() || undefined;

  const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : undefined;

  const args = [
    'log',
    `--max-count=${limit + 1}`,
    `--skip=${skip}`,
    '--date=unix',
  ];

  if (filePath) {
    args.push('--follow', '--numstat', '--raw');
  }
  if (search) {
    args.push('--regexp-ignore-case', `--grep=${search}`);
  }

  // Use unique record/field delimiters that never appear inside normal text
  args.push('--format=%x1e%H%x00%h%x00%an%x00%ae%x00%at%x00%D%x00%s%x1f');

  if (filePath) {
    args.push('--', filePath);
  } else {
    args.push('--', '.');
  }

  const logRes = await runGit(args, WORKSPACE_ROOT, 10_000);
  if (logRes.code !== 0) {
    // Empty repo with no HEAD commits yet
    if (/does not have any commits yet|unknown revision|bad default revision/i.test(logRes.stderr)) {
      return { isGitRepo: true, branch, commits: [], hasMore: false };
    }
    return { isGitRepo: true, branch, commits: [], hasMore: false };
  }

  const records = logRes.stdout
    .split('\u001e')
    .map((r) => r.trim())
    .filter(Boolean);

  const hasMore = records.length > limit;
  const sliced = records.slice(0, limit);
  const prefix = filePath ? await getGitRepoPrefix() : '';
  const commits: GitCommitSummary[] = [];

  for (const rec of sliced) {
    const [headerPart, tailPart = ''] = rec.split('\u001f');
    const fields = headerPart.split('\u0000');
    if (fields.length < 7) continue;

    const hash = fields[0].trim();
    const shortHash = fields[1].trim();
    const authorName = fields[2].trim();
    const authorEmail = fields[3].trim();
    const timestamp = (Number.parseInt(fields[4].trim(), 10) || 0) * 1000;
    const refsRaw = fields[5].trim();
    const refs = refsRaw
      ? refsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const subject = fields[6].trim();

    let additions: number | undefined;
    let deletions: number | undefined;
    let fileStatus: GitDiffFileEntry['status'] | undefined;
    let filePathAtCommit: string | undefined;
    let oldFilePathAtCommit: string | undefined;

    if (filePath && tailPart.trim()) {
      for (const line of tailPart.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        if (t.startsWith(':')) {
          const cols = t.split('\t');
          const statusToken = cols[0]?.split(/\s+/).pop() ?? '';
          if (statusToken) {
            fileStatus = normalizeStatusChar(statusToken);
            if ((statusToken.startsWith('R') || statusToken.startsWith('C')) && cols.length >= 3) {
              oldFilePathAtCommit = toWorkspaceRelative(cols[1].trim(), prefix);
              filePathAtCommit = toWorkspaceRelative(cols[2].trim(), prefix);
            } else if (cols.length >= 2) {
              filePathAtCommit = toWorkspaceRelative(cols[1].trim(), prefix);
            }
          }
          continue;
        }
        const cols = t.split('\t');
        if (cols.length >= 3 && /^\d+$|^-$/.test(cols[0]) && /^\d+$|^-$/.test(cols[1])) {
          additions = cols[0] === '-' ? 0 : Number.parseInt(cols[0], 10) || 0;
          deletions = cols[1] === '-' ? 0 : Number.parseInt(cols[1], 10) || 0;
        }
      }
    }

    commits.push({
      hash,
      shortHash,
      authorName,
      authorEmail,
      timestamp,
      refs,
      subject,
      additions,
      deletions,
      fileStatus,
      filePathAtCommit,
      oldFilePathAtCommit,
    });
  }

  return { isGitRepo: true, branch, commits, hasMore };
}

export async function getGitCommitDetail(rawHash: string): Promise<GitCommitDetail> {
  const hash = validateCommitHash(rawHash);
  const ok = await isGitRepo();
  if (!ok) {
    throw new Error('当前工作区不是 Git 仓库');
  }

  const [metaRes, nameStatusRes, numstatRes, prefix] = await Promise.all([
    runGit([
      'show',
      '--no-patch',
      '--format=%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%D%x00%s%x00%b',
      hash,
    ]),
    runGit(['diff-tree', '--no-commit-id', '-r', '--root', '-M', '--name-status', '-z', hash]),
    runGit(['diff-tree', '--no-commit-id', '-r', '--root', '-M', '--numstat', hash]),
    getGitRepoPrefix(),
  ]);

  if (metaRes.code !== 0 || !metaRes.stdout.trim()) {
    throw new Error(metaRes.stderr.trim() || `未找到提交 ${hash}`);
  }

  const parts = metaRes.stdout.split('\u0000');
  const fullHash = (parts[0] ?? hash).trim();
  const shortHash = (parts[1] ?? fullHash.slice(0, 7)).trim();
  const parents = (parts[2] ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const authorName = (parts[3] ?? '').trim();
  const authorEmail = (parts[4] ?? '').trim();
  const timestamp = (Number.parseInt((parts[5] ?? '0').trim(), 10) || 0) * 1000;
  const refsRaw = (parts[6] ?? '').trim();
  const refs = refsRaw
    ? refsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const subject = (parts[7] ?? '').trim();
  const body = (parts.slice(8).join('\u0000') ?? '').trim();

  const numMap = parseNumstatOutput(numstatRes.stdout);
  const files: GitDiffFileEntry[] = [];

  const tokens = nameStatusRes.stdout.split('\u0000').filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i++) {
    const statusToken = tokens[i];
    if (!statusToken) continue;
    const status = normalizeStatusChar(statusToken);
    let oldPath: string | undefined;
    let repoRelPath: string;

    if (statusToken.startsWith('R') || statusToken.startsWith('C')) {
      oldPath = tokens[++i];
      repoRelPath = tokens[++i] ?? '';
    } else {
      repoRelPath = tokens[++i] ?? '';
    }
    if (!repoRelPath) continue;

    const relPath = toWorkspaceRelative(repoRelPath, prefix);
    const oldRelPath = oldPath ? toWorkspaceRelative(oldPath, prefix) : undefined;
    const stat = numMap.get(repoRelPath) ?? numMap.get(relPath);

    files.push({
      path: relPath,
      oldPath: oldRelPath,
      status,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
    });
  }

  return {
    hash: fullHash,
    shortHash,
    authorName,
    authorEmail,
    timestamp,
    refs,
    subject,
    body,
    parents,
    files,
  };
}

async function readGitBlob(revSpec: string): Promise<{ content: string; isBinary: boolean; exists: boolean }> {
  const res = await new Promise<{ code: number; buffer: Buffer }>((resolve) => {
    const child = spawn('git', ['show', revSpec], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ code: 124, buffer: Buffer.concat(chunks) });
    }, 6000);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (totalBytes < MAX_DIFF_BYTES + 1024) {
        chunks.push(chunk);
        totalBytes += chunk.length;
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: 1, buffer: Buffer.alloc(0) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, buffer: Buffer.concat(chunks) });
    });
  });

  if (res.code !== 0) {
    return { content: '', isBinary: false, exists: false };
  }
  if (res.buffer.includes(0)) {
    return { content: '[二进制文件，暂不支持文本 Diff 预览]', isBinary: true, exists: true };
  }
  const text =
    res.buffer.length > MAX_DIFF_BYTES
      ? res.buffer.subarray(0, MAX_DIFF_BYTES).toString('utf8') + '\n... [文件内容过长，已截断]'
      : res.buffer.toString('utf8');
  return { content: text, isBinary: false, exists: true };
}

function readDiskText(relPath: string): { content: string; isBinary: boolean; exists: boolean } {
  try {
    const abs = resolveSafePath(relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { content: '', isBinary: false, exists: false };
    }
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) {
      return { content: '[二进制文件，暂不支持文本 Diff 预览]', isBinary: true, exists: true };
    }
    const text =
      buf.length > MAX_DIFF_BYTES
        ? buf.subarray(0, MAX_DIFF_BYTES).toString('utf8') + '\n... [文件内容过长，已截断]'
        : buf.toString('utf8');
    return { content: text, isBinary: false, exists: true };
  } catch {
    return { content: '', isBinary: false, exists: false };
  }
}

export async function getGitDiffContent(options: {
  mode: 'working' | 'commit' | 'commit-vs-working';
  path: string;
  oldPath?: string;
  hash?: string;
  staged?: boolean;
}): Promise<{
  path: string;
  originalContent: string;
  modifiedContent: string;
  originalLabel: string;
  modifiedLabel: string;
  isBinary: boolean;
}> {
  const relPath = normalizeRelativeRepoPath(options.path);
  const oldRelPath = options.oldPath ? normalizeRelativeRepoPath(options.oldPath) : relPath;
  const prefix = await getGitRepoPrefix();
  const repoRelPath = prefix ? `${prefix}${relPath}` : relPath;
  const repoOldPath = prefix ? `${prefix}${oldRelPath}` : oldRelPath;

  if (options.mode === 'working') {
    const baseBlob = await readGitBlob(`HEAD:${repoRelPath}`);
    const disk = readDiskText(relPath);
    const stagedBlob = options.staged ? await readGitBlob(`:${repoRelPath}`) : null;
    const mod = stagedBlob && stagedBlob.exists && !disk.exists ? stagedBlob : disk;
    return {
      path: relPath,
      originalContent: baseBlob.content,
      modifiedContent: mod.content,
      originalLabel: baseBlob.exists ? 'HEAD' : '空 (未追踪)',
      modifiedLabel: options.staged ? '工作区 / 暂存区' : '当前工作区',
      isBinary: baseBlob.isBinary || mod.isBinary,
    };
  }

  const hash = validateCommitHash(options.hash || '');
  const shortHash = hash.slice(0, 7);

  if (options.mode === 'commit-vs-working') {
    const commitBlob = await readGitBlob(`${hash}:${repoRelPath}`);
    const disk = readDiskText(relPath);
    return {
      path: relPath,
      originalContent: commitBlob.content,
      modifiedContent: disk.content,
      originalLabel: `提交 ${shortHash}`,
      modifiedLabel: '当前工作区',
      isBinary: commitBlob.isBinary || disk.isBinary,
    };
  }

  // mode === 'commit': parent vs hash
  const parentCheck = await runGit(['rev-parse', '--verify', `${hash}^`]);
  const hasParent = parentCheck.code === 0;
  const beforeBlob = hasParent
    ? await readGitBlob(`${hash}^:${repoOldPath}`)
    : { content: '', isBinary: false, exists: false };
  const afterBlob = await readGitBlob(`${hash}:${repoRelPath}`);

  return {
    path: relPath,
    originalContent: beforeBlob.content,
    modifiedContent: afterBlob.content,
    originalLabel: hasParent
      ? oldRelPath !== relPath
        ? `${shortHash}^ (${oldRelPath})`
        : `${shortHash}^`
      : '初始空树',
    modifiedLabel: shortHash,
    isBinary: beforeBlob.isBinary || afterBlob.isBinary,
  };
}
