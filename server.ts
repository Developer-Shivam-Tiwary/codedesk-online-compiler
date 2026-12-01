import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import {
  getStorageModeInfo,
  isSafeId,
  isTursoConfigured,
  isValidLanguage,
  pingTurso,
  tursoCreateNode,
  tursoCreateProject,
  tursoDeleteNodes,
  tursoDeleteProject,
  tursoGetNodeContent,
  tursoGetProject,
  tursoListOwnerProjects,
  tursoRenameOrMoveNode,
  tursoSaveFileContent,
  tursoUpdateProject,
  verifyBearerFirebaseToken,
} from './server/tursoR2Storage.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_LANGUAGES = new Set(['java', 'python', 'javascript', 'cpp', 'c']);
const MAX_FILES = 200;
const MAX_ARGS = 32;
const MAX_ARG_LEN = 512;
const EXEC_TIMEOUT_MS = 12000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MB output cap

interface ExecuteFileInput {
  path: string;
  content: string;
}

interface ExecuteRequestBody {
  language?: unknown;
  files?: unknown;
  entryFile?: unknown;
  stdin?: unknown;
  args?: unknown;
  checkOnly?: unknown;
}

interface ExecutionResult {
  success: boolean;
  stdout: string;
  stderr: string;
  compilerOutput: string;
  exitCode: number;
  executionTimeMs: number;
  timedOut?: boolean;
  runtimeLabel: string;
}

function sanitizeRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 300) {
    return null;
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    return null;
  }
  const trimmed = rawPath.replace(/^\/+/, '');
  const normalized = path.posix.normalize(trimmed);
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.includes('/../') ||
    path.isAbsolute(normalized)
  ) {
    return null;
  }
  return normalized;
}

function resolveInsideBase(baseDir: string, relPath: string): string | null {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; stdin: string; timeoutMs: number }
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: options.cwd,
        TMPDIR: options.cwd,
        LANG: 'C.UTF-8',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes + chunk.length <= MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8');
        stdoutBytes += chunk.length;
      } else if (!truncated) {
        truncated = true;
        stdout += '\n[Output truncated at 2 MB limit]';
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes + chunk.length <= MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8');
        stderrBytes += chunk.length;
      } else if (!truncated) {
        truncated = true;
        stderr += '\n[Error output truncated at 2 MB limit]';
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: stderr || `Execution error: ${err.message}`,
        exitCode: 1,
        timedOut: false,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: timedOut
          ? `${stderr}${stderr ? '\n' : ''}Process timed out after ${options.timeoutMs / 1000}s.`
          : stderr,
        exitCode: timedOut ? 124 : code ?? 0,
        timedOut,
      });
    });

    if (options.stdin.length > 0) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

function escapeJavaString(val: string): string {
  return val
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function detectJavaPackage(source: string): string | null {
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const match = cleaned.match(/^\s*package\s+([a-zA-Z_][a-zA-Z0-9_.]*)\s*;/m);
  return match ? match[1] : null;
}

function detectJavaPublicTypeName(source: string): string | null {
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const match = cleaned.match(/\bpublic\s+(?:abstract\s+|final\s+|sealed\s+|non-sealed\s+)?(?:class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/);
  return match ? match[1] : null;
}

function detectJavaMainClassName(source: string): string | null {
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const publicMatch = detectJavaPublicTypeName(source);
  if (publicMatch && /public\s+static\s+void\s+main\s*\(/.test(cleaned)) {
    return publicMatch;
  }
  const classMatches = [...cleaned.matchAll(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/g)];
  if (classMatches.length === 1) {
    return classMatches[0][1];
  }
  const mainIdx = cleaned.search(/public\s+static\s+void\s+main\s*\(/);
  if (mainIdx !== -1) {
    let bestClass: string | null = null;
    for (const m of classMatches) {
      if (m.index !== undefined && m.index < mainIdx) {
        bestClass = m[1];
      }
    }
    if (bestClass) return bestClass;
  }
  return classMatches[0]?.[1] ?? null;
}

async function executeJavaViaWandbox(
  files: ExecuteFileInput[],
  entryFile: string,
  stdin: string,
  args: string[],
  checkOnly: boolean
): Promise<ExecutionResult> {
  const startedAt = Date.now();
  const javaFiles = files.filter((f) => f.path.toLowerCase().endsWith('.java'));
  const nonJavaFiles = files.filter((f) => !f.path.toLowerCase().endsWith('.java'));

  if (javaFiles.length === 0) {
    return {
      success: false,
      stdout: '',
      stderr: 'No .java source files found in workspace.',
      compilerOutput: 'No .java source files found in workspace.',
      exitCode: 1,
      executionTimeMs: Date.now() - startedAt,
      runtimeLabel: 'OpenJDK 22',
    };
  }

  const entrySource =
    javaFiles.find((f) => f.path === entryFile) ||
    javaFiles.find((f) => /public\s+static\s+void\s+main\s*\(/.test(f.content)) ||
    javaFiles[0];

  const entryPkg = detectJavaPackage(entrySource.content);
  const entryClassSimple = detectJavaMainClassName(entrySource.content) || 'Main';
  const entryClassFqcn = entryPkg ? `${entryPkg}.${entryClassSimple}` : entryClassSimple;

  const wandboxCodes: Array<{ file: string; code: string }> = [];
  const usedPaths = new Set<string>();

  for (const jf of javaFiles) {
    const pkg = detectJavaPackage(jf.content);
    const pubType = detectJavaPublicTypeName(jf.content);
    const baseName = pubType ? `${pubType}.java` : path.posix.basename(jf.path);
    let targetPath = pkg ? `${pkg.replace(/\./g, '/')}/${baseName}` : baseName;

    if (usedPaths.has(targetPath)) {
      targetPath = jf.path;
    }
    usedPaths.add(targetPath);
    wandboxCodes.push({ file: targetPath, code: jf.content });
  }

  // Include non-Java resource files (e.g. .txt, .json, .csv) so Java programs can read them
  for (const nf of nonJavaFiles) {
    if (!usedPaths.has(nf.path) && nf.path !== 'prog.java') {
      usedPaths.add(nf.path);
      wandboxCodes.push({ file: nf.path, code: nf.content });
    }
  }

  const argsLiteral = args.map((a) => `"${escapeJavaString(a)}"`).join(', ');
  const launcherCode = checkOnly
    ? `class prog {\n  public static void main(String[] args) {\n    Class<?> _check = ${entryClassFqcn}.class;\n    System.out.println("Syntax check passed: " + _check.getName());\n  }\n}\n`
    : `class prog {\n  public static void main(String[] args) throws Exception {\n    ${entryClassFqcn}.main(new String[]{${argsLiteral}});\n  }\n}\n`;

  const compilers = ['openjdk-jdk-22+36', 'openjdk-jdk-21+35'];
  let lastError = 'Unable to reach Java compiler service.';

  for (const compiler of compilers) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 22000);
      const response = await fetch('https://wandbox.org/api/compile.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          compiler,
          code: launcherCode,
          codes: wandboxCodes,
          stdin,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) {
        lastError = `Java compiler service returned HTTP ${response.status}.`;
        continue;
      }

      const data = (await response.json()) as {
        status?: string;
        compiler_output?: string;
        compiler_error?: string;
        compiler_message?: string;
        program_output?: string;
        program_error?: string;
        signal?: string;
      };

      const exitCode = Number.parseInt(data.status ?? '0', 10);
      const compilerOutput = [data.compiler_output, data.compiler_error]
        .filter(Boolean)
        .join('\n')
        .trim();
      const stdout = data.program_output ?? '';
      const stderr = [
        data.program_error,
        data.signal ? `Terminated by signal: ${data.signal}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      return {
        success: exitCode === 0 && !data.signal,
        stdout,
        stderr,
        compilerOutput,
        exitCode: Number.isNaN(exitCode) ? 1 : exitCode,
        executionTimeMs: Date.now() - startedAt,
        runtimeLabel: compiler.includes('22') ? 'OpenJDK 22' : 'OpenJDK 21',
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    success: false,
    stdout: '',
    stderr: lastError,
    compilerOutput: lastError,
    exitCode: 1,
    executionTimeMs: Date.now() - startedAt,
    runtimeLabel: 'OpenJDK 22',
  };
}

async function executeLocally(
  language: string,
  files: ExecuteFileInput[],
  entryFile: string,
  stdin: string,
  args: string[],
  checkOnly: boolean
): Promise<ExecutionResult> {
  const startedAt = Date.now();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'codedesk-exec-'));

  try {
    for (const file of files) {
      const target = resolveInsideBase(tmpDir, file.path);
      if (!target) {
        return {
          success: false,
          stdout: '',
          stderr: `Invalid file path rejected: ${file.path}`,
          compilerOutput: '',
          exitCode: 1,
          executionTimeMs: Date.now() - startedAt,
          runtimeLabel: language,
        };
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, file.content, 'utf8');
    }

    const entryTarget = resolveInsideBase(tmpDir, entryFile);
    if (!entryTarget || !fs.existsSync(entryTarget)) {
      return {
        success: false,
        stdout: '',
        stderr: `Entry file not found: ${entryFile}`,
        compilerOutput: '',
        exitCode: 1,
        executionTimeMs: Date.now() - startedAt,
        runtimeLabel: language,
      };
    }

    if (language === 'python') {
      if (checkOnly) {
        const pyFiles = files
          .filter((f) => f.path.endsWith('.py'))
          .map((f) => f.path);
        const targets = pyFiles.length > 0 ? pyFiles : [entryFile];
        const res = await runProcess('python3', ['-m', 'py_compile', ...targets], {
          cwd: tmpDir,
          stdin: '',
          timeoutMs: EXEC_TIMEOUT_MS,
        });
        return {
          success: res.exitCode === 0,
          stdout: res.exitCode === 0 ? `Syntax check passed (${targets.length} file${targets.length > 1 ? 's' : ''}).\n` : res.stdout,
          stderr: res.stderr,
          compilerOutput: res.stderr,
          exitCode: res.exitCode,
          executionTimeMs: Date.now() - startedAt,
          timedOut: res.timedOut,
          runtimeLabel: 'Python 3.11',
        };
      }

      const res = await runProcess('python3', [entryFile, ...args], {
        cwd: tmpDir,
        stdin,
        timeoutMs: EXEC_TIMEOUT_MS,
      });
      return {
        success: res.exitCode === 0,
        stdout: res.stdout,
        stderr: res.stderr,
        compilerOutput: '',
        exitCode: res.exitCode,
        executionTimeMs: Date.now() - startedAt,
        timedOut: res.timedOut,
        runtimeLabel: 'Python 3.11',
      };
    }

    if (language === 'javascript') {
      if (checkOnly) {
        const res = await runProcess(process.execPath, ['--check', entryFile], {
          cwd: tmpDir,
          stdin: '',
          timeoutMs: EXEC_TIMEOUT_MS,
        });
        return {
          success: res.exitCode === 0,
          stdout: res.exitCode === 0 ? `Syntax check passed: ${entryFile}\n` : res.stdout,
          stderr: res.stderr,
          compilerOutput: res.stderr,
          exitCode: res.exitCode,
          executionTimeMs: Date.now() - startedAt,
          timedOut: res.timedOut,
          runtimeLabel: 'Node.js 22',
        };
      }

      const res = await runProcess(process.execPath, [entryFile, ...args], {
        cwd: tmpDir,
        stdin,
        timeoutMs: EXEC_TIMEOUT_MS,
      });
      return {
        success: res.exitCode === 0,
        stdout: res.stdout,
        stderr: res.stderr,
        compilerOutput: '',
        exitCode: res.exitCode,
        executionTimeMs: Date.now() - startedAt,
        timedOut: res.timedOut,
        runtimeLabel: 'Node.js 22',
      };
    }

    if (language === 'cpp' || language === 'c') {
      const isCpp = language === 'cpp';
      const compiler = isCpp ? 'g++' : 'gcc';
      const ext = isCpp ? ['.cpp', '.cc', '.cxx'] : ['.c'];
      const sourceFiles = files
        .filter((f) => ext.some((e) => f.path.toLowerCase().endsWith(e)))
        .map((f) => f.path);
      const targets = sourceFiles.length > 0 ? sourceFiles : [entryFile];

      if (checkOnly) {
        const res = await runProcess(
          compiler,
          [isCpp ? '-std=c++17' : '-std=c11', '-fsyntax-only', '-I.', ...targets],
          { cwd: tmpDir, stdin: '', timeoutMs: EXEC_TIMEOUT_MS }
        );
        return {
          success: res.exitCode === 0,
          stdout: res.exitCode === 0 ? `Syntax check passed (${targets.length} file${targets.length > 1 ? 's' : ''}).\n` : '',
          stderr: res.stderr,
          compilerOutput: res.stderr,
          exitCode: res.exitCode,
          executionTimeMs: Date.now() - startedAt,
          timedOut: res.timedOut,
          runtimeLabel: isCpp ? 'GCC C++17' : 'GCC C11',
        };
      }

      const binPath = path.join(tmpDir, 'program_bin');
      const compileRes = await runProcess(
        compiler,
        [isCpp ? '-std=c++17' : '-std=c11', '-O2', '-I.', ...targets, '-o', binPath],
        { cwd: tmpDir, stdin: '', timeoutMs: EXEC_TIMEOUT_MS }
      );

      if (compileRes.exitCode !== 0) {
        return {
          success: false,
          stdout: '',
          stderr: compileRes.stderr,
          compilerOutput: compileRes.stderr || compileRes.stdout,
          exitCode: compileRes.exitCode,
          executionTimeMs: Date.now() - startedAt,
          timedOut: compileRes.timedOut,
          runtimeLabel: isCpp ? 'GCC C++17' : 'GCC C11',
        };
      }

      const execRes = await runProcess(binPath, args, {
        cwd: tmpDir,
        stdin,
        timeoutMs: EXEC_TIMEOUT_MS,
      });

      return {
        success: execRes.exitCode === 0,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        compilerOutput: compileRes.stderr,
        exitCode: execRes.exitCode,
        executionTimeMs: Date.now() - startedAt,
        timedOut: execRes.timedOut,
        runtimeLabel: isCpp ? 'GCC C++17' : 'GCC C11',
      };
    }

    return {
      success: false,
      stdout: '',
      stderr: `Unsupported language: ${language}`,
      compilerOutput: '',
      exitCode: 1,
      executionTimeMs: Date.now() - startedAt,
      runtimeLabel: language,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

let localJavaAvailable: boolean | null = null;

async function hasLocalJava(): Promise<boolean> {
  if (localJavaAvailable !== null) return localJavaAvailable;
  const check = await runProcess('javac', ['-version'], {
    cwd: os.tmpdir(),
    stdin: '',
    timeoutMs: 3000,
  });
  localJavaAvailable = check.exitCode === 0;
  return localJavaAvailable;
}

async function executeJavaLocally(
  files: ExecuteFileInput[],
  entryFile: string,
  stdin: string,
  args: string[],
  checkOnly: boolean
): Promise<ExecutionResult> {
  const startedAt = Date.now();
  const javaFiles = files.filter((f) => f.path.toLowerCase().endsWith('.java'));
  const nonJavaFiles = files.filter((f) => !f.path.toLowerCase().endsWith('.java'));
  if (javaFiles.length === 0) {
    return {
      success: false,
      stdout: '',
      stderr: 'No .java source files found in workspace.',
      compilerOutput: 'No .java source files found in workspace.',
      exitCode: 1,
      executionTimeMs: Date.now() - startedAt,
      runtimeLabel: 'OpenJDK (Local)',
    };
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'codedesk-java-'));
  try {
    const entrySource =
      javaFiles.find((f) => f.path === entryFile) ||
      javaFiles.find((f) => /public\s+static\s+void\s+main\s*\(/.test(f.content)) ||
      javaFiles[0];

    const entryPkg = detectJavaPackage(entrySource.content);
    const entryClassSimple = detectJavaMainClassName(entrySource.content) || 'Main';
    const entryClassFqcn = entryPkg ? `${entryPkg}.${entryClassSimple}` : entryClassSimple;

    const compiledTargets: string[] = [];
    const usedPaths = new Set<string>();

    for (const jf of javaFiles) {
      const pkg = detectJavaPackage(jf.content);
      const pubType = detectJavaPublicTypeName(jf.content);
      const baseName = pubType ? `${pubType}.java` : path.posix.basename(jf.path);
      let relTarget = pkg ? `${pkg.replace(/\./g, '/')}/${baseName}` : baseName;
      if (usedPaths.has(relTarget)) relTarget = jf.path;
      usedPaths.add(relTarget);

      const resolved = resolveInsideBase(tmpDir, relTarget);
      if (!resolved) continue;
      await fsp.mkdir(path.dirname(resolved), { recursive: true });
      await fsp.writeFile(resolved, jf.content, 'utf8');
      compiledTargets.push(relTarget);
    }

    for (const nf of nonJavaFiles) {
      const resolved = resolveInsideBase(tmpDir, nf.path);
      if (!resolved) continue;
      await fsp.mkdir(path.dirname(resolved), { recursive: true });
      await fsp.writeFile(resolved, nf.content, 'utf8');
    }

    const compileRes = await runProcess('javac', ['-encoding', 'UTF-8', '-d', '.', ...compiledTargets], {
      cwd: tmpDir,
      stdin: '',
      timeoutMs: EXEC_TIMEOUT_MS,
    });

    if (compileRes.exitCode !== 0) {
      return {
        success: false,
        stdout: '',
        stderr: compileRes.stderr,
        compilerOutput: compileRes.stderr || compileRes.stdout,
        exitCode: compileRes.exitCode,
        executionTimeMs: Date.now() - startedAt,
        timedOut: compileRes.timedOut,
        runtimeLabel: 'OpenJDK (Local)',
      };
    }

    if (checkOnly) {
      return {
        success: true,
        stdout: `Syntax check passed: ${entryClassFqcn}\n`,
        stderr: '',
        compilerOutput: compileRes.stderr,
        exitCode: 0,
        executionTimeMs: Date.now() - startedAt,
        runtimeLabel: 'OpenJDK (Local)',
      };
    }

    const runRes = await runProcess('java', ['-Xmx256m', '-cp', '.', entryClassFqcn, ...args], {
      cwd: tmpDir,
      stdin,
      timeoutMs: EXEC_TIMEOUT_MS,
    });

    return {
      success: runRes.exitCode === 0,
      stdout: runRes.stdout,
      stderr: runRes.stderr,
      compilerOutput: compileRes.stderr,
      exitCode: runRes.exitCode,
      executionTimeMs: Date.now() - startedAt,
      timedOut: runRes.timedOut,
      runtimeLabel: 'OpenJDK (Local)',
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '200mb' }));

  app.get('/api/health', async (_req, res) => {
    const storage = getStorageModeInfo();
    const dbAlive = storage.tursoEnabled ? await pingTurso() : true;
    res.json({
      ok: true,
      status: 'alive',
      storageMode: storage.mode,
      dbAlive,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get('/api/storage/mode', (_req, res) => {
    res.json(getStorageModeInfo());
  });

  // --- Turso + Cloudflare R2 Workspace Storage API ---
  app.get('/api/workspaces', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    try {
      const projects = await tursoListOwnerProjects(verified.uid);
      res.json({ projects });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to list workspaces.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/workspaces/:projectId', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const projectId = req.params.projectId;
    if (!isSafeId(projectId)) {
      res.status(400).json({ error: 'Invalid workspace ID.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    try {
      const result = await tursoGetProject(projectId, verified?.uid ?? null);
      if (!result) {
        res.status(404).json({ error: 'Workspace not found or private.' });
        return;
      }
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load workspace.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/workspaces/:projectId/nodes/:nodeId/content', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const { projectId, nodeId } = req.params;
    if (!isSafeId(projectId) || !isSafeId(nodeId)) {
      res.status(400).json({ error: 'Invalid workspace or file ID.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    try {
      const content = await tursoGetNodeContent(projectId, nodeId, verified?.uid ?? null);
      if (content === null) {
        res.status(404).json({ error: 'File not found or private.' });
        return;
      }
      res.json({ content });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load file content.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/workspaces', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isSafeId(body.id) || !isValidLanguage(body.language) || !isSafeId(body.entryFileId)) {
      res.status(400).json({ error: 'Invalid workspace payload.' });
      return;
    }
    const rawNodes = Array.isArray(body.nodes) ? body.nodes : [];
    const safeNodes: Array<{
      id: string;
      parentId: string;
      name: string;
      type: 'file' | 'folder';
      content: string;
    }> = [];
    for (const item of rawNodes) {
      if (!item || typeof item !== 'object') continue;
      const n = item as Record<string, unknown>;
      if (!isSafeId(n.id) || !isSafeId(n.parentId || 'root')) continue;
      safeNodes.push({
        id: String(n.id),
        parentId: String(n.parentId || 'root'),
        name: String(n.name ?? 'untitled'),
        type: n.type === 'folder' ? 'folder' : 'file',
        content: typeof n.content === 'string' ? n.content : '',
      });
    }

    try {
      const result = await tursoCreateProject(verified, {
        id: body.id,
        title: typeof body.title === 'string' ? body.title : 'Online Compiler',
        language: body.language,
        entryFileId: body.entryFileId,
        isPublic: body.isPublic !== false,
        nodes: safeNodes,
      });
      res.status(201).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create workspace.';
      res.status(500).json({ error: msg });
    }
  });

  app.patch('/api/workspaces/:projectId', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const projectId = req.params.projectId;
    if (!isSafeId(projectId)) {
      res.status(400).json({ error: 'Invalid workspace ID.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const ok = await tursoUpdateProject(projectId, verified.uid, {
        title: typeof body.title === 'string' ? body.title : undefined,
        language: typeof body.language === 'string' ? body.language : undefined,
        entryFileId: typeof body.entryFileId === 'string' ? body.entryFileId : undefined,
        isPublic: typeof body.isPublic === 'boolean' ? body.isPublic : undefined,
        fileCount: typeof body.fileCount === 'number' ? body.fileCount : undefined,
        totalBytes: typeof body.totalBytes === 'number' ? body.totalBytes : undefined,
      });
      if (!ok) {
        res.status(403).json({ error: 'Workspace not found or access denied.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update workspace.';
      res.status(500).json({ error: msg });
    }
  });

  app.delete('/api/workspaces/:projectId', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const projectId = req.params.projectId;
    if (!isSafeId(projectId)) {
      res.status(400).json({ error: 'Invalid workspace ID.' });
      return;
    }
    try {
      const ok = await tursoDeleteProject(projectId, verified.uid);
      if (!ok) {
        res.status(403).json({ error: 'Workspace not found or access denied.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete workspace.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/workspaces/:projectId/nodes', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const projectId = req.params.projectId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isSafeId(projectId) || !isSafeId(body.id) || !isSafeId(body.parentId || 'root')) {
      res.status(400).json({ error: 'Invalid node payload.' });
      return;
    }
    try {
      const node = await tursoCreateNode(projectId, verified.uid, {
        id: body.id,
        parentId: String(body.parentId || 'root'),
        name: String(body.name ?? 'untitled'),
        type: body.type === 'folder' ? 'folder' : 'file',
        content: typeof body.content === 'string' ? body.content : '',
      });
      if (!node) {
        res.status(403).json({ error: 'Workspace not found or access denied.' });
        return;
      }
      res.status(201).json({ node });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create node.';
      res.status(500).json({ error: msg });
    }
  });

  app.put('/api/workspaces/:projectId/nodes/:nodeId/content', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const { projectId, nodeId } = req.params;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isSafeId(projectId) || !isSafeId(nodeId) || typeof body.content !== 'string') {
      res.status(400).json({ error: 'Invalid file content payload.' });
      return;
    }
    try {
      const saved = await tursoSaveFileContent(projectId, nodeId, verified.uid, body.content);
      if (!saved) {
        res.status(403).json({ error: 'File not found or access denied.' });
        return;
      }
      res.json(saved);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save file content.';
      res.status(500).json({ error: msg });
    }
  });

  app.patch('/api/workspaces/:projectId/nodes/:nodeId', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const { projectId, nodeId } = req.params;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isSafeId(projectId) || !isSafeId(nodeId)) {
      res.status(400).json({ error: 'Invalid node identifiers.' });
      return;
    }
    try {
      const ok = await tursoRenameOrMoveNode(projectId, nodeId, verified.uid, {
        name: typeof body.name === 'string' ? body.name : undefined,
        parentId: typeof body.parentId === 'string' ? body.parentId : undefined,
      });
      if (!ok) {
        res.status(403).json({ error: 'Node not found or access denied.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update node.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/workspaces/:projectId/nodes/delete-batch', async (req, res) => {
    if (!isTursoConfigured()) {
      res.status(503).json({ error: 'Turso storage is not configured.' });
      return;
    }
    const verified = await verifyBearerFirebaseToken(req.headers.authorization);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const projectId = req.params.projectId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isSafeId(projectId) || !Array.isArray(body.nodeIds)) {
      res.status(400).json({ error: 'Invalid delete payload.' });
      return;
    }
    try {
      const ok = await tursoDeleteNodes(
        projectId,
        verified.uid,
        body.nodeIds.filter((x): x is string => isSafeId(x))
      );
      if (!ok) {
        res.status(403).json({ error: 'Workspace not found or access denied.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete nodes.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/execute', async (req, res) => {
    try {
      const body = (req.body ?? {}) as ExecuteRequestBody;
      const language = typeof body.language === 'string' ? body.language.toLowerCase() : '';
      if (!ALLOWED_LANGUAGES.has(language)) {
        res.status(400).json({ error: 'Unsupported language selected.' });
        return;
      }

      if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > MAX_FILES) {
        res.status(400).json({ error: `Provide between 1 and ${MAX_FILES} source files.` });
        return;
      }

      const sanitizedFiles: ExecuteFileInput[] = [];
      for (const rawFile of body.files) {
        if (
          !rawFile ||
          typeof rawFile !== 'object' ||
          typeof (rawFile as { path?: unknown }).path !== 'string' ||
          typeof (rawFile as { content?: unknown }).content !== 'string'
        ) {
          res.status(400).json({ error: 'Each file must contain valid path and string content.' });
          return;
        }
        const safePath = sanitizeRelativePath((rawFile as { path: string }).path);
        if (!safePath) {
          res.status(400).json({ error: `Invalid file path: ${(rawFile as { path: string }).path}` });
          return;
        }
        sanitizedFiles.push({
          path: safePath,
          content: (rawFile as { content: string }).content,
        });
      }

      const rawEntry = typeof body.entryFile === 'string' ? sanitizeRelativePath(body.entryFile) : null;
      const entryFile =
        rawEntry && sanitizedFiles.some((f) => f.path === rawEntry)
          ? rawEntry
          : sanitizedFiles[0].path;

      const stdin = typeof body.stdin === 'string' ? body.stdin : '';
      const checkOnly = body.checkOnly === true;

      const args: string[] = [];
      if (Array.isArray(body.args)) {
        for (const item of body.args.slice(0, MAX_ARGS)) {
          if (typeof item === 'string' && item.length <= MAX_ARG_LEN) {
            args.push(item);
          }
        }
      }

      const result =
        language === 'java'
          ? (await hasLocalJava())
            ? await executeJavaLocally(sanitizedFiles, entryFile, stdin, args, checkOnly)
            : await executeJavaViaWandbox(sanitizedFiles, entryFile, stdin, args, checkOnly)
          : await executeLocally(language, sanitizedFiles, entryFile, stdin, args, checkOnly);

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected execution failure.';
      res.status(500).json({ error: msg });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CodeDesk Compiler server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
