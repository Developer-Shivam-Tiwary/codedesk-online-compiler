import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import {
  generateSafeId,
  getUtf8ByteLength,
  type HostedProject,
  type LanguageId,
  type WorkspaceNode,
} from '../types';

const INLINE_MAX_CHARS = 240_000;
const CHUNK_SIZE_CHARS = 450_000;

type StorageMode = 'turso-r2' | 'turso' | 'firebase';

let cachedStorageModePromise: Promise<StorageMode> | null = null;

export function getActiveStorageMode(): Promise<StorageMode> {
  if (!cachedStorageModePromise) {
    cachedStorageModePromise = fetch('/api/storage/mode')
      .then((r) => (r.ok ? r.json() : { mode: 'firebase' }))
      .then((d) => {
        if (d?.mode === 'turso-r2' || d?.mode === 'turso') return d.mode as StorageMode;
        return 'firebase';
      })
      .catch(() => 'firebase');
  }
  return cachedStorageModePromise;
}

async function isTursoBackend(): Promise<boolean> {
  const mode = await getActiveStorageMode();
  return mode === 'turso-r2' || mode === 'turso';
}

async function buildAuthHeaders(user: User | null): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const activeUser = user ?? auth.currentUser;
  if (activeUser) {
    const token = await activeUser.getIdToken();
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function apiJson<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

function sanitizeTitle(title: string): string {
  const trimmed = title.trim();
  return (trimmed.length > 0 ? trimmed : 'Online Compiler').slice(0, 120);
}

function sanitizeOwnerName(user: User): string {
  const base = user.displayName?.trim() || 'Developer';
  return base.slice(0, 100);
}

function sanitizeNodeName(name: string): string {
  const cleaned = name.replace(/[\\/]/g, '_').trim();
  return (cleaned.length > 0 ? cleaned : 'untitled.txt').slice(0, 200);
}

function splitIntoChunks(content: string): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < content.length; offset += CHUNK_SIZE_CHARS) {
    chunks.push(content.slice(offset, offset + CHUNK_SIZE_CHARS));
  }
  return chunks;
}

function timestampToMs(val: unknown): number | undefined {
  if (
    val &&
    typeof val === 'object' &&
    'toMillis' in val &&
    typeof (val as Timestamp).toMillis === 'function'
  ) {
    return (val as Timestamp).toMillis();
  }
  return undefined;
}

export interface ProgressCallback {
  (progress: { completed: number; total: number; label: string }): void;
}

async function writeNodeChunks(
  projectId: string,
  nodeId: string,
  ownerId: string,
  isPublic: boolean,
  content: string,
  previousChunkCount: number,
  onProgress?: ProgressCallback
): Promise<{ inlineContent: string; chunkCount: number }> {
  if (content.length <= INLINE_MAX_CHARS) {
    if (previousChunkCount > 0) {
      await deleteNodeChunks(projectId, nodeId, ownerId);
    }
    return { inlineContent: content, chunkCount: 0 };
  }

  const chunks = splitIntoChunks(content);
  const chunksPath = `projects/${projectId}/nodes/${nodeId}/chunks`;

  try {
    const concurrency = 5;
    for (let i = 0; i < chunks.length; i += concurrency) {
      const slice = chunks.slice(i, i + concurrency);
      await Promise.all(
        slice.map((chunkText, idx) => {
          const chunkIndex = i + idx;
          const chunkRef = doc(
            db,
            'projects',
            projectId,
            'nodes',
            nodeId,
            'chunks',
            `chunk_${chunkIndex}`
          );
          return setDoc(chunkRef, {
            projectId,
            nodeId,
            ownerId,
            isPublic,
            index: chunkIndex,
            content: chunkText,
            createdAt: serverTimestamp(),
          });
        })
      );
      onProgress?.({
        completed: Math.min(i + slice.length, chunks.length),
        total: chunks.length,
        label: `Uploading chunks (${Math.min(i + slice.length, chunks.length)}/${chunks.length})`,
      });
    }

    if (previousChunkCount > chunks.length) {
      const batch = writeBatch(db);
      for (let i = chunks.length; i < previousChunkCount; i++) {
        batch.delete(doc(db, 'projects', projectId, 'nodes', nodeId, 'chunks', `chunk_${i}`));
      }
      await batch.commit();
    }

    return { inlineContent: '', chunkCount: chunks.length };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, chunksPath);
  }
}

async function deleteNodeChunks(
  projectId: string,
  nodeId: string,
  ownerId: string
): Promise<void> {
  const chunksPath = `projects/${projectId}/nodes/${nodeId}/chunks`;
  try {
    const q = query(
      collection(db, 'projects', projectId, 'nodes', nodeId, 'chunks'),
      where('ownerId', '==', ownerId)
    );
    const snap = await getDocs(q);
    if (snap.empty) return;
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = writeBatch(db);
      docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, chunksPath);
  }
}

export async function createHostedProject(
  user: User,
  params: {
    title: string;
    language: LanguageId;
    nodes: WorkspaceNode[];
    entryFileId: string;
    isPublic?: boolean;
  },
  onProgress?: ProgressCallback
): Promise<{ project: HostedProject; nodes: WorkspaceNode[] }> {
  const projectId = generateSafeId('prj');
  const isPublic = params.isPublic ?? true;
  const title = sanitizeTitle(params.title);
  const fileNodes = params.nodes.filter((n) => n.type === 'file');
  const entryFileId = params.nodes.some((n) => n.id === params.entryFileId && n.type === 'file')
    ? params.entryFileId
    : fileNodes[0]?.id ?? 'none';

  if (await isTursoBackend()) {
    onProgress?.({ completed: 1, total: 2, label: 'Uploading workspace to Turso & Cloudflare R2...' });
    const headers = await buildAuthHeaders(user);
    const result = await apiJson<{ project: HostedProject; nodes: WorkspaceNode[] }>(
      '/api/workspaces',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: projectId,
          title,
          language: params.language,
          entryFileId,
          isPublic,
          nodes: params.nodes.map((n) => ({
            id: n.id,
            parentId: n.parentId || 'root',
            name: n.name,
            type: n.type,
            content: n.type === 'file' ? n.content : '',
          })),
        }),
      }
    );
    onProgress?.({ completed: 2, total: 2, label: 'Saved' });
    return {
      project: result.project,
      nodes: result.nodes.map((n) => ({ ...n, dirty: false })),
    };
  }

  // Firebase Firestore mode
  const ownerName = sanitizeOwnerName(user);
  const totalBytes = fileNodes.reduce((acc, n) => acc + getUtf8ByteLength(n.content), 0);
  const projectPath = `projects/${projectId}`;
  try {
    await setDoc(doc(db, 'projects', projectId), {
      ownerId: user.uid,
      ownerName,
      title,
      language: params.language,
      entryFileId,
      isPublic,
      fileCount: fileNodes.length,
      totalBytes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, projectPath);
  }

  const savedNodes: WorkspaceNode[] = [];
  const ordered = [
    ...params.nodes.filter((n) => n.type === 'folder'),
    ...params.nodes.filter((n) => n.type === 'file'),
  ];

  for (let idx = 0; idx < ordered.length; idx++) {
    const node = ordered[idx];
    const safeName = sanitizeNodeName(node.name);
    const sizeBytes = node.type === 'file' ? getUtf8ByteLength(node.content) : 0;
    const isLarge = node.type === 'file' && node.content.length > INLINE_MAX_CHARS;
    const nodePath = `projects/${projectId}/nodes/${node.id}`;

    try {
      await setDoc(doc(db, 'projects', projectId, 'nodes', node.id), {
        projectId,
        ownerId: user.uid,
        isPublic,
        parentId: node.parentId || 'root',
        name: safeName,
        type: node.type,
        inlineContent: isLarge ? '' : node.type === 'file' ? node.content : '',
        chunkCount: isLarge ? Math.ceil(node.content.length / CHUNK_SIZE_CHARS) : 0,
        sizeBytes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, nodePath);
    }

    let finalChunkCount = 0;
    if (isLarge) {
      const chunkRes = await writeNodeChunks(
        projectId,
        node.id,
        user.uid,
        isPublic,
        node.content,
        0,
        onProgress
      );
      finalChunkCount = chunkRes.chunkCount;
    }

    savedNodes.push({
      ...node,
      projectId,
      ownerId: user.uid,
      isPublic,
      name: safeName,
      sizeBytes,
      chunkCount: finalChunkCount,
      contentLoaded: true,
      dirty: false,
    });

    onProgress?.({
      completed: idx + 1,
      total: ordered.length,
      label: `Saving ${safeName}`,
    });
  }

  return {
    project: {
      id: projectId,
      ownerId: user.uid,
      ownerName,
      title,
      language: params.language,
      entryFileId,
      isPublic,
      fileCount: fileNodes.length,
      totalBytes,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    },
    nodes: savedNodes,
  };
}

export async function updateProjectMetadata(
  projectId: string,
  updates: {
    title?: string;
    language?: LanguageId;
    entryFileId?: string;
    fileCount?: number;
    totalBytes?: number;
  }
): Promise<void> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(null);
    await apiJson(`/api/workspaces/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(updates),
    });
    return;
  }

  const projectPath = `projects/${projectId}`;
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (updates.title !== undefined) payload.title = sanitizeTitle(updates.title);
  if (updates.language !== undefined) payload.language = updates.language;
  if (updates.entryFileId !== undefined) payload.entryFileId = updates.entryFileId;
  if (updates.fileCount !== undefined) payload.fileCount = updates.fileCount;
  if (updates.totalBytes !== undefined) payload.totalBytes = updates.totalBytes;

  try {
    await updateDoc(doc(db, 'projects', projectId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, projectPath);
  }
}

export async function createCloudNode(
  user: User,
  project: HostedProject,
  node: {
    id?: string;
    parentId: string;
    name: string;
    type: 'file' | 'folder';
    content?: string;
  },
  onProgress?: ProgressCallback
): Promise<WorkspaceNode> {
  const nodeId = node.id ?? generateSafeId('node');
  const safeName = sanitizeNodeName(node.name);
  const content = node.type === 'file' ? node.content ?? '' : '';

  if (await isTursoBackend()) {
    onProgress?.({ completed: 1, total: 2, label: `Uploading ${safeName}...` });
    const headers = await buildAuthHeaders(user);
    const data = await apiJson<{ node: WorkspaceNode }>(
      `/api/workspaces/${encodeURIComponent(project.id)}/nodes`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: nodeId,
          parentId: node.parentId || 'root',
          name: safeName,
          type: node.type,
          content,
        }),
      }
    );
    onProgress?.({ completed: 2, total: 2, label: `Uploaded ${safeName}` });
    return { ...data.node, dirty: false };
  }

  const sizeBytes = node.type === 'file' ? getUtf8ByteLength(content) : 0;
  const isLarge = node.type === 'file' && content.length > INLINE_MAX_CHARS;
  const plannedChunkCount = isLarge ? Math.ceil(content.length / CHUNK_SIZE_CHARS) : 0;
  const nodePath = `projects/${project.id}/nodes/${nodeId}`;

  try {
    await setDoc(doc(db, 'projects', project.id, 'nodes', nodeId), {
      projectId: project.id,
      ownerId: user.uid,
      isPublic: project.isPublic,
      parentId: node.parentId || 'root',
      name: safeName,
      type: node.type,
      inlineContent: isLarge ? '' : content,
      chunkCount: plannedChunkCount,
      sizeBytes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, nodePath);
  }

  let finalChunkCount = 0;
  if (isLarge) {
    const res = await writeNodeChunks(
      project.id,
      nodeId,
      user.uid,
      project.isPublic,
      content,
      0,
      onProgress
    );
    finalChunkCount = res.chunkCount;
  }

  return {
    id: nodeId,
    projectId: project.id,
    ownerId: user.uid,
    isPublic: project.isPublic,
    parentId: node.parentId || 'root',
    name: safeName,
    type: node.type,
    content,
    contentLoaded: true,
    chunkCount: finalChunkCount,
    sizeBytes,
    dirty: false,
  };
}

export async function saveCloudFileContent(
  user: User,
  project: HostedProject,
  node: WorkspaceNode,
  newContent: string,
  onProgress?: ProgressCallback
): Promise<{ chunkCount: number; sizeBytes: number }> {
  if (await isTursoBackend()) {
    onProgress?.({ completed: 1, total: 2, label: `Saving ${node.name}...` });
    const headers = await buildAuthHeaders(user);
    const saved = await apiJson<{ chunkCount: number; sizeBytes: number }>(
      `/api/workspaces/${encodeURIComponent(project.id)}/nodes/${encodeURIComponent(node.id)}/content`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: newContent }),
      }
    );
    onProgress?.({ completed: 2, total: 2, label: `Saved ${node.name}` });
    return saved;
  }

  const sizeBytes = getUtf8ByteLength(newContent);
  const chunkRes = await writeNodeChunks(
    project.id,
    node.id,
    user.uid,
    project.isPublic,
    newContent,
    node.chunkCount,
    onProgress
  );

  const nodePath = `projects/${project.id}/nodes/${node.id}`;
  try {
    await updateDoc(doc(db, 'projects', project.id, 'nodes', node.id), {
      inlineContent: chunkRes.inlineContent,
      chunkCount: chunkRes.chunkCount,
      sizeBytes,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, nodePath);
  }

  return { chunkCount: chunkRes.chunkCount, sizeBytes };
}

export async function renameOrMoveCloudNode(
  projectId: string,
  nodeId: string,
  updates: { name?: string; parentId?: string }
): Promise<void> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(null);
    await apiJson(
      `/api/workspaces/${encodeURIComponent(projectId)}/nodes/${encodeURIComponent(nodeId)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify(updates),
      }
    );
    return;
  }

  const nodePath = `projects/${projectId}/nodes/${nodeId}`;
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (updates.name !== undefined) payload.name = sanitizeNodeName(updates.name);
  if (updates.parentId !== undefined) payload.parentId = updates.parentId;
  try {
    await updateDoc(doc(db, 'projects', projectId, 'nodes', nodeId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, nodePath);
  }
}

export async function deleteCloudNodesRecursive(
  projectId: string,
  ownerId: string,
  nodeIdsToDelete: string[],
  allNodes: WorkspaceNode[]
): Promise<void> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(null);
    await apiJson(`/api/workspaces/${encodeURIComponent(projectId)}/nodes/delete-batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeIds: nodeIdsToDelete }),
    });
    return;
  }

  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
  for (const nodeId of nodeIdsToDelete) {
    const node = nodeMap.get(nodeId);
    if (node && node.type === 'file' && node.chunkCount > 0) {
      await deleteNodeChunks(projectId, nodeId, ownerId);
    }
    const nodePath = `projects/${projectId}/nodes/${nodeId}`;
    try {
      await deleteDoc(doc(db, 'projects', projectId, 'nodes', nodeId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, nodePath);
    }
  }
}

export async function loadProjectById(
  projectId: string,
  currentUser: User | null
): Promise<{ project: HostedProject; nodes: WorkspaceNode[] } | null> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(currentUser);
    const res = await fetch(`/api/workspaces/${encodeURIComponent(projectId)}`, {
      method: 'GET',
      headers,
    });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) {
      throw new Error(`Failed to load workspace (${res.status})`);
    }
    const data = (await res.json()) as { project: HostedProject; nodes: WorkspaceNode[] };
    return {
      project: data.project,
      nodes: data.nodes.map((n) => ({ ...n, dirty: false })),
    };
  }

  const projectPath = `projects/${projectId}`;
  let projectSnap;
  try {
    projectSnap = await getDoc(doc(db, 'projects', projectId));
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes('permission')) {
      return null;
    }
    handleFirestoreError(error, OperationType.GET, projectPath);
  }

  if (!projectSnap.exists()) {
    return null;
  }

  const pData = projectSnap.data();
  const project: HostedProject = {
    id: projectSnap.id,
    ownerId: String(pData.ownerId ?? ''),
    ownerName: String(pData.ownerName ?? 'Developer'),
    title: String(pData.title ?? 'Online Compiler'),
    language: (pData.language as LanguageId) ?? 'java',
    entryFileId: String(pData.entryFileId ?? 'none'),
    isPublic: Boolean(pData.isPublic),
    fileCount: Number(pData.fileCount ?? 0),
    totalBytes: Number(pData.totalBytes ?? 0),
    createdAtMs: timestampToMs(pData.createdAt),
    updatedAtMs: timestampToMs(pData.updatedAt),
  };

  const isOwner = Boolean(currentUser && currentUser.uid === project.ownerId);
  const nodesPath = `projects/${projectId}/nodes`;
  try {
    const nodesQuery = isOwner
      ? query(
          collection(db, 'projects', projectId, 'nodes'),
          where('ownerId', '==', currentUser!.uid)
        )
      : query(collection(db, 'projects', projectId, 'nodes'), where('isPublic', '==', true));

    const nodesSnap = await getDocs(nodesQuery);
    const nodes: WorkspaceNode[] = nodesSnap.docs.map((d) => {
      const data = d.data();
      const chunkCount = Number(data.chunkCount ?? 0);
      const inlineContent = String(data.inlineContent ?? '');
      return {
        id: d.id,
        projectId,
        ownerId: String(data.ownerId ?? project.ownerId),
        isPublic: Boolean(data.isPublic),
        parentId: String(data.parentId ?? 'root'),
        name: String(data.name ?? 'untitled'),
        type: data.type === 'folder' ? 'folder' : 'file',
        content: inlineContent,
        contentLoaded: data.type === 'folder' || chunkCount === 0,
        chunkCount,
        sizeBytes: Number(data.sizeBytes ?? getUtf8ByteLength(inlineContent)),
        dirty: false,
      };
    });

    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return { project, nodes };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, nodesPath);
  }
}

export async function loadNodeChunkedContent(
  projectId: string,
  node: WorkspaceNode,
  currentUser: User | null
): Promise<string> {
  if (node.type === 'folder' || node.contentLoaded) {
    return node.content;
  }

  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(currentUser);
    const data = await apiJson<{ content: string }>(
      `/api/workspaces/${encodeURIComponent(projectId)}/nodes/${encodeURIComponent(node.id)}/content`,
      { method: 'GET', headers }
    );
    return data.content;
  }

  if (node.chunkCount === 0) {
    return node.content;
  }

  const isOwner = Boolean(currentUser && currentUser.uid === node.ownerId);
  const chunksPath = `projects/${projectId}/nodes/${node.id}/chunks`;
  try {
    const chunksQuery = isOwner
      ? query(
          collection(db, 'projects', projectId, 'nodes', node.id, 'chunks'),
          where('ownerId', '==', currentUser!.uid)
        )
      : query(
          collection(db, 'projects', projectId, 'nodes', node.id, 'chunks'),
          where('isPublic', '==', true)
        );
    const snap = await getDocs(chunksQuery);
    const sorted = snap.docs
      .map((d) => d.data())
      .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
    return sorted.map((c) => String(c.content ?? '')).join('');
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, chunksPath);
  }
}

export async function listOwnerProjects(user: User): Promise<HostedProject[]> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(user);
    const data = await apiJson<{ projects: HostedProject[] }>('/api/workspaces', {
      method: 'GET',
      headers,
    });
    return data.projects;
  }

  const projectsPath = 'projects';
  try {
    const q = query(collection(db, 'projects'), where('ownerId', '==', user.uid));
    const snap = await getDocs(q);
    const projects: HostedProject[] = snap.docs.map((d) => {
      const pData = d.data();
      return {
        id: d.id,
        ownerId: String(pData.ownerId ?? user.uid),
        ownerName: String(pData.ownerName ?? 'Developer'),
        title: String(pData.title ?? 'Online Compiler'),
        language: (pData.language as LanguageId) ?? 'java',
        entryFileId: String(pData.entryFileId ?? 'none'),
        isPublic: Boolean(pData.isPublic),
        fileCount: Number(pData.fileCount ?? 0),
        totalBytes: Number(pData.totalBytes ?? 0),
        createdAtMs: timestampToMs(pData.createdAt),
        updatedAtMs: timestampToMs(pData.updatedAt),
      };
    });
    projects.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
    return projects;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, projectsPath);
  }
}

export async function setProjectPublicVisibility(
  user: User,
  projectId: string,
  nodes: WorkspaceNode[],
  isPublic: boolean
): Promise<void> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(user);
    await apiJson(`/api/workspaces/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ isPublic }),
    });
    return;
  }

  const projectPath = `projects/${projectId}`;
  try {
    await updateDoc(doc(db, 'projects', projectId), {
      isPublic,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, projectPath);
  }

  for (const node of nodes) {
    const nodePath = `projects/${projectId}/nodes/${node.id}`;
    try {
      await updateDoc(doc(db, 'projects', projectId, 'nodes', node.id), {
        isPublic,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, nodePath);
    }

    if (node.type === 'file' && node.chunkCount > 0) {
      const chunksPath = `projects/${projectId}/nodes/${node.id}/chunks`;
      try {
        const q = query(
          collection(db, 'projects', projectId, 'nodes', node.id, 'chunks'),
          where('ownerId', '==', user.uid)
        );
        const snap = await getDocs(q);
        for (let i = 0; i < snap.docs.length; i += 400) {
          const batch = writeBatch(db);
          snap.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, { isPublic }));
          await batch.commit();
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, chunksPath);
      }
    }
  }
}

export async function deleteHostedProject(user: User, projectId: string): Promise<void> {
  if (await isTursoBackend()) {
    const headers = await buildAuthHeaders(user);
    await apiJson(`/api/workspaces/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      headers,
    });
    return;
  }

  const nodesPath = `projects/${projectId}/nodes`;
  try {
    const nodesSnap = await getDocs(
      query(collection(db, 'projects', projectId, 'nodes'), where('ownerId', '==', user.uid))
    );
    for (const nodeDoc of nodesSnap.docs) {
      const data = nodeDoc.data();
      if (Number(data.chunkCount ?? 0) > 0) {
        await deleteNodeChunks(projectId, nodeDoc.id, user.uid);
      }
      await deleteDoc(nodeDoc.ref);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, nodesPath);
  }

  const projectPath = `projects/${projectId}`;
  try {
    await deleteDoc(doc(db, 'projects', projectId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, projectPath);
  }
}
