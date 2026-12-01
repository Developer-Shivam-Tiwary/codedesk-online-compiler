export type LanguageId = 'java' | 'python' | 'javascript' | 'cpp' | 'c';

export interface LanguageConfig {
  id: LanguageId;
  label: string;
  runtime: string;
  defaultFileName: string;
  extensions: string[];
  starterCode: string;
  accentColor: string;
}

export const LANGUAGES: Record<LanguageId, LanguageConfig> = {
  java: {
    id: 'java',
    label: 'Java',
    runtime: 'OpenJDK 22',
    defaultFileName: 'main.java',
    extensions: ['.java'],
    accentColor: '#ea580c',
    starterCode: `public class MyClass {
  public static void main(String args[]) {
    int x=10;
    int y=25;
    int z=x+y;

    System.out.println("Sum of x+y = " + z);
  }
}`,
  },
  python: {
    id: 'python',
    label: 'Python 3',
    runtime: 'Python 3.11',
    defaultFileName: 'main.py',
    extensions: ['.py'],
    accentColor: '#2563eb',
    starterCode: `x = 10
y = 25
z = x + y

print("Sum of x+y =", z)
`,
  },
  javascript: {
    id: 'javascript',
    label: 'Node.js',
    runtime: 'Node.js 22',
    defaultFileName: 'main.js',
    extensions: ['.js', '.mjs', '.cjs'],
    accentColor: '#ca8a04',
    starterCode: `const x = 10;
const y = 25;
const z = x + y;

console.log("Sum of x+y = " + z);
`,
  },
  cpp: {
    id: 'cpp',
    label: 'C++',
    runtime: 'GCC C++17',
    defaultFileName: 'main.cpp',
    extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.h'],
    accentColor: '#0284c7',
    starterCode: `#include <iostream>
using namespace std;

int main() {
  int x = 10;
  int y = 25;
  int z = x + y;

  cout << "Sum of x+y = " << z << endl;
  return 0;
}
`,
  },
  c: {
    id: 'c',
    label: 'C',
    runtime: 'GCC C11',
    defaultFileName: 'main.c',
    extensions: ['.c', '.h'],
    accentColor: '#475569',
    starterCode: `#include <stdio.h>

int main() {
  int x = 10;
  int y = 25;
  int z = x + y;

  printf("Sum of x+y = %d\\n", z);
  return 0;
}
`,
  },
};

export interface WorkspaceNode {
  id: string;
  projectId: string;
  ownerId: string;
  isPublic: boolean;
  parentId: string; // 'root' or parent folder node id
  name: string;
  type: 'file' | 'folder';
  content: string; // loaded full content in memory (assembled from inlineContent or chunks)
  contentLoaded: boolean;
  chunkCount: number;
  sizeBytes: number;
  dirty?: boolean;
}

export interface HostedProject {
  id: string;
  ownerId: string;
  ownerName: string;
  title: string;
  language: LanguageId;
  entryFileId: string;
  isPublic: boolean;
  fileCount: number;
  totalBytes: number;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface ExecutionResponse {
  success: boolean;
  stdout: string;
  stderr: string;
  compilerOutput: string;
  exitCode: number;
  executionTimeMs: number;
  timedOut?: boolean;
  runtimeLabel: string;
}

export interface EditorSettings {
  fontSize: number;
  tabSize: number;
  wordWrap: boolean;
  darkTheme: boolean;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function generateSafeId(prefix: string): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let out = `${prefix}_`;
  for (let i = 0; i < bytes.length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

export function buildNodeRelativePath(nodeId: string, nodes: WorkspaceNode[]): string {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const segments: string[] = [];
  let current = byId.get(nodeId);
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    segments.unshift(current.name);
    if (current.parentId === 'root') break;
    current = byId.get(current.parentId);
  }
  return segments.join('/');
}
