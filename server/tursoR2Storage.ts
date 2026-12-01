import { createClient, type Client } from '@libsql/client';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_LANGUAGES = new Set(['java', 'python', 'javascript', 'cpp', 'c']);
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const INLINE_THRESHOLD_BYTES = 64 * 1024; // 64 KB inline in Turso; larger files go to Cloudflare R2
const FALLBACK_CHUNK_CHARS = 450_000;

const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

function getFirebaseProjectId(): string {
  if (process.env.FIREBASE_PROJECT_ID) {
    return process.env.FIREBASE_PROJECT_ID;
  }
  try {
    const cfgPath = path.resolve(__dirname, '../firebase-applet-config.json');
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const parsed = JSON.parse(raw) as { projectId?: string };
    return parsed.projectId || '';
  } catch {
    return '';
  }
}

export interface VerifiedUser {
  uid: string;
  email: string | null;
  name: string;
}

export async function verifyBearerFirebaseToken(authHeader?: string): Promise<VerifiedUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const projectId = getFirebaseProjectId();
  if (!projectId) return null;

  try {
    const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
    });

    const uid = typeof payload.sub === 'string' ? payload.sub : '';
    const emailVerified = payload.email_verified === true;
    if (!uid || !SAFE_ID_REGEX.test(uid) || !emailVerified) {
      return null;
    }

    return {
      uid,
      email: typeof payload.email === 'string' ? payload.email : null,
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 100) : 'Developer',
    };
  } catch {
    return null;
  }
}

export function isTursoConfigured(): boolean {
  return Boolean(process.env.TURSO_DATABASE_URL?.trim());
}

export function isR2Configured(): boolean {
  return Boolean(
    process.env.R2_ACCOUNT_ID?.trim() &&
      process.env.R2_ACCESS_KEY_ID?.trim() &&
      process.env.R2_SECRET_ACCESS_KEY?.trim() &&
      process.env.R2_BUCKET_NAME?.trim()
  );
}

export function getStorageModeInfo(): {
  mode: 'turso-r2' | 'turso' | 'firebase';
  tursoEnabled: boolean;
  r2Enabled: boolean;
} {
  const tursoEnabled = isTursoConfigured();
  const r2Enabled = isR2Configured();
  if (tursoEnabled && r2Enabled) {
    return { mode: 'turso-r2', tursoEnabled: true, r2Enabled: true };
  }
  if (tursoEnabled) {
    return { mode: 'turso', tursoEnabled: true, r2Enabled: false };
  }
  return { mode: 'firebase', tursoEnabled: false, r2Enabled: false };
}

let tursoClient: Client | null = null;
let schemaInitialized = false;
let r2Client: S3Client | null = null;

function getTursoClient(): Client {
  if (!tursoClient) {
    const url = process.env.TURSO_DATABASE_URL?.trim();
    if (!url) {
      throw new Error('TURSO_DATABASE_URL is not configured.');
    }
    tursoClient = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN?.trim() || undefined,
    });
  }
  return tursoClient;
}

function getR2Client(): S3Client | null {
  if (!isR2Configured()) return null;
  if (!r2Client) {
    const accountId = process.env.R2_ACCOUNT_ID!.trim();
    r2Client = new S3Client({
      region: 'auto',
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID!.trim(),
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!.trim(),
      },
    });
  }
  return r2Client;
}

function getR2Bucket(): string {
  return process.env.R2_BUCKET_NAME!.trim();
}

export async function ensureTursoSchema(): Promise<void> {
  if (schemaInitialized) return;
  const db = getTursoClient();

  await db.execute(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      title TEXT NOT NULL,
      language TEXT NOT NULL,
      entry_file_id TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 1,
      file_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  await db.execute(`
    CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects (owner_id, updated_at DESC)
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      parent_id TEXT NOT NULL DEFAULT 'root',
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      storage_kind TEXT NOT NULL DEFAULT 'inline',
      inline_content TEXT NOT NULL DEFAULT '',
      r2_key TEXT NOT NULL DEFAULT '',
      chunk_count INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  await db.execute(`
    CREATE INDEX IF NOT EXISTS idx_nodes_project ON nodes (project_id)
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS node_chunks (
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY (project_id, node_id, chunk_index)
    )
  `);

  schemaInitialized = true;
}

export async function pingTurso(): Promise<boolean> {
  if (!isTursoConfigured()) return false;
  try {
    await ensureTursoSchema();
    const db = getTursoClient();
    await db.execute('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export function isSafeId(val: unknown): val is string {
  return typeof val === 'string' && SAFE_ID_REGEX.test(val);
}

export function sanitizeTitle(val: unknown): string {
  const s = typeof val === 'string' ? val.trim() : '';
  return (s.length > 0 ? s : 'Online Compiler').slice(0, 120);
}

export function sanitizeNodeName(val: unknown): string {
  const s = typeof val === 'string' ? val.replace(/[\\/]/g, '_').trim() : '';
  return (s.length > 0 ? s : 'untitled.txt').slice(0, 200);
}

export function isValidLanguage(val: unknown): val is string {
  return typeof val === 'string' && ALLOWED_LANGUAGES.has(val);
}

async function putFileBody(
  projectId: string,
  nodeId: string,
  content: string,
  prevStorageKind?: string,
  prevR2Key?: string
): Promise<{
  storageKind: 'inline' | 'r2' | 'turso_chunks';
  inlineContent: string;
  r2Key: string;
  chunkCount: number;
  sizeBytes: number;
}> {
  const db = getTursoClient();
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  const s3 = getR2Client();

  // Store small files inline in Turso for instant single-query reads
  if (sizeBytes <= INLINE_THRESHOLD_BYTES) {
    if (prevStorageKind === 'r2' && prevR2Key && s3) {
      await s3
        .send(new DeleteObjectCommand({ Bucket: getR2Bucket(), Key: prevR2Key }))
        .catch(() => {});
    }
    if (prevStorageKind === 'turso_chunks') {
      await db.execute({
        sql: 'DELETE FROM node_chunks WHERE project_id = ? AND node_id = ?',
        args: [projectId, nodeId],
      });
    }
    return {
      storageKind: 'inline',
      inlineContent: content,
      r2Key: '',
      chunkCount: 0,
      sizeBytes,
    };
  }

  // Store large files directly in Cloudflare R2 (unlimited single-object capacity, zero egress)
  if (s3) {
    const r2Key = `projects/${projectId}/${nodeId}`;
    await s3.send(
      new PutObjectCommand({
        Bucket: getR2Bucket(),
        Key: r2Key,
        Body: Buffer.from(content, 'utf8'),
        ContentType: 'text/plain; charset=utf-8',
      })
    );
    if (prevStorageKind === 'turso_chunks') {
      await db.execute({
        sql: 'DELETE FROM node_chunks WHERE project_id = ? AND node_id = ?',
        args: [projectId, nodeId],
      });
    }
    return {
      storageKind: 'r2',
      inlineContent: '',
      r2Key,
      chunkCount: 1,
      sizeBytes,
    };
  }

  // Fallback if only Turso is configured without R2: chunked storage inside Turso
  await db.execute({
    sql: 'DELETE FROM node_chunks WHERE project_id = ? AND node_id = ?',
    args: [projectId, nodeId],
  });
  let chunkIndex = 0;
  for (let offset = 0; offset < content.length; offset += FALLBACK_CHUNK_CHARS) {
    const slice = content.slice(offset, offset + FALLBACK_CHUNK_CHARS);
    await db.execute({
      sql: 'INSERT INTO node_chunks (project_id, node_id, chunk_index, content) VALUES (?, ?, ?, ?)',
      args: [projectId, nodeId, chunkIndex, slice],
    });
    chunkIndex += 1;
  }
  return {
    storageKind: 'turso_chunks',
    inlineContent: '',
    r2Key: '',
    chunkCount: chunkIndex,
    sizeBytes,
  };
}

async function readFileBody(
  projectId: string,
  nodeId: string,
  storageKind: string,
  inlineContent: string,
  r2Key: string
): Promise<string> {
  if (storageKind === 'inline') {
    return inlineContent;
  }

  if (storageKind === 'r2') {
    const s3 = getR2Client();
    if (!s3 || !r2Key) {
      throw new Error('Cloudflare R2 is not configured to read this file.');
    }
    const resp = await s3.send(
      new GetObjectCommand({
        Bucket: getR2Bucket(),
        Key: r2Key,
      })
    );
    if (!resp.Body) return '';
    return await resp.Body.transformToString('utf-8');
  }

  const db = getTursoClient();
  const rows = await db.execute({
    sql: 'SELECT content FROM node_chunks WHERE project_id = ? AND node_id = ? ORDER BY chunk_index ASC',
    args: [projectId, nodeId],
  });
  return rows.rows.map((r) => String(r.content ?? '')).join('');
}

async function deleteFileBody(projectId: string, nodeId: string, storageKind: string, r2Key: string) {
  const db = getTursoClient();
  if (storageKind === 'r2' && r2Key) {
    const s3 = getR2Client();
    if (s3) {
      await s3
        .send(new DeleteObjectCommand({ Bucket: getR2Bucket(), Key: r2Key }))
        .catch(() => {});
    }
  }
  await db.execute({
    sql: 'DELETE FROM node_chunks WHERE project_id = ? AND node_id = ?',
    args: [projectId, nodeId],
  });
}

export interface StoredProjectDTO {
  id: string;
  ownerId: string;
  ownerName: string;
  title: string;
  language: string;
  entryFileId: string;
  isPublic: boolean;
  fileCount: number;
  totalBytes: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface StoredNodeDTO {
  id: string;
  projectId: string;
  ownerId: string;
  isPublic: boolean;
  parentId: string;
  name: string;
  type: 'file' | 'folder';
  content: string;
  contentLoaded: boolean;
  chunkCount: number;
  sizeBytes: number;
}

function mapProjectRow(row: Record<string, unknown>): StoredProjectDTO {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    ownerName: String(row.owner_name),
    title: String(row.title),
    language: String(row.language),
    entryFileId: String(row.entry_file_id),
    isPublic: Number(row.is_public) === 1,
    fileCount: Number(row.file_count ?? 0),
    totalBytes: Number(row.total_bytes ?? 0),
    createdAtMs: Number(row.created_at ?? Date.now()),
    updatedAtMs: Number(row.updated_at ?? Date.now()),
  };
}

function mapNodeRow(row: Record<string, unknown>, isPublic: boolean): StoredNodeDTO {
  const type = String(row.type) === 'folder' ? 'folder' : 'file';
  const storageKind = String(row.storage_kind ?? 'inline');
  const inlineContent = String(row.inline_content ?? '');
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    ownerId: String(row.owner_id),
    isPublic,
    parentId: String(row.parent_id ?? 'root'),
    name: String(row.name),
    type,
    content: type === 'file' && storageKind === 'inline' ? inlineContent : '',
    contentLoaded: type === 'folder' || storageKind === 'inline',
    chunkCount: Number(row.chunk_count ?? 0),
    sizeBytes: Number(row.size_bytes ?? 0),
  };
}

export async function tursoListOwnerProjects(uid: string): Promise<StoredProjectDTO[]> {
  await ensureTursoSchema();
  const db = getTursoClient();
  const res = await db.execute({
    sql: 'SELECT * FROM projects WHERE owner_id = ? ORDER BY updated_at DESC',
    args: [uid],
  });
  return res.rows.map((r) => mapProjectRow(r as unknown as Record<string, unknown>));
}

export async function tursoGetProject(
  projectId: string,
  requesterUid: string | null
): Promise<{ project: StoredProjectDTO; nodes: StoredNodeDTO[] } | null> {
  await ensureTursoSchema();
  const db = getTursoClient();
  const pRes = await db.execute({
    sql: 'SELECT * FROM projects WHERE id = ?',
    args: [projectId],
  });
  if (pRes.rows.length === 0) return null;

  const project = mapProjectRow(pRes.rows[0] as unknown as Record<string, unknown>);
  if (!project.isPublic && project.ownerId !== requesterUid) {
    return null;
  }

  const nRes = await db.execute({
    sql: 'SELECT * FROM nodes WHERE project_id = ? ORDER BY type DESC, name ASC',
    args: [projectId],
  });
  const nodes = nRes.rows.map((r) =>
    mapNodeRow(r as unknown as Record<string, unknown>, project.isPublic)
  );
  return { project, nodes };
}

export async function tursoGetNodeContent(
  projectId: string,
  nodeId: string,
  requesterUid: string | null
): Promise<string | null> {
  await ensureTursoSchema();
  const db = getTursoClient();
  const pRes = await db.execute({
    sql: 'SELECT owner_id, is_public FROM projects WHERE id = ?',
    args: [projectId],
  });
  if (pRes.rows.length === 0) return null;
  const pRow = pRes.rows[0] as unknown as Record<string, unknown>;
  const isPublic = Number(pRow.is_public) === 1;
  if (!isPublic && String(pRow.owner_id) !== requesterUid) {
    return null;
  }

  const nRes = await db.execute({
    sql: 'SELECT type, storage_kind, inline_content, r2_key FROM nodes WHERE id = ? AND project_id = ?',
    args: [nodeId, projectId],
  });
  if (nRes.rows.length === 0) return null;
  const nRow = nRes.rows[0] as unknown as Record<string, unknown>;
  if (String(nRow.type) === 'folder') return '';

  return await readFileBody(
    projectId,
    nodeId,
    String(nRow.storage_kind ?? 'inline'),
    String(nRow.inline_content ?? ''),
    String(nRow.r2_key ?? '')
  );
}

export async function tursoCreateProject(
  user: VerifiedUser,
  input: {
    id: string;
    title: string;
    language: string;
    entryFileId: string;
    isPublic: boolean;
    nodes: Array<{
      id: string;
      parentId: string;
      name: string;
      type: 'file' | 'folder';
      content: string;
    }>;
  }
): Promise<{ project: StoredProjectDTO; nodes: StoredNodeDTO[] }> {
  await ensureTursoSchema();
  const db = getTursoClient();
  const now = Date.now();
  const title = sanitizeTitle(input.title);
  const fileInputs = input.nodes.filter((n) => n.type === 'file');
  const totalBytes = fileInputs.reduce((acc, f) => acc + Buffer.byteLength(f.content, 'utf8'), 0);

  await db.execute({
    sql: `INSERT INTO projects (
      id, owner_id, owner_name, title, language, entry_file_id,
      is_public, file_count, total_bytes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      input.id,
      user.uid,
      user.name,
      title,
      input.language,
      input.entryFileId,
      input.isPublic ? 1 : 0,
      fileInputs.length,
      totalBytes,
      now,
      now,
    ],
  });

  const savedNodes: StoredNodeDTO[] = [];
  for (const node of input.nodes) {
    const cleanName = sanitizeNodeName(node.name);
    if (node.type === 'folder') {
      await db.execute({
        sql: `INSERT INTO nodes (
          id, project_id, owner_id, parent_id, name, type,
          storage_kind, inline_content, r2_key, chunk_count, size_bytes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'folder', 'inline', '', '', 0, 0, ?, ?)`,
        args: [node.id, input.id, user.uid, node.parentId || 'root', cleanName, now, now],
      });
      savedNodes.push({
        id: node.id,
        projectId: input.id,
        ownerId: user.uid,
        isPublic: input.isPublic,
        parentId: node.parentId || 'root',
        name: cleanName,
        type: 'folder',
        content: '',
        contentLoaded: true,
        chunkCount: 0,
        sizeBytes: 0,
      });
    } else {
      const stored = await putFileBody(input.id, node.id, node.content);
      await db.execute({
        sql: `INSERT INTO nodes (
          id, project_id, owner_id, parent_id, name, type,
          storage_kind, inline_content, r2_key, chunk_count, size_bytes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          node.id,
          input.id,
          user.uid,
          node.parentId || 'root',
          cleanName,
          stored.storageKind,
          stored.inlineContent,
          stored.r2Key,
          stored.chunkCount,
          stored.sizeBytes,
          now,
          now,
        ],
      });
      savedNodes.push({
        id: node.id,
        projectId: input.id,
        ownerId: user.uid,
        isPublic: input.isPublic,
        parentId: node.parentId || 'root',
        name: cleanName,
        type: 'file',
        content: node.content,
        contentLoaded: true,
        chunkCount: stored.chunkCount,
        sizeBytes: stored.sizeBytes,
      });
    }
  }

  return {
    project: {
      id: input.id,
      ownerId: user.uid,
      ownerName: user.name,
      title,
      language: input.language,
      entryFileId: input.entryFileId,
      isPublic: input.isPublic,
      fileCount: fileInputs.length,
      totalBytes,
      createdAtMs: now,
      updatedAtMs: now,
    },
    nodes: savedNodes,
  };
}

async function assertProjectOwner(projectId: string, uid: string): Promise<StoredProjectDTO | null> {
  await ensureTursoSchema();
  const db = getTursoClient();
  const res = await db.execute({
    sql: 'SELECT * FROM projects WHERE id = ?',
    args: [projectId],
  });
  if (res.rows.length === 0) return null;
  const project = mapProjectRow(res.rows[0] as unknown as Record<string, unknown>);
  if (project.ownerId !== uid) return null;
  return project;
}

export async function tursoUpdateProject(
  projectId: string,
  uid: string,
  updates: {
    title?: string;
    language?: string;
    entryFileId?: string;
    isPublic?: boolean;
    fileCount?: number;
    totalBytes?: number;
  }
): Promise<boolean> {
  const owned = await assertProjectOwner(projectId, uid);
  if (!owned) return false;

  const db = getTursoClient();
  const now = Date.now();
  await db.execute({
    sql: `UPDATE projects
          SET title = ?, language = ?, entry_file_id = ?, is_public = ?,
              file_count = ?, total_bytes = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?`,
    args: [
      updates.title !== undefined ? sanitizeTitle(updates.title) : owned.title,
      updates.language !== undefined && isValidLanguage(updates.language)
        ? updates.language
        : owned.language,
      updates.entryFileId !== undefined && isSafeId(updates.entryFileId)
        ? updates.entryFileId
        : owned.entryFileId,
      updates.isPublic !== undefined ? (updates.isPublic ? 1 : 0) : owned.isPublic ? 1 : 0,
      updates.fileCount !== undefined ? Number(updates.fileCount) : owned.fileCount,
      updates.totalBytes !== undefined ? Number(updates.totalBytes) : owned.totalBytes,
      now,
      projectId,
      uid,
    ],
  });
  return true;
}

export async function tursoCreateNode(
  projectId: string,
  uid: string,
  node: {
    id: string;
    parentId: string;
    name: string;
    type: 'file' | 'folder';
    content: string;
  }
): Promise<StoredNodeDTO | null> {
  const owned = await assertProjectOwner(projectId, uid);
  if (!owned) return null;

  const db = getTursoClient();
  const now = Date.now();
  const cleanName = sanitizeNodeName(node.name);

  if (node.type === 'folder') {
    await db.execute({
      sql: `INSERT INTO nodes (
        id, project_id, owner_id, parent_id, name, type,
        storage_kind, inline_content, r2_key, chunk_count, size_bytes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'folder', 'inline', '', '', 0, 0, ?, ?)`,
      args: [node.id, projectId, uid, node.parentId || 'root', cleanName, now, now],
    });
    return {
      id: node.id,
      projectId,
      ownerId: uid,
      isPublic: owned.isPublic,
      parentId: node.parentId || 'root',
      name: cleanName,
      type: 'folder',
      content: '',
      contentLoaded: true,
      chunkCount: 0,
      sizeBytes: 0,
    };
  }

  const stored = await putFileBody(projectId, node.id, node.content);
  await db.execute({
    sql: `INSERT INTO nodes (
      id, project_id, owner_id, parent_id, name, type,
      storage_kind, inline_content, r2_key, chunk_count, size_bytes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      node.id,
      projectId,
      uid,
      node.parentId || 'root',
      cleanName,
      stored.storageKind,
      stored.inlineContent,
      stored.r2Key,
      stored.chunkCount,
      stored.sizeBytes,
      now,
      now,
    ],
  });

  return {
    id: node.id,
    projectId,
    ownerId: uid,
    isPublic: owned.isPublic,
    parentId: node.parentId || 'root',
    name: cleanName,
    type: 'file',
    content: node.content,
    contentLoaded: true,
    chunkCount: stored.chunkCount,
    sizeBytes: stored.sizeBytes,
  };
}

export async function tursoSaveFileContent(
  projectId: string,
  nodeId: string,
  uid: string,
  content: string
): Promise<{ chunkCount: number; sizeBytes: number } | null> {
  const owned = await assertProjectOwner(projectId, uid);
  if (!owned) return null;

  const db = getTursoClient();
  const existingRes = await db.execute({
    sql: 'SELECT storage_kind, r2_key FROM nodes WHERE id = ? AND project_id = ? AND owner_id = ?',
    args: [nodeId, projectId, uid],
  });
  if (existingRes.rows.length === 0) return null;
  const row = existingRes.rows[0] as unknown as Record<string, unknown>;

  const stored = await putFileBody(
    projectId,
    nodeId,
    content,
    String(row.storage_kind ?? 'inline'),
    String(row.r2_key ?? '')
  );

  await db.execute({
    sql: `UPDATE nodes
          SET storage_kind = ?, inline_content = ?, r2_key = ?,
              chunk_count = ?, size_bytes = ?, updated_at = ?
          WHERE id = ? AND project_id = ? AND owner_id = ?`,
    args: [
      stored.storageKind,
      stored.inlineContent,
      stored.r2Key,
      stored.chunkCount,
      stored.sizeBytes,
      Date.now(),
      nodeId,
      projectId,
      uid,
    ],
  });

  return { chunkCount: stored.chunkCount, sizeBytes: stored.sizeBytes };
}

export async function tursoRenameOrMoveNode(
  projectId: string,
  nodeId: string,
  uid: string,
  updates: { name?: string; parentId?: string }
): Promise<boolean> {
  const owned = await assertProjectOwner(projectId, uid);
  if (!owned) return false;

  const db = getTursoClient();
  const existingRes = await db.execute({
    sql: 'SELECT name, parent_id FROM nodes WHERE id = ? AND project_id = ? AND owner_id = ?',
    args: [nodeId, projectId, uid],
  });
  if (existingRes.rows.length === 0) return false;
  const row = existingRes.rows[0] as unknown as Record<string, unknown>;

  await db.execute({
    sql: 'UPDATE nodes SET name = ?, parent_id = ?, updated_at = ? WHERE id = ? AND project_id = ? AND owner_id = ?',
    args: [
      updates.name !== undefined ? sanitizeNodeName(updates.name) : String(row.name),
      updates.parentId !== undefined && isSafeId(updates.parentId)
        ? updates.parentId
        : String(row.parent_id),
      Date.now(),
      nodeId,
      projectId,
      uid,
    ],
  });
  return true;
}

export async function tursoDeleteNodes(
  projectId: string,
  uid: string,
  nodeIds: string[]
): Promise<boolean> {
  const owned = await assertProjectOwner(projectId, uid);
  if (!owned) return false;

  const db = getTursoClient();
  for (const nodeId of nodeIds) {
    if (!isSafeId(nodeId)) continue;
    const res = await db.execute({
      sql: 'SELECT storage_kind, r2_key FROM nodes WHERE id = ? AND project_id = ? AND owner_id = ?',
      args: [nodeId, projectId, uid],
    });
    if (res.rows.length > 0) {
      const row = res.rows[0] as unknown as Record<string, unknown>;
      await deleteFileBody(
        projectId,
        nodeId,
        String(row.storage_kind ?? 'inline'),
        String(row.r2_key ?? '')
      );
      await db.execute({
        sql: 'DELETE FROM nodes WHERE id = ? AND project_id = ? AND owner_id = ?',
        args: [nodeId, projectId, uid],
      });
    }
  }
  return true;
}

export async function tursoDeleteProject(projectId: string, uid: string): Promise<boolean> {
  const owned = await assertProjectOwner(projectId, uid);
  if (!owned) return false;

  const db = getTursoClient();
  const nodesRes = await db.execute({
    sql: 'SELECT id, storage_kind, r2_key FROM nodes WHERE project_id = ? AND owner_id = ?',
    args: [projectId, uid],
  });

  for (const row of nodesRes.rows) {
    const r = row as unknown as Record<string, unknown>;
    await deleteFileBody(
      projectId,
      String(r.id),
      String(r.storage_kind ?? 'inline'),
      String(r.r2_key ?? '')
    );
  }

  await db.execute({
    sql: 'DELETE FROM nodes WHERE project_id = ? AND owner_id = ?',
    args: [projectId, uid],
  });
  await db.execute({
    sql: 'DELETE FROM projects WHERE id = ? AND owner_id = ?',
    args: [projectId, uid],
  });
  return true;
}
