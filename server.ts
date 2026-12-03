import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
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

  const mainMethodRegex = /public\s+static\s+void\s+main\s*\(/;
  const requestedEntry = javaFiles.find((f) => f.path === entryFile);
  const entrySource =
    (requestedEntry && mainMethodRegex.test(requestedEntry.content) ? requestedEntry : null) ||
    javaFiles.find((f) => mainMethodRegex.test(f.content)) ||
    requestedEntry ||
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
    : `class prog {\n  public static void main(String[] args) throws Throwable {\n    ${entryClassFqcn}.main(new String[]{${argsLiteral}});\n  }\n}\n`;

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
let stdbufAvailable: boolean | null = null;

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

async function hasStdbuf(): Promise<boolean> {
  if (stdbufAvailable !== null) return stdbufAvailable;
  const check = await runProcess('stdbuf', ['--version'], {
    cwd: os.tmpdir(),
    stdin: '',
    timeoutMs: 2000,
  });
  stdbufAvailable = check.exitCode === 0;
  return stdbufAvailable;
}

interface InteractiveEvent {
  type: 'stdout' | 'stderr' | 'exit';
  text?: string;
  exitCode?: number;
  executionTimeMs?: number;
  timedOut?: boolean;
  runtimeLabel?: string;
}

interface InteractiveSession {
  id: string;
  child: ChildProcessWithoutNullStreams;
  tmpDir: string;
  runtimeLabel: string;
  startedAt: number;
  lastActivityAt: number;
  outputBytes: number;
  truncated: boolean;
  exited: boolean;
  buffer: InteractiveEvent[];
  clients: Set<express.Response>;
  idleTimer: NodeJS.Timeout;
  hardTimer: NodeJS.Timeout;
  cleanupTimer?: NodeJS.Timeout;
}

const interactiveSessions = new Map<string, InteractiveSession>();
const MAX_INTERACTIVE_SESSIONS = 25;
const INTERACTIVE_IDLE_MS = 90_000;
const INTERACTIVE_MAX_LIFETIME_MS = 180_000;
const SESSION_ID_REGEX = /^[a-f0-9]{32}$/;

function broadcastSessionEvent(session: InteractiveSession, event: InteractiveEvent) {
  session.buffer.push(event);
  if (session.buffer.length > 500) {
    session.buffer.shift();
  }
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of session.clients) {
    try {
      res.write(payload);
    } catch {
      session.clients.delete(res);
    }
  }
}

function finalizeInteractiveSession(
  session: InteractiveSession,
  exitCode: number,
  timedOut = false
) {
  if (session.exited) return;
  session.exited = true;
  clearTimeout(session.idleTimer);
  clearTimeout(session.hardTimer);

  broadcastSessionEvent(session, {
    type: 'exit',
    exitCode,
    timedOut,
    executionTimeMs: Date.now() - session.startedAt,
    runtimeLabel: session.runtimeLabel,
  });

  for (const res of session.clients) {
    try {
      res.end();
    } catch {
      // Ignore closed response
    }
  }
  session.clients.clear();

  fsp.rm(session.tmpDir, { recursive: true, force: true }).catch(() => {});

  // Keep exited session briefly so late SSE reconnects still see exit event, then evict
  session.cleanupTimer = setTimeout(() => {
    interactiveSessions.delete(session.id);
  }, 15_000);
}

function killInteractiveSession(session: InteractiveSession, reason?: string, timedOut = false) {
  if (session.exited) return;
  if (reason) {
    broadcastSessionEvent(session, { type: 'stderr', text: `\n${reason}\n` });
  }
  try {
    session.child.kill('SIGKILL');
  } catch {
    // Ignore
  }
  finalizeInteractiveSession(session, timedOut ? 124 : 137, timedOut);
}

function resetInteractiveIdleTimer(session: InteractiveSession) {
  clearTimeout(session.idleTimer);
  session.lastActivityAt = Date.now();
  session.idleTimer = setTimeout(() => {
    killInteractiveSession(session, 'Session closed due to 90s of inactivity.', true);
  }, INTERACTIVE_IDLE_MS);
}

function parseSanitizedExecuteRequest(body: ExecuteRequestBody):
  | {
      ok: true;
      language: string;
      files: ExecuteFileInput[];
      entryFile: string;
      stdin: string;
      args: string[];
      checkOnly: boolean;
    }
  | { ok: false; error: string } {
  const language = typeof body.language === 'string' ? body.language.toLowerCase() : '';
  if (!ALLOWED_LANGUAGES.has(language)) {
    return { ok: false, error: 'Unsupported language selected.' };
  }
  if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > MAX_FILES) {
    return { ok: false, error: `Provide between 1 and ${MAX_FILES} source files.` };
  }
  const sanitizedFiles: ExecuteFileInput[] = [];
  for (const rawFile of body.files) {
    if (
      !rawFile ||
      typeof rawFile !== 'object' ||
      typeof (rawFile as { path?: unknown }).path !== 'string' ||
      typeof (rawFile as { content?: unknown }).content !== 'string'
    ) {
      return { ok: false, error: 'Each file must contain valid path and string content.' };
    }
    const safePath = sanitizeRelativePath((rawFile as { path: string }).path);
    if (!safePath) {
      return { ok: false, error: `Invalid file path: ${(rawFile as { path: string }).path}` };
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

  return { ok: true, language, files: sanitizedFiles, entryFile, stdin, args, checkOnly };
}

async function startInteractiveProcess(
  language: string,
  files: ExecuteFileInput[],
  entryFile: string,
  args: string[]
): Promise<
  | { supported: false; reason: string }
  | {
      supported: true;
      compiled: false;
      compilerOutput: string;
      exitCode: number;
      executionTimeMs: number;
      runtimeLabel: string;
    }
  | {
      supported: true;
      compiled: true;
      sessionId: string;
      runtimeLabel: string;
      compilerOutput: string;
    }
> {
  const startedAt = Date.now();

  if (language === 'java' && !(await hasLocalJava())) {
    return {
      supported: false,
      reason: 'Local OpenJDK is not installed on this server; falling back to standard stdin mode.',
    };
  }

  if (interactiveSessions.size >= MAX_INTERACTIVE_SESSIONS) {
    // Evict oldest exited or oldest active session to avoid blocking
    const oldest = interactiveSessions.values().next().value;
    if (oldest) {
      killInteractiveSession(oldest, 'Session closed to free capacity.');
      interactiveSessions.delete(oldest.id);
    }
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'codedesk-tty-'));
  let command = '';
  let spawnArgs: string[] = [];
  let runtimeLabel = language;
  let compilerOutput = '';

  try {
    if (language === 'java') {
      runtimeLabel = 'OpenJDK (Interactive)';
      const javaFiles = files.filter((f) => f.path.toLowerCase().endsWith('.java'));
      const nonJavaFiles = files.filter((f) => !f.path.toLowerCase().endsWith('.java'));
      if (javaFiles.length === 0) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        return {
          supported: true,
          compiled: false,
          compilerOutput: 'No .java source files found in workspace.',
          exitCode: 1,
          executionTimeMs: Date.now() - startedAt,
          runtimeLabel,
        };
      }

      const mainMethodRegex = /public\s+static\s+void\s+main\s*\(/;
      const requestedEntry = javaFiles.find((f) => f.path === entryFile);
      const entrySource =
        (requestedEntry && mainMethodRegex.test(requestedEntry.content) ? requestedEntry : null) ||
        javaFiles.find((f) => mainMethodRegex.test(f.content)) ||
        requestedEntry ||
        javaFiles[0];

      const entryPkg = detectJavaPackage(entrySource.content);
      const entryClassSimple = detectJavaMainClassName(entrySource.content) || 'Main';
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

      // Unbuffered stdout/stderr wrapper so System.out.print("Enter your choice: ") streams immediately!
      const runnerClassName = '_CodeDeskInteractiveRunner';
      const runnerRelPath = entryPkg
        ? `${entryPkg.replace(/\./g, '/')}/${runnerClassName}.java`
        : `${runnerClassName}.java`;
      const runnerFqcn = entryPkg ? `${entryPkg}.${runnerClassName}` : runnerClassName;
      const runnerCode = `${entryPkg ? `package ${entryPkg};\n` : ''}import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
public class ${runnerClassName} {
  public static void main(String[] args) throws Throwable {
    System.setOut(new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8"));
    System.setErr(new PrintStream(new FileOutputStream(FileDescriptor.err), true, "UTF-8"));
    ${entryClassSimple}.main(args);
  }
}
`;
      const runnerResolved = resolveInsideBase(tmpDir, runnerRelPath);
      if (runnerResolved) {
        await fsp.mkdir(path.dirname(runnerResolved), { recursive: true });
        await fsp.writeFile(runnerResolved, runnerCode, 'utf8');
        compiledTargets.push(runnerRelPath);
      }

      const compileRes = await runProcess(
        'javac',
        ['-encoding', 'UTF-8', '-d', '.', ...compiledTargets],
        { cwd: tmpDir, stdin: '', timeoutMs: 20_000 }
      );
      if (compileRes.exitCode !== 0) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        return {
          supported: true,
          compiled: false,
          compilerOutput: compileRes.stderr || compileRes.stdout || 'Compilation failed.',
          exitCode: compileRes.exitCode,
          executionTimeMs: Date.now() - startedAt,
          runtimeLabel,
        };
      }
      compilerOutput = compileRes.stderr || '';
      command = 'java';
      spawnArgs = ['-Xmx256m', '-cp', '.', runnerFqcn, ...args];
    } else {
      for (const file of files) {
        const target = resolveInsideBase(tmpDir, file.path);
        if (!target) {
          await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          return {
            supported: true,
            compiled: false,
            compilerOutput: `Invalid file path: ${file.path}`,
            exitCode: 1,
            executionTimeMs: Date.now() - startedAt,
            runtimeLabel,
          };
        }
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, file.content, 'utf8');
      }

      if (language === 'python') {
        runtimeLabel = 'Python 3 (Interactive)';
        command = 'python3';
        spawnArgs = ['-u', entryFile, ...args];
      } else if (language === 'javascript') {
        runtimeLabel = 'Node.js (Interactive)';
        const rlFixPath = path.join(tmpDir, '_codedesk_rl_fix.cjs');
        await fsp.writeFile(
          rlFixPath,
          `const rl = require('readline');
const origClose = rl.Interface.prototype.close;
rl.Interface.prototype.close = function(...args) {
  const res = origClose.apply(this, args);
  if (this.input === process.stdin && typeof process.stdin.unref === 'function') {
    process.stdin.unref();
  }
  return res;
};
`,
          'utf8'
        );
        command = process.execPath;
        spawnArgs = ['-r', rlFixPath, entryFile, ...args];
      } else if (language === 'cpp' || language === 'c') {
        const isCpp = language === 'cpp';
        runtimeLabel = isCpp ? 'GCC C++17 (Interactive)' : 'GCC C11 (Interactive)';
        const compiler = isCpp ? 'g++' : 'gcc';
        const ext = isCpp ? ['.cpp', '.cc', '.cxx'] : ['.c'];
        const sourceFiles = files
          .filter((f) => ext.some((e) => f.path.toLowerCase().endsWith(e)))
          .map((f) => f.path);
        const targets = sourceFiles.length > 0 ? sourceFiles : [entryFile];
        const binPath = path.join(tmpDir, 'program_bin');

        const compileRes = await runProcess(
          compiler,
          [isCpp ? '-std=c++17' : '-std=c11', '-O2', '-I.', ...targets, '-o', binPath],
          { cwd: tmpDir, stdin: '', timeoutMs: 20_000 }
        );
        if (compileRes.exitCode !== 0) {
          await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          return {
            supported: true,
            compiled: false,
            compilerOutput: compileRes.stderr || compileRes.stdout || 'Compilation failed.',
            exitCode: compileRes.exitCode,
            executionTimeMs: Date.now() - startedAt,
            runtimeLabel,
          };
        }
        compilerOutput = compileRes.stderr || '';
        if (await hasStdbuf()) {
          command = 'stdbuf';
          spawnArgs = ['-o0', '-e0', binPath, ...args];
        } else {
          command = binPath;
          spawnArgs = args;
        }
      }
    }

    const child = spawn(command, spawnArgs, {
      cwd: tmpDir,
      shell: false,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: tmpDir,
        TMPDIR: tmpDir,
        LANG: 'C.UTF-8',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONUNBUFFERED: '1',
      },
    });

    const sessionId = crypto.randomBytes(16).toString('hex');
    const session: InteractiveSession = {
      id: sessionId,
      child,
      tmpDir,
      runtimeLabel,
      startedAt,
      lastActivityAt: Date.now(),
      outputBytes: 0,
      truncated: false,
      exited: false,
      buffer: [],
      clients: new Set(),
      idleTimer: setTimeout(() => {
        killInteractiveSession(session, 'Session closed due to 90s of inactivity.', true);
      }, INTERACTIVE_IDLE_MS),
      hardTimer: setTimeout(() => {
        killInteractiveSession(session, 'Session reached 3-minute maximum execution time.', true);
      }, INTERACTIVE_MAX_LIFETIME_MS),
    };

    interactiveSessions.set(sessionId, session);

    child.stdout.on('data', (chunk: Buffer) => {
      resetInteractiveIdleTimer(session);
      if (session.outputBytes + chunk.length <= MAX_OUTPUT_BYTES) {
        session.outputBytes += chunk.length;
        broadcastSessionEvent(session, { type: 'stdout', text: chunk.toString('utf8') });
      } else if (!session.truncated) {
        session.truncated = true;
        broadcastSessionEvent(session, {
          type: 'stderr',
          text: '\n[Output truncated at 2 MB limit]\n',
        });
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      resetInteractiveIdleTimer(session);
      if (session.outputBytes + chunk.length <= MAX_OUTPUT_BYTES) {
        session.outputBytes += chunk.length;
        broadcastSessionEvent(session, { type: 'stderr', text: chunk.toString('utf8') });
      }
    });

    child.on('error', (err) => {
      broadcastSessionEvent(session, { type: 'stderr', text: `Execution error: ${err.message}\n` });
      finalizeInteractiveSession(session, 1, false);
    });

    child.on('close', (code) => {
      finalizeInteractiveSession(session, code ?? 0, false);
    });

    return {
      supported: true,
      compiled: true,
      sessionId,
      runtimeLabel,
      compilerOutput,
    };
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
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
    const mainMethodRegex = /public\s+static\s+void\s+main\s*\(/;
    const requestedEntry = javaFiles.find((f) => f.path === entryFile);
    const entrySource =
      (requestedEntry && mainMethodRegex.test(requestedEntry.content) ? requestedEntry : null) ||
      javaFiles.find((f) => mainMethodRegex.test(f.content)) ||
      requestedEntry ||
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

  app.post('/api/interactive/start', async (req, res) => {
    try {
      const parsed = parseSanitizedExecuteRequest((req.body ?? {}) as ExecuteRequestBody);
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const started = await startInteractiveProcess(
        parsed.language,
        parsed.files,
        parsed.entryFile,
        parsed.args
      );
      res.json(started);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start interactive execution.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/interactive/:sessionId/stream', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!SESSION_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const session = interactiveSessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found or expired.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // Replay buffered events produced since spawn
    for (const evt of session.buffer) {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    }

    if (session.exited) {
      res.end();
      return;
    }

    session.clients.add(res);
    req.on('close', () => {
      session.clients.delete(res);
    });
  });

  app.post('/api/interactive/:sessionId/input', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!SESSION_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const session = interactiveSessions.get(sessionId);
    if (!session || session.exited) {
      res.status(404).json({ error: 'Session is not running.' });
      return;
    }
    const rawInput = (req.body as { input?: unknown } | undefined)?.input;
    if (typeof rawInput !== 'string' || rawInput.length > 65_536) {
      res.status(400).json({ error: 'Input must be a string up to 64 KB.' });
      return;
    }
    try {
      resetInteractiveIdleTimer(session);
      session.child.stdin.write(rawInput);
      res.json({ ok: true });
    } catch {
      res.status(409).json({ error: 'Process stdin is closed.' });
    }
  });

  app.post('/api/interactive/:sessionId/eof', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!SESSION_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const session = interactiveSessions.get(sessionId);
    if (!session || session.exited) {
      res.status(404).json({ error: 'Session is not running.' });
      return;
    }
    try {
      resetInteractiveIdleTimer(session);
      session.child.stdin.end();
      res.json({ ok: true });
    } catch {
      res.status(409).json({ error: 'Process stdin is already closed.' });
    }
  });

  app.post('/api/interactive/:sessionId/stop', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!SESSION_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const session = interactiveSessions.get(sessionId);
    if (session && !session.exited) {
      killInteractiveSession(session, 'Process stopped by user.');
    }
    res.json({ ok: true });
  });

  app.post('/api/execute', async (req, res) => {
    try {
      const parsed = parseSanitizedExecuteRequest((req.body ?? {}) as ExecuteRequestBody);
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
      }

      const result =
        parsed.language === 'java'
          ? (await hasLocalJava())
            ? await executeJavaLocally(
                parsed.files,
                parsed.entryFile,
                parsed.stdin,
                parsed.args,
                parsed.checkOnly
              )
            : await executeJavaViaWandbox(
                parsed.files,
                parsed.entryFile,
                parsed.stdin,
                parsed.args,
                parsed.checkOnly
              )
          : await executeLocally(
              parsed.language,
              parsed.files,
              parsed.entryFile,
              parsed.stdin,
              parsed.args,
              parsed.checkOnly
            );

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
