import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WORKSPACE_ROOT, resolveSafePath } from './workspace.ts';
import type { StorageStatusSnapshot } from '../src/types/pi.ts';
import {
  buildFreshWorkspaceDirectorySnapshot,
  getActiveIgnoreDirs,
  getActiveStorageConfig,
  getCachedFileKnowledge,
  getStorageStatusSnapshot,
  invalidateCachedFiles,
  upsertCachedOutline,
} from './knowledgeStore.ts';

export interface SymbolOutlineItem {
  kind: 'class' | 'function' | 'method' | 'route' | 'interface' | 'type' | 'section' | 'const';
  name: string;
  signature: string;
  startLine: number;
  endLine: number;
  doc?: string;
}

export interface FileOutline {
  path: string;
  language: string;
  totalLines: number;
  importsPreview?: string;
  symbols: SymbolOutlineItem[];
  rendered: string;
}

export interface RagFileMatch {
  path: string;
  score: number;
  matchedLines: Array<{ line: number; preview: string }>;
  outline: FileOutline;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.pi-sessions',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  'models',
  'checkpoints',
  'output',
  'outputs',
  'input',
  'custom_nodes',
]);

const CODE_PROGRAM_EXTENSIONS = new Set([
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.cc',
  '.h',
  '.hpp',
  '.sh',
  '.sql',
]);

const CODE_EXTENSIONS = new Set([
  ...CODE_PROGRAM_EXTENSIONS,
  '.md',
  '.json',
  '.yaml',
  '.yml',
]);

export function isCodeProgramFile(relPath: string): boolean {
  return CODE_PROGRAM_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

const PYTHON_AST_SCRIPT = `
import ast, json, sys
src = sys.stdin.read()
lines = src.splitlines()
total = len(lines)
try:
    tree = ast.parse(src)
except Exception as e:
    print(json.dumps({"error": str(e), "totalLines": total}))
    sys.exit(0)

imports = []
symbols = []

def fmt_args(args):
    parts = []
    pos = [a.arg for a in getattr(args, "posonlyargs", [])] + [a.arg for a in args.args]
    parts.extend(pos)
    if args.vararg:
        parts.append("*" + args.vararg.arg)
    for kw in args.kwonlyargs:
        parts.append(kw.arg)
    if args.kwarg:
        parts.append("**" + args.kwarg.arg)
    sig = ", ".join(parts)
    return sig[:90] + ("..." if len(sig) > 90 else "")

def first_doc(node):
    doc = ast.get_docstring(node, clean=True)
    if not doc:
        return None
    line = doc.strip().splitlines()[0].strip()
    return line[:80]

for node in tree.body:
    if isinstance(node, ast.Import):
        for alias in node.names:
            imports.append(alias.name)
    elif isinstance(node, ast.ImportFrom):
        mod = node.module or ""
        names = [a.name for a in node.names[:4]]
        imports.append(f"{mod}({','.join(names)})" if mod else ",".join(names))
    elif isinstance(node, ast.ClassDef):
        bases = [ast.unparse(b) for b in node.bases] if hasattr(ast, "unparse") else []
        base_str = f"({', '.join(bases)})" if bases else ""
        symbols.append({
            "kind": "class",
            "name": node.name,
            "signature": f"class {node.name}{base_str}",
            "startLine": node.lineno,
            "endLine": getattr(node, "end_lineno", node.lineno),
            "doc": first_doc(node),
        })
        for child in node.body:
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                prefix = "async def " if isinstance(child, ast.AsyncFunctionDef) else "def "
                symbols.append({
                    "kind": "method",
                    "name": f"{node.name}.{child.name}",
                    "signature": f"  {prefix}{child.name}({fmt_args(child.args)})",
                    "startLine": child.lineno,
                    "endLine": getattr(child, "end_lineno", child.lineno),
                    "doc": first_doc(child),
                })
    elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        decs = []
        if hasattr(ast, "unparse"):
            for d in node.decorator_list[:2]:
                decs.append("@" + ast.unparse(d)[:60])
        is_route = any(any(k in d.lower() for k in ("route", "get(", "post(", "put(", "delete(", "websocket", "app.", "router.")) for d in decs)
        prefix = "async def " if isinstance(node, ast.AsyncFunctionDef) else "def "
        dec_prefix = (" ".join(decs) + " ") if decs else ""
        symbols.append({
            "kind": "route" if is_route else "function",
            "name": node.name,
            "signature": f"{dec_prefix}{prefix}{node.name}({fmt_args(node.args)})",
            "startLine": (node.decorator_list[0].lineno if node.decorator_list else node.lineno),
            "endLine": getattr(node, "end_lineno", node.lineno),
            "doc": first_doc(node),
        })
    elif isinstance(node, ast.If):
        try:
            cond = ast.unparse(node.test) if hasattr(ast, "unparse") else ""
            if "__main__" in cond:
                symbols.append({
                    "kind": "section",
                    "name": "__main__",
                    "signature": 'if __name__ == "__main__":',
                    "startLine": node.lineno,
                    "endLine": getattr(node, "end_lineno", node.lineno),
                })
        except Exception:
            pass
    elif isinstance(node, ast.Assign):
        for t in node.targets:
            if isinstance(t, ast.Name) and t.id.isupper() and len(symbols) < 80:
                symbols.append({
                    "kind": "const",
                    "name": t.id,
                    "signature": f"{t.id} = ...",
                    "startLine": node.lineno,
                    "endLine": getattr(node, "end_lineno", node.lineno),
                })

print(json.dumps({
    "totalLines": total,
    "imports": imports[:16],
    "symbols": symbols[:70],
}))
`;

let pythonChecked: boolean | null = null;

async function extractPythonAstWithPython3(
  content: string
): Promise<{ totalLines: number; imports: string[]; symbols: SymbolOutlineItem[] } | null> {
  if (pythonChecked === false) return null;

  return await new Promise((resolve) => {
    try {
      const child = spawn('python3', ['-c', PYTHON_AST_SCRIPT], {
        cwd: WORKSPACE_ROOT,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, 1200);

      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        pythonChecked = false;
        resolve(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 || !out.trim()) {
          resolve(null);
          return;
        }
        pythonChecked = true;
        try {
          const parsed = JSON.parse(out) as {
            error?: string;
            totalLines?: number;
            imports?: string[];
            symbols?: SymbolOutlineItem[];
          };
          if (parsed.error || !Array.isArray(parsed.symbols)) {
            resolve(null);
            return;
          }
          resolve({
            totalLines: parsed.totalLines ?? content.split('\n').length,
            imports: parsed.imports ?? [],
            symbols: parsed.symbols,
          });
        } catch {
          resolve(null);
        }
      });

      child.stdin.write(content);
      child.stdin.end();
    } catch {
      pythonChecked = false;
      resolve(null);
    }
  });
}

function extractPythonFallback(content: string): {
  totalLines: number;
  imports: string[];
  symbols: SymbolOutlineItem[];
} {
  const lines = content.split('\n');
  const imports: string[] = [];
  const rawSymbols: Array<SymbolOutlineItem & { indent: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (indent === 0 && (trimmed.startsWith('import ') || trimmed.startsWith('from '))) {
      imports.push(trimmed.slice(0, 60));
      continue;
    }

    const clsMatch = /^class\s+([A-Za-z_]\w*(?:\([^)]*\))?)\s*:/.exec(trimmed);
    if (clsMatch) {
      rawSymbols.push({
        kind: 'class',
        name: clsMatch[1].split('(')[0],
        signature: `class ${clsMatch[1]}`,
        startLine: i + 1,
        endLine: lines.length,
        indent,
      });
      continue;
    }

    const fnMatch = /^(async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)?/.exec(trimmed);
    if (fnMatch) {
      const dec = i > 0 && lines[i - 1].trim().startsWith('@') ? lines[i - 1].trim() + ' ' : '';
      const isRoute = /route|get\(|post\(|put\(|delete\(|app\.|router\./i.test(dec);
      rawSymbols.push({
        kind: isRoute ? 'route' : indent > 0 ? 'method' : 'function',
        name: fnMatch[2],
        signature: `${indent > 0 ? '  ' : ''}${dec}${fnMatch[1] ? 'async ' : ''}def ${fnMatch[2]}(${(fnMatch[3] || '').slice(0, 70)})`,
        startLine: dec ? i : i + 1,
        endLine: lines.length,
        indent,
      });
      continue;
    }

    if (indent === 0 && /^if\s+__name__\s*==\s*['"]__main__['"]\s*:/.test(trimmed)) {
      rawSymbols.push({
        kind: 'section',
        name: '__main__',
        signature: 'if __name__ == "__main__":',
        startLine: i + 1,
        endLine: lines.length,
        indent: 0,
      });
    }
  }

  for (let i = 0; i < rawSymbols.length; i++) {
    for (let j = i + 1; j < rawSymbols.length; j++) {
      if (rawSymbols[j].indent <= rawSymbols[i].indent) {
        rawSymbols[i].endLine = Math.max(rawSymbols[i].startLine, rawSymbols[j].startLine - 1);
        break;
      }
    }
  }

  return {
    totalLines: lines.length,
    imports: imports.slice(0, 14),
    symbols: rawSymbols.slice(0, 70).map(({ indent: _indent, ...s }) => s),
  };
}

function findBraceBlockEndLine(lines: string[], startIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;

    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j++;
        }
        continue;
      }

      if (!inSingle && !inDouble && !inTemplate) {
        if (ch === '/' && next === '/') break;
        if (ch === '/' && next === '*') {
          inBlockComment = true;
          j++;
          continue;
        }
      }

      if (ch === '\\') {
        j++;
        continue;
      }

      if (ch === "'" && !inDouble && !inTemplate) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && !inTemplate) {
        inDouble = !inDouble;
      } else if (ch === '`' && !inSingle && !inDouble) {
        inTemplate = !inTemplate;
      } else if (!inSingle && !inDouble && !inTemplate) {
        if (ch === '{') {
          depth++;
          seenOpen = true;
        } else if (ch === '}') {
          depth--;
          if (seenOpen && depth <= 0) {
            return i + 1;
          }
        }
      }
    }

    if (!seenOpen && i > startIdx + 2 && line.trim().endsWith(';')) {
      return i + 1;
    }
  }

  return Math.min(lines.length, startIdx + 40);
}

function extractTsJsOutlineSync(
  _filePath: string,
  content: string
): { totalLines: number; imports: string[]; symbols: SymbolOutlineItem[] } {
  const lines = content.split('\n');
  const imports: string[] = [];
  const symbols: SymbolOutlineItem[] = [];

  let activeClass: { name: string; endLine: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (activeClass && i + 1 > activeClass.endLine) {
      activeClass = null;
    }

    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }

    const impM = /^import\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/.exec(trimmed);
    if (impM) {
      imports.push(impM[1]);
      continue;
    }

    const clsM = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
    if (clsM) {
      const endLine = findBraceBlockEndLine(lines, i);
      symbols.push({
        kind: 'class',
        name: clsM[1],
        signature: `class ${clsM[1]}`,
        startLine: i + 1,
        endLine,
      });
      activeClass = { name: clsM[1], endLine };
      continue;
    }

    const fnM = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)/.exec(trimmed);
    if (fnM) {
      const endLine = findBraceBlockEndLine(lines, i);
      symbols.push({
        kind: 'function',
        name: fnM[1],
        signature: `function ${fnM[1]}(${fnM[2].slice(0, 75)})`,
        startLine: i + 1,
        endLine,
      });
      continue;
    }

    const ifaceM = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
    if (ifaceM) {
      const endLine = findBraceBlockEndLine(lines, i);
      symbols.push({
        kind: 'interface',
        name: ifaceM[1],
        signature: `interface ${ifaceM[1]}`,
        startLine: i + 1,
        endLine,
      });
      continue;
    }

    const typeM = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/.exec(trimmed);
    if (typeM) {
      const endLine = trimmed.includes('{') ? findBraceBlockEndLine(lines, i) : i + 1;
      symbols.push({
        kind: 'type',
        name: typeM[1],
        signature: `type ${typeM[1]}`,
        startLine: i + 1,
        endLine,
      });
      continue;
    }

    const arrowM = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?::[^=]+)?=>/.exec(trimmed);
    if (arrowM) {
      const endLine = findBraceBlockEndLine(lines, i);
      symbols.push({
        kind: 'function',
        name: arrowM[1],
        signature: `const ${arrowM[1]} = (${arrowM[2].slice(0, 65)}) => ...`,
        startLine: i + 1,
        endLine,
      });
      continue;
    }

    const routeM = /^((?:app|router)\.(?:get|post|put|patch|delete|use))\s*\(\s*(['"`][^'"`]+['"`])?/.exec(trimmed);
    if (routeM) {
      const endLine = findBraceBlockEndLine(lines, i);
      symbols.push({
        kind: 'route',
        name: routeM[1],
        signature: trimmed.slice(0, 85),
        startLine: i + 1,
        endLine,
      });
      continue;
    }

    if (activeClass && i + 1 > 1) {
      const indent = line.length - line.trimStart().length;
      if (indent >= 2) {
        const methodM = /^(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*(?::[^{]+)?\{/.exec(trimmed);
        if (methodM && !['if', 'for', 'while', 'switch', 'catch'].includes(methodM[1])) {
          const endLine = findBraceBlockEndLine(lines, i);
          symbols.push({
            kind: 'method',
            name: `${activeClass.name}.${methodM[1]}`,
            signature: `  ${methodM[1]}(${methodM[2].slice(0, 65)})`,
            startLine: i + 1,
            endLine,
          });
        }
      }
    }
  }

  return {
    totalLines: lines.length,
    imports: imports.slice(0, 16),
    symbols: symbols.slice(0, 70),
  };
}

function extractGenericOutline(
  ext: string,
  content: string
): { totalLines: number; imports: string[]; symbols: SymbolOutlineItem[] } {
  const lines = content.split('\n');
  const symbols: SymbolOutlineItem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (ext === '.md' && /^#{1,3}\s+/.test(trimmed)) {
      symbols.push({
        kind: 'section',
        name: trimmed.replace(/^#+\s+/, ''),
        signature: trimmed.slice(0, 80),
        startLine: i + 1,
        endLine: Math.min(lines.length, i + 30),
      });
    } else if (ext === '.json') {
      const keyM = /^"([A-Za-z0-9_.-]+)"\s*:/.exec(trimmed);
      if (keyM && lines[i].startsWith('  "')) {
        symbols.push({
          kind: 'const',
          name: keyM[1],
          signature: `"${keyM[1]}": ...`,
          startLine: i + 1,
          endLine: i + 1,
        });
      }
    } else {
      const m = /^(?:func|fn|def|class|struct|impl|interface|type)\s+([A-Za-z_]\w*)/.exec(trimmed);
      if (m) {
        symbols.push({
          kind: 'function',
          name: m[1],
          signature: trimmed.slice(0, 80),
          startLine: i + 1,
          endLine: Math.min(lines.length, i + 40),
        });
      }
    }
  }

  return { totalLines: lines.length, imports: [], symbols: symbols.slice(0, 50) };
}

function renderOutlineText(
  relPath: string,
  totalLines: number,
  imports: string[],
  symbols: SymbolOutlineItem[]
): string {
  const header = `File: ${relPath} (${totalLines} lines)`;
  const impLine = imports.length > 0 ? `Imports: ${imports.join(', ')}` : '';
  if (symbols.length === 0) {
    return [header, impLine, 'Symbols: (no top-level symbols detected)'].filter(Boolean).join('\n');
  }
  const symLines = symbols.map((s) => {
    const range = s.endLine > s.startLine ? `L${s.startLine}-${s.endLine}` : `L${s.startLine}`;
    const doc = s.doc ? `  # ${s.doc}` : '';
    return `  [${range}] ${s.signature}${doc}`;
  });
  return [header, impLine, 'AST Outline:', ...symLines].filter(Boolean).join('\n');
}

export function extractFileOutlineSync(relPath: string, bypassCache = false): FileOutline {
  if (!bypassCache) {
    const cached = getCachedFileKnowledge(relPath, { trackMetrics: false });
    if (cached.hit && cached.entry?.outline) {
      return cached.entry.outline as FileOutline;
    }
  }

  const fullPath = resolveSafePath(relPath);
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${relPath}`);
  }
  const ext = path.extname(relPath).toLowerCase();
  const raw =
    stat.size > 512 * 1024
      ? fs.readFileSync(fullPath, 'utf8').slice(0, 512 * 1024)
      : fs.readFileSync(fullPath, 'utf8');

  let parsed: { totalLines: number; imports: string[]; symbols: SymbolOutlineItem[] };
  let language = ext.replace(/^\./, '') || 'text';

  if (ext === '.py') {
    language = 'python';
    parsed = extractPythonFallback(raw);
  } else if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    language = ext.includes('ts') ? 'typescript' : 'javascript';
    parsed = extractTsJsOutlineSync(relPath, raw);
  } else {
    parsed = extractGenericOutline(ext, raw);
  }

  const outline: FileOutline = {
    path: relPath,
    language,
    totalLines: parsed.totalLines,
    importsPreview: parsed.imports.length > 0 ? parsed.imports.join(', ') : undefined,
    symbols: parsed.symbols,
    rendered: renderOutlineText(relPath, parsed.totalLines, parsed.imports, parsed.symbols),
  };
  upsertCachedOutline(relPath, outline, raw);
  return outline;
}

export async function extractFileOutline(
  relPath: string,
  bypassCache = false
): Promise<FileOutline> {
  if (!bypassCache) {
    const cached = getCachedFileKnowledge(relPath, { trackMetrics: true });
    if (cached.hit && cached.entry?.outline) {
      return cached.entry.outline as FileOutline;
    }
  }

  const fullPath = resolveSafePath(relPath);
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${relPath}`);
  }
  const ext = path.extname(relPath).toLowerCase();
  const raw =
    stat.size > 512 * 1024
      ? fs.readFileSync(fullPath, 'utf8').slice(0, 512 * 1024)
      : fs.readFileSync(fullPath, 'utf8');

  let parsed: { totalLines: number; imports: string[]; symbols: SymbolOutlineItem[] };
  let language = ext.replace(/^\./, '') || 'text';

  if (ext === '.py') {
    language = 'python';
    parsed = (await extractPythonAstWithPython3(raw)) ?? extractPythonFallback(raw);
  } else if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    language = ext.includes('ts') ? 'typescript' : 'javascript';
    parsed = extractTsJsOutlineSync(relPath, raw);
  } else {
    parsed = extractGenericOutline(ext, raw);
  }

  const outline: FileOutline = {
    path: relPath,
    language,
    totalLines: parsed.totalLines,
    importsPreview: parsed.imports.length > 0 ? parsed.imports.join(', ') : undefined,
    symbols: parsed.symbols,
    rendered: renderOutlineText(relPath, parsed.totalLines, parsed.imports, parsed.symbols),
  };
  upsertCachedOutline(relPath, outline, raw);
  return outline;
}

function buildSearchTerms(query: string): string[] {
  const terms = new Set<string>();
  const asciiWords = query.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
  for (const w of asciiWords) {
    terms.add(w);
  }
  // Domain expansion for Chinese software engineering queries
  if (/web|服务|接口|路由|http|api/i.test(query)) {
    for (const t of ['server', 'route', 'routes', 'app', 'api', 'http', 'fastapi', 'aiohttp', 'flask', 'endpoint', 'port', 'post', 'get']) {
      terms.add(t);
    }
  }
  if (/测试|单测|test/i.test(query)) {
    for (const t of ['test', 'spec', 'assert', 'pytest', 'unittest']) {
      terms.add(t);
    }
  }
  if (/配置|模型|参数|config/i.test(query)) {
    for (const t of ['config', 'model', 'args', 'settings', 'parse']) {
      terms.add(t);
    }
  }
  // CJK segments
  const cjk = query.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const w of cjk) {
    terms.add(w);
  }
  return Array.from(terms).slice(0, 24);
}

function collectCandidateCodeFiles(maxFiles = 350): string[] {
  const { config } = getActiveStorageConfig(WORKSPACE_ROOT);
  const dynamicSkip = getActiveIgnoreDirs(WORKSPACE_ROOT);
  const maxFileBytes = config.limits.maxFileSizeKb * 1024;
  const effectiveMax = Math.min(maxFiles, config.limits.maxFiles);

  const results: string[] = [];
  const queue: string[] = [WORKSPACE_ROOT];

  while (queue.length > 0 && results.length < effectiveMax) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // Check files in this directory first (BFS)
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext)) continue;
        const abs = path.join(dir, entry.name);
        try {
          if (fs.statSync(abs).size <= maxFileBytes) {
            results.push(path.relative(WORKSPACE_ROOT, abs));
            if (results.length >= effectiveMax) break;
          }
        } catch {
          // ignore
        }
      }
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name) || dynamicSkip.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        queue.push(path.join(dir, entry.name));
      }
    }
  }

  return results;
}

export async function rebuildWorkspaceKnowledgeIndex(
  targetRelPath?: string
): Promise<StorageStatusSnapshot> {
  if (targetRelPath) {
    invalidateCachedFiles([targetRelPath]);
    try {
      await extractFileOutline(targetRelPath, true);
    } catch {
      // ignore missing/invalid single target
    }
    return getStorageStatusSnapshot(WORKSPACE_ROOT);
  }

  buildFreshWorkspaceDirectorySnapshot(240);
  const candidates = collectCandidateCodeFiles(200);
  for (const relPath of candidates.slice(0, 60)) {
    try {
      await extractFileOutline(relPath, false);
    } catch {
      // ignore unreadable file
    }
  }
  return getStorageStatusSnapshot(WORKSPACE_ROOT);
}

export async function searchWorkspaceRag(
  query: string,
  excludePaths: string[] = [],
  maxResults = 3
): Promise<RagFileMatch[]> {
  const terms = buildSearchTerms(query);
  if (terms.length === 0) return [];

  const excludeSet = new Set(excludePaths);
  const candidates = collectCandidateCodeFiles(300).filter((p) => !excludeSet.has(p));
  const scored: Array<{ path: string; score: number; matchedLines: Array<{ line: number; preview: string }> }> = [];

  for (const relPath of candidates) {
    const lowerPath = relPath.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (lowerPath.includes(t)) score += 6;
    }

    const matchedLines: Array<{ line: number; preview: string }> = [];
    try {
      const content = fs.readFileSync(resolveSafePath(relPath), 'utf8');
      const lines = content.split('\n');
      const seenTerms = new Set<string>();
      for (let i = 0; i < lines.length; i++) {
        const lowerLine = lines[i].toLowerCase();
        let lineHits = 0;
        for (const t of terms) {
          if (lowerLine.includes(t)) {
            lineHits++;
            if (!seenTerms.has(t)) {
              seenTerms.add(t);
              score += 3;
            }
          }
        }
        if (lineHits > 0 && matchedLines.length < 4) {
          matchedLines.push({
            line: i + 1,
            preview: lines[i].trim().slice(0, 90),
          });
        }
      }
      score += Math.min(4, matchedLines.length);
    } catch {
      continue;
    }

    if (score >= 4) {
      scored.push({ path: relPath, score, matchedLines });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, maxResults);

  const out: RagFileMatch[] = [];
  for (const item of top) {
    try {
      const outline = await extractFileOutline(item.path);
      out.push({
        path: item.path,
        score: item.score,
        matchedLines: item.matchedLines,
        outline,
      });
    } catch {
      // ignore
    }
  }
  return out;
}

export function extractCompactProjectBrief(maxChars = 720): string {
  const parts: string[] = [];
  let remaining = maxChars;

  // 1. Check manifest for tech stack (1-2 lines)
  try {
    const pkgPath = resolveSafePath('package.json');
    if (fs.existsSync(pkgPath) && fs.statSync(pkgPath).isFile()) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        dependencies?: Record<string, string>;
        scripts?: Record<string, string>;
      };
      const deps = Object.keys(pkg.dependencies ?? {}).slice(0, 8).join(', ');
      const scripts = Object.keys(pkg.scripts ?? {}).slice(0, 5).join(', ');
      const line = `Stack(package.json ${pkg.name || ''}): deps=[${deps}] scripts=[${scripts}]`.trim();
      parts.push(line.slice(0, 180));
      remaining -= Math.min(remaining, line.length + 2);
    }
  } catch {
    // ignore
  }

  try {
    const pyProjPath = resolveSafePath('pyproject.toml');
    if (remaining > 120 && fs.existsSync(pyProjPath) && fs.statSync(pyProjPath).isFile()) {
      const raw = fs.readFileSync(pyProjPath, 'utf8').slice(0, 1500);
      const nameM = /^name\s*=\s*["']([^"']+)["']/m.exec(raw);
      const pyReq = /^requires-python\s*=\s*["']([^"']+)["']/m.exec(raw);
      const line = `Python(${nameM?.[1] || 'project'} ${pyReq?.[1] || ''})`.trim();
      parts.push(line);
      remaining -= line.length + 2;
    }
  } catch {
    // ignore
  }

  // 2. Extract headings + key rule bullets from AGENTS.md / CLAUDE.md / README.md
  const docCandidates = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', 'README.md'];
  for (const rel of docCandidates) {
    if (remaining < 140) break;
    try {
      const abs = resolveSafePath(rel);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const raw = fs.readFileSync(abs, 'utf8').slice(0, 16000);
      const lines = raw.split('\n');
      const distilled: string[] = [];
      let inCodeFence = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('```')) {
          inCodeFence = !inCodeFence;
          continue;
        }
        if (inCodeFence || !trimmed || trimmed.startsWith('![') || trimmed.startsWith('<')) continue;
        if (/^#{1,3}\s+/.test(trimmed) || /^[-*]\s+/.test(trimmed)) {
          distilled.push(trimmed.slice(0, 110));
        } else if (distilled.length < 4 && trimmed.length > 15 && !trimmed.startsWith('|')) {
          distilled.push(trimmed.slice(0, 110));
        }
        if (distilled.join('\n').length >= remaining - 30) break;
      }
      if (distilled.length > 0) {
        const block = `[${rel} digest]\n${distilled.join('\n')}`.slice(0, remaining);
        parts.push(block);
        remaining -= block.length + 2;
      }
      // One primary architectural doc is enough
      if (rel === 'AGENTS.md' || rel === 'CLAUDE.md') break;
    } catch {
      // ignore
    }
  }

  return parts.join('\n').slice(0, maxChars).trim();
}

