import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import JSZip from 'jszip';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  CornerDownLeft,
  Download,
  Eraser,
  FileCode2,
  FilePlus,
  FileUp,
  Folder,
  FolderKanban,
  FolderPlus,
  LayoutGrid,
  Loader2,
  LogIn,
  LogOut,
  Play,
  Plus,
  Save,
  Settings,
  Share2,
  Square,
  Terminal,
  Upload,
  X,
} from 'lucide-react';
import { auth, signInWithGoogle, signOutUser } from './lib/firebase';
import {
  createCloudNode,
  createHostedProject,
  deleteCloudNodesRecursive,
  deleteHostedProject,
  listOwnerProjects,
  loadNodeChunkedContent,
  loadProjectById,
  renameOrMoveCloudNode,
  saveCloudFileContent,
  setProjectPublicVisibility,
  updateProjectMetadata,
} from './lib/workspaceService';
import {
  buildNodeRelativePath,
  formatBytes,
  generateSafeId,
  getUtf8ByteLength,
  LANGUAGES,
  type EditorSettings,
  type ExecutionResponse,
  type HostedProject,
  type LanguageId,
  type WorkspaceNode,
} from './types';
import { CodeEditorPane } from './components/CodeEditorPane';
import { FileTreeSidebar } from './components/FileTreeSidebar';
import { ShareModal } from './components/ShareModal';
import { ProjectsDrawer } from './components/ProjectsDrawer';
import { SettingsModal } from './components/SettingsModal';

function createDefaultDraft(language: LanguageId = 'java'): {
  nodes: WorkspaceNode[];
  entryFileId: string;
} {
  const lang = LANGUAGES[language];
  const nodeId = generateSafeId('node');
  const node: WorkspaceNode = {
    id: nodeId,
    projectId: 'local_draft',
    ownerId: 'local',
    isPublic: true,
    parentId: 'root',
    name: lang.defaultFileName,
    type: 'file',
    content: lang.starterCode,
    contentLoaded: true,
    chunkCount: 0,
    sizeBytes: getUtf8ByteLength(lang.starterCode),
    dirty: false,
  };
  return { nodes: [node], entryFileId: nodeId };
}

function getProjectIdFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('p');
  if (!raw || !/^[a-zA-Z0-9_-]{1,128}$/.test(raw)) return null;
  return raw;
}

function setProjectIdInUrl(projectId: string | null) {
  const url = new URL(window.location.href);
  if (projectId) {
    url.searchParams.set('p', projectId);
  } else {
    url.searchParams.delete('p');
  }
  window.history.replaceState({}, '', url.toString());
}

function parseCliArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const matches = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) return [];
  return matches.map((m) => m.replace(/^["']|["']$/g, ''));
}

function SunriseLogo() {
  return (
    <svg
      width="28"
      height="24"
      viewBox="0 0 32 26"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M16 3V6.5M6.8 6.8L9.3 9.3M25.2 6.8L22.7 9.3M3 16H6.5M25.5 16H29"
        stroke="#f97316"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M9.5 18.5C9.5 14.91 12.41 12 16 12C19.59 12 22.5 14.91 22.5 18.5"
        stroke="#f97316"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M5 21.5H27"
        stroke="#f97316"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M9 24.5H23"
        stroke="#fb923c"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function LanguageBadgeIcon({ language }: { language: LanguageId }) {
  if (language === 'java') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M17 8h1a4 4 0 0 1 0 8h-1M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V8Z"
          stroke="#ea580c"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M6 2v2M10 2v2M14 2v2" stroke="#2563eb" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <Code2
      className="w-3.5 h-3.5 shrink-0"
      style={{ color: LANGUAGES[language].accentColor }}
    />
  );
}

export default function App() {
  // Auth state
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);

  // Project & files state
  const initialDraft = useMemo(() => createDefaultDraft('java'), []);
  const [hostedProject, setHostedProject] = useState<HostedProject | null>(null);
  const [projectTitle, setProjectTitle] = useState('Online Compiler');
  const [editingTitle, setEditingTitle] = useState(false);
  const [language, setLanguage] = useState<LanguageId>('java');
  const [showLangMenu, setShowLangMenu] = useState(false);
  const [nodes, setNodes] = useState<WorkspaceNode[]>(initialDraft.nodes);
  const [entryFileId, setEntryFileId] = useState<string>(initialDraft.entryFileId);
  const [openTabIds, setOpenTabIds] = useState<string[]>([initialDraft.entryFileId]);
  const [activeFileId, setActiveFileId] = useState<string | null>(initialDraft.entryFileId);
  const [selectedFolderId, setSelectedFolderId] = useState<string>('root');
  const [loadingProject, setLoadingProject] = useState<boolean>(Boolean(getProjectIdFromUrl()));
  const [projectLoadError, setProjectLoadError] = useState<string | null>(null);
  const [loadingFileId, setLoadingFileId] = useState<string | null>(null);

  // Layout & panels state
  const [showSidebar, setShowSidebar] = useState<boolean>(false);
  const [splitPercent, setSplitPercent] = useState<number>(58);
  const [rightMainTab, setRightMainTab] = useState<'io' | 'files'>('io');
  const [optionsSubTab, setOptionsSubTab] = useState<'stdin' | 'files'>('stdin');
  const [optionsExpanded, setOptionsExpanded] = useState<boolean>(true);
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });

  // Execution state
  const [stdinValue, setStdinValue] = useState('');
  const [cliArgsInput, setCliArgsInput] = useState('');
  const [interactiveMode, setInteractiveMode] = useState(true);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [terminalEntries, setTerminalEntries] = useState<
    Array<{ kind: 'stdout' | 'stderr' | 'stdin' | 'compiler'; text: string }>
  >([]);
  const [liveInput, setLiveInput] = useState('');
  const [interactiveExitInfo, setInteractiveExitInfo] = useState<{
    exitCode: number;
    executionTimeMs: number;
    runtimeLabel: string;
  } | null>(null);
  const [interactiveFallbackNotice, setInteractiveFallbackNotice] = useState<string | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutionResponse | null>(null);
  const [execError, setExecError] = useState<string | null>(null);

  // Cloud / modal / feedback state
  const [isSaving, setIsSaving] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    completed: number;
    total: number;
    label: string;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('Ready');
  const [toast, setToast] = useState<{ text: string; kind: 'info' | 'success' | 'error' } | null>(
    null
  );
  const [showShareModal, setShowShareModal] = useState(false);
  const [updatingVisibility, setUpdatingVisibility] = useState(false);
  const [showProjectsDrawer, setShowProjectsDrawer] = useState(false);
  const [ownerProjects, setOwnerProjects] = useState<HostedProject[]>([]);
  const [loadingProjectsList, setLoadingProjectsList] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const [settings, setSettings] = useState<EditorSettings>({
    fontSize: 13.5,
    tabSize: 4,
    wordWrap: false,
    darkTheme: false,
  });

  // Refs for hidden upload inputs & split dragging
  const fileUploadInputRef = useRef<HTMLInputElement | null>(null);
  const folderUploadInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetFolderRef = useRef<string>('root');
  const workspaceContainerRef = useRef<HTMLDivElement | null>(null);
  const isDraggingSplitRef = useRef<boolean>(false);
  const toastTimerRef = useRef<number | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const liveInputRef = useRef<HTMLInputElement | null>(null);
  const outputScrollRef = useRef<HTMLDivElement | null>(null);

  const showToast = useCallback((text: string, kind: 'info' | 'success' | 'error' = 'info') => {
    setToast({ text, kind });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  // Derived permissions
  const isOwnerOfHosted = Boolean(hostedProject && user && hostedProject.ownerId === user.uid);
  const isReadOnlySharedView = Boolean(hostedProject && (!user || hostedProject.ownerId !== user.uid));
  const canEdit = !isReadOnlySharedView;

  const activeFile = useMemo(
    () => nodes.find((n) => n.id === activeFileId && n.type === 'file') ?? null,
    [nodes, activeFileId]
  );

  const fileNodes = useMemo(() => nodes.filter((n) => n.type === 'file'), [nodes]);
  const totalBytes = useMemo(
    () => fileNodes.reduce((sum, f) => sum + f.sizeBytes, 0),
    [fileNodes]
  );
  const hasUnsavedChanges = useMemo(
    () => Boolean(hostedProject && isOwnerOfHosted && nodes.some((n) => n.dirty)),
    [hostedProject, isOwnerOfHosted, nodes]
  );

  // Sync dark theme class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (settings.darkTheme) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [settings.darkTheme]);

  // Listen for Firebase Auth state
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  // Load a hosted project by ID (either from URL ?p= or Projects Drawer)
  const openHostedProject = useCallback(
    async (projectId: string, activeUser: User | null) => {
      setLoadingProject(true);
      setProjectLoadError(null);
      setStatusMessage('Loading workspace...');
      try {
        const result = await loadProjectById(projectId, activeUser);
        if (!result) {
          setProjectLoadError(
            'This shared workspace was not found or is currently set to private by its owner.'
          );
          setHostedProject(null);
          setStatusMessage('Ready');
          return;
        }

        const { project, nodes: loadedNodes } = result;
        setHostedProject(project);
        setProjectTitle(project.title);
        setLanguage(project.language);
        setNodes(loadedNodes);
        setEntryFileId(project.entryFileId);
        setProjectIdInUrl(project.id);
        setExecutionResult(null);
        setExecError(null);

        const files = loadedNodes.filter((n) => n.type === 'file');
        const folders = loadedNodes.filter((n) => n.type === 'folder');
        const preferredFile =
          files.find((f) => f.id === project.entryFileId) ?? files[0] ?? null;

        if (preferredFile) {
          setOpenTabIds([preferredFile.id]);
          setActiveFileId(preferredFile.id);
          // Load chunked content immediately if the entry file is large
          if (!preferredFile.contentLoaded && preferredFile.chunkCount > 0) {
            setLoadingFileId(preferredFile.id);
            const assembled = await loadNodeChunkedContent(project.id, preferredFile, activeUser);
            setNodes((prev) =>
              prev.map((n) =>
                n.id === preferredFile.id
                  ? { ...n, content: assembled, contentLoaded: true }
                  : n
              )
            );
            setLoadingFileId(null);
          }
        } else {
          setOpenTabIds([]);
          setActiveFileId(null);
        }

        // Auto-expand sidebar when workspace has folders or multiple files so viewers immediately see structure
        if (folders.length > 0 || files.length > 1) {
          setShowSidebar(true);
        }
        setStatusMessage('Ready');
      } catch (err) {
        console.error(err);
        setProjectLoadError('Failed to load workspace. Please refresh and try again.');
        setStatusMessage('Error');
      } finally {
        setLoadingProject(false);
      }
    },
    []
  );

  // Initial URL load once auth state is settled
  useEffect(() => {
    if (!authReady) return;
    const urlProjectId = getProjectIdFromUrl();
    if (urlProjectId) {
      openHostedProject(urlProjectId, user);
    } else {
      setLoadingProject(false);
    }
  }, [authReady, user?.uid, openHostedProject]);

  // Ensure file content is loaded (for large chunked files)
  const ensureFileLoaded = useCallback(
    async (node: WorkspaceNode): Promise<string> => {
      if (node.contentLoaded || node.chunkCount === 0 || !hostedProject) {
        return node.content;
      }
      setLoadingFileId(node.id);
      try {
        const content = await loadNodeChunkedContent(hostedProject.id, node, user);
        setNodes((prev) =>
          prev.map((n) => (n.id === node.id ? { ...n, content, contentLoaded: true } : n))
        );
        return content;
      } finally {
        setLoadingFileId(null);
      }
    },
    [hostedProject, user]
  );

  const handleSelectFile = useCallback(
    async (nodeId: string) => {
      const target = nodes.find((n) => n.id === nodeId && n.type === 'file');
      if (!target) return;
      setActiveFileId(nodeId);
      setOpenTabIds((prev) => (prev.includes(nodeId) ? prev : [...prev, nodeId]));
      if (!target.contentLoaded && target.chunkCount > 0) {
        await ensureFileLoaded(target);
      }
    },
    [nodes, ensureFileLoaded]
  );

  const handleCloseTab = (nodeId: string) => {
    setOpenTabIds((prev) => {
      const next = prev.filter((id) => id !== nodeId);
      if (activeFileId === nodeId) {
        setActiveFileId(next[next.length - 1] ?? null);
      }
      return next;
    });
  };

  // Sign in / Sign out
  const handleLogin = async (): Promise<User | null> => {
    try {
      const cred = await signInWithGoogle();
      showToast(`Signed in as ${cred.user.displayName || 'Developer'}`, 'success');
      return cred.user;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign-in cancelled.';
      if (!msg.includes('popup-closed-by-user')) {
        showToast('Unable to sign in. Please try again.', 'error');
      }
      return null;
    }
  };

  const handleLogout = async () => {
    await signOutUser();
    setShowUserMenu(false);
    showToast('Signed out', 'info');
  };

  // Switch language (owner/draft only)
  const handleLanguageChange = async (nextLang: LanguageId) => {
    setShowLangMenu(false);
    if (!canEdit || nextLang === language) return;

    // If local draft with untouched default starter, swap starter template cleanly
    const isSingleUntouchedDefault =
      !hostedProject &&
      nodes.length === 1 &&
      nodes[0].name === LANGUAGES[language].defaultFileName &&
      nodes[0].content === LANGUAGES[language].starterCode;

    setLanguage(nextLang);
    if (isSingleUntouchedDefault) {
      const fresh = createDefaultDraft(nextLang);
      setNodes(fresh.nodes);
      setEntryFileId(fresh.entryFileId);
      setOpenTabIds([fresh.entryFileId]);
      setActiveFileId(fresh.entryFileId);
      setExecutionResult(null);
      setExecError(null);
    } else if (hostedProject && isOwnerOfHosted) {
      await updateProjectMetadata(hostedProject.id, { language: nextLang });
      setHostedProject((prev) => (prev ? { ...prev, language: nextLang } : prev));
    }
  };

  // Start fresh workspace (+ New)
  const handleNewWorkspace = () => {
    const fresh = createDefaultDraft(language);
    setHostedProject(null);
    setProjectTitle('Online Compiler');
    setNodes(fresh.nodes);
    setEntryFileId(fresh.entryFileId);
    setOpenTabIds([fresh.entryFileId]);
    setActiveFileId(fresh.entryFileId);
    setSelectedFolderId('root');
    setExecutionResult(null);
    setExecError(null);
    setProjectLoadError(null);
    setProjectIdInUrl(null);
    showToast('Started a fresh workspace', 'info');
  };

  // Save / Host project to Firestore
  const handleSaveOrHost = useCallback(
    async (openShareAfter = false) => {
      if (isReadOnlySharedView) {
        showToast('Shared workspaces are read-only.', 'info');
        return;
      }

      let activeUser = user;
      if (!activeUser) {
        activeUser = await handleLogin();
        if (!activeUser) return;
      }

      setIsSaving(true);
      setStatusMessage('Saving...');
      try {
        if (!hostedProject) {
          // Host new project in cloud
          const result = await createHostedProject(
            activeUser,
            {
              title: projectTitle,
              language,
              nodes,
              entryFileId,
              isPublic: true,
            },
            (p) => setUploadProgress(p)
          );
          setHostedProject(result.project);
          setNodes(result.nodes);
          setProjectIdInUrl(result.project.id);
          setStatusMessage('Saved');
          showToast('Workspace hosted! Shareable link is ready.', 'success');
          if (openShareAfter) {
            setShowShareModal(true);
          }
        } else {
          // Persist all dirty files + metadata
          const dirtyFiles = nodes.filter((n) => n.type === 'file' && n.dirty);
          let updatedNodes = [...nodes];
          for (const file of dirtyFiles) {
            const saved = await saveCloudFileContent(
              activeUser,
              hostedProject,
              file,
              file.content,
              (p) => setUploadProgress(p)
            );
            updatedNodes = updatedNodes.map((n) =>
              n.id === file.id
                ? {
                    ...n,
                    chunkCount: saved.chunkCount,
                    sizeBytes: saved.sizeBytes,
                    dirty: false,
                  }
                : n
            );
          }

          const updatedFileNodes = updatedNodes.filter((n) => n.type === 'file');
          const nextTotalBytes = updatedFileNodes.reduce((sum, f) => sum + f.sizeBytes, 0);
          await updateProjectMetadata(hostedProject.id, {
            title: projectTitle,
            language,
            entryFileId: entryFileId || 'none',
            fileCount: updatedFileNodes.length,
            totalBytes: nextTotalBytes,
          });

          setNodes(updatedNodes);
          setHostedProject((prev) =>
            prev
              ? {
                  ...prev,
                  title: projectTitle,
                  language,
                  entryFileId,
                  fileCount: updatedFileNodes.length,
                  totalBytes: nextTotalBytes,
                }
              : prev
          );
          setStatusMessage('Saved');
          showToast('All changes saved to cloud', 'success');
          if (openShareAfter) {
            setShowShareModal(true);
          }
        }
      } catch (err) {
        console.error(err);
        setStatusMessage('Save failed');
        showToast('Failed to save changes. Please retry.', 'error');
      } finally {
        setIsSaving(false);
        setUploadProgress(null);
      }
    },
    [
      isReadOnlySharedView,
      user,
      hostedProject,
      projectTitle,
      language,
      nodes,
      entryFileId,
      showToast,
    ]
  );

  // Open Share Modal (auto-hosts first if unsaved!)
  const handleShareClick = async () => {
    if (hostedProject) {
      if (isOwnerOfHosted && hasUnsavedChanges) {
        await handleSaveOrHost(true);
      } else {
        setShowShareModal(true);
      }
      return;
    }
    await handleSaveOrHost(true);
  };

  // Toggle Public/Private on hosted project
  const handleTogglePublic = async (nextPublic: boolean) => {
    if (!user || !hostedProject || !isOwnerOfHosted) return;
    setUpdatingVisibility(true);
    try {
      await setProjectPublicVisibility(user, hostedProject.id, nodes, nextPublic);
      setHostedProject((prev) => (prev ? { ...prev, isPublic: nextPublic } : prev));
      setNodes((prev) => prev.map((n) => ({ ...n, isPublic: nextPublic })));
      showToast(
        nextPublic ? 'Public share link enabled' : 'Workspace set to private',
        'success'
      );
    } catch (err) {
      console.error(err);
      showToast('Failed to update sharing visibility', 'error');
    } finally {
      setUpdatingVisibility(false);
    }
  };

  // Open My Hosted Projects drawer
  const handleOpenProjectsDrawer = async () => {
    let activeUser = user;
    if (!activeUser) {
      activeUser = await handleLogin();
      if (!activeUser) return;
    }
    setShowProjectsDrawer(true);
    setLoadingProjectsList(true);
    try {
      const list = await listOwnerProjects(activeUser);
      setOwnerProjects(list);
    } catch (err) {
      console.error(err);
      showToast('Could not load saved workspaces', 'error');
    } finally {
      setLoadingProjectsList(false);
    }
  };

  const handleDeleteHostedProject = async (projectId: string) => {
    if (!user) return;
    try {
      await deleteHostedProject(user, projectId);
      setOwnerProjects((prev) => prev.filter((p) => p.id !== projectId));
      if (hostedProject?.id === projectId) {
        handleNewWorkspace();
      }
      showToast('Workspace deleted', 'info');
    } catch (err) {
      console.error(err);
      showToast('Failed to delete workspace', 'error');
    }
  };

  // File & Folder operations
  const handleCodeChange = useCallback(
    (nextValue: string) => {
      if (!canEdit || !activeFileId) return;
      const bytes = getUtf8ByteLength(nextValue);
      setNodes((prev) =>
        prev.map((n) =>
          n.id === activeFileId ? { ...n, content: nextValue, sizeBytes: bytes, dirty: true } : n
        )
      );
      setStatusMessage('Modified');
    },
    [canEdit, activeFileId]
  );

  const handleCreateFile = async (parentId: string, name: string) => {
    if (!canEdit) return;
    const cleanName = name.replace(/[\\/]/g, '_').trim();
    if (!cleanName) return;

    const existingDuplicate = nodes.find(
      (n) => n.parentId === parentId && n.name.toLowerCase() === cleanName.toLowerCase()
    );
    if (existingDuplicate) {
      showToast(`"${cleanName}" already exists in this folder.`, 'error');
      return;
    }

    const defaultContent = cleanName.endsWith('.java')
      ? `public class ${cleanName.replace(/\.java$/i, '').replace(/[^A-Za-z0-9_]/g, '') || 'Helper'} {\n  \n}\n`
      : '';

    let createdNode: WorkspaceNode;
    if (hostedProject && user && isOwnerOfHosted) {
      createdNode = await createCloudNode(user, hostedProject, {
        parentId,
        name: cleanName,
        type: 'file',
        content: defaultContent,
      });
      const nextFiles = [...fileNodes, createdNode];
      const nextBytes = nextFiles.reduce((s, f) => s + f.sizeBytes, 0);
      await updateProjectMetadata(hostedProject.id, {
        fileCount: nextFiles.length,
        totalBytes: nextBytes,
      });
      setHostedProject((prev) =>
        prev ? { ...prev, fileCount: nextFiles.length, totalBytes: nextBytes } : prev
      );
    } else {
      createdNode = {
        id: generateSafeId('node'),
        projectId: 'local_draft',
        ownerId: user?.uid ?? 'local',
        isPublic: true,
        parentId,
        name: cleanName,
        type: 'file',
        content: defaultContent,
        contentLoaded: true,
        chunkCount: 0,
        sizeBytes: getUtf8ByteLength(defaultContent),
        dirty: false,
      };
    }

    setNodes((prev) => [...prev, createdNode]);
    setOpenTabIds((prev) => [...prev, createdNode.id]);
    setActiveFileId(createdNode.id);
    setShowSidebar(true);
    if (!entryFileId || !nodes.some((n) => n.id === entryFileId && n.type === 'file')) {
      setEntryFileId(createdNode.id);
    }
    showToast(`Created ${cleanName}`, 'success');
  };

  const handleCreateFolder = async (parentId: string, name: string) => {
    if (!canEdit) return;
    const cleanName = name.replace(/[\\/]/g, '_').trim();
    if (!cleanName) return;

    const existingDuplicate = nodes.find(
      (n) => n.parentId === parentId && n.name.toLowerCase() === cleanName.toLowerCase()
    );
    if (existingDuplicate) {
      showToast(`Folder "${cleanName}" already exists here.`, 'error');
      return;
    }

    let createdFolder: WorkspaceNode;
    if (hostedProject && user && isOwnerOfHosted) {
      createdFolder = await createCloudNode(user, hostedProject, {
        parentId,
        name: cleanName,
        type: 'folder',
      });
    } else {
      createdFolder = {
        id: generateSafeId('node'),
        projectId: 'local_draft',
        ownerId: user?.uid ?? 'local',
        isPublic: true,
        parentId,
        name: cleanName,
        type: 'folder',
        content: '',
        contentLoaded: true,
        chunkCount: 0,
        sizeBytes: 0,
        dirty: false,
      };
    }

    setNodes((prev) => [...prev, createdFolder]);
    setSelectedFolderId(createdFolder.id);
    setShowSidebar(true);
    showToast(`Created folder "${cleanName}"`, 'success');
  };

  const handleRenameNode = async (nodeId: string, newName: string) => {
    if (!canEdit) return;
    const cleanName = newName.replace(/[\\/]/g, '_').trim();
    if (!cleanName) return;

    setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, name: cleanName } : n)));
    if (hostedProject && isOwnerOfHosted) {
      await renameOrMoveCloudNode(hostedProject.id, nodeId, { name: cleanName });
    }
    showToast(`Renamed to ${cleanName}`, 'info');
  };

  const handleDeleteNode = async (nodeId: string) => {
    if (!canEdit) return;
    // Collect node + all recursive descendants
    const toDelete = new Set<string>([nodeId]);
    let added = true;
    while (added) {
      added = false;
      for (const n of nodes) {
        if (!toDelete.has(n.id) && toDelete.has(n.parentId)) {
          toDelete.add(n.id);
          added = true;
        }
      }
    }

    const remaining = nodes.filter((n) => !toDelete.has(n.id));
    const remainingFiles = remaining.filter((n) => n.type === 'file');

    if (hostedProject && user && isOwnerOfHosted) {
      await deleteCloudNodesRecursive(hostedProject.id, user.uid, [...toDelete], nodes);
      const nextEntry = toDelete.has(entryFileId) ? remainingFiles[0]?.id ?? 'none' : entryFileId;
      const nextBytes = remainingFiles.reduce((s, f) => s + f.sizeBytes, 0);
      await updateProjectMetadata(hostedProject.id, {
        entryFileId: nextEntry,
        fileCount: remainingFiles.length,
        totalBytes: nextBytes,
      });
      setEntryFileId(nextEntry);
      setHostedProject((prev) =>
        prev
          ? {
              ...prev,
              entryFileId: nextEntry,
              fileCount: remainingFiles.length,
              totalBytes: nextBytes,
            }
          : prev
      );
    } else if (toDelete.has(entryFileId)) {
      setEntryFileId(remainingFiles[0]?.id ?? 'none');
    }

    setNodes(remaining);
    setOpenTabIds((prev) => prev.filter((id) => !toDelete.has(id)));
    if (activeFileId && toDelete.has(activeFileId)) {
      setActiveFileId(remainingFiles[0]?.id ?? null);
    }
    if (toDelete.has(selectedFolderId)) {
      setSelectedFolderId('root');
    }
    showToast('Deleted item', 'info');
  };

  const handleSetEntryFile = async (nodeId: string) => {
    if (!canEdit) return;
    setEntryFileId(nodeId);
    if (hostedProject && isOwnerOfHosted) {
      await updateProjectMetadata(hostedProject.id, { entryFileId: nodeId });
      setHostedProject((prev) => (prev ? { ...prev, entryFileId: nodeId } : prev));
    }
    const target = nodes.find((n) => n.id === nodeId);
    if (target) showToast(`Main entry set to ${target.name}`, 'success');
  };

  // Unlimited-size file & folder uploads
  const triggerFileUpload = (folderId: string) => {
    if (!canEdit) return;
    uploadTargetFolderRef.current = folderId;
    if (fileUploadInputRef.current) {
      fileUploadInputRef.current.value = '';
      fileUploadInputRef.current.click();
    }
  };

  const triggerFolderUpload = (folderId: string) => {
    if (!canEdit) return;
    uploadTargetFolderRef.current = folderId;
    if (folderUploadInputRef.current) {
      folderUploadInputRef.current.value = '';
      folderUploadInputRef.current.click();
    }
  };

  const processUploadedFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !canEdit) return;

    const files = Array.from(fileList);
    const targetRootFolder = uploadTargetFolderRef.current || 'root';
    setShowSidebar(true);
    setStatusMessage('Uploading...');

    let currentNodes = [...nodes];
    let lastUploadedFileId: string | null = null;

    // Helper to ensure nested folder path exists
    const ensureFolderPath = async (segments: string[], startParentId: string): Promise<string> => {
      let parentId = startParentId;
      for (const seg of segments) {
        const cleanSeg = seg.trim();
        if (!cleanSeg) continue;
        const existing = currentNodes.find(
          (n) =>
            n.type === 'folder' &&
            n.parentId === parentId &&
            n.name.toLowerCase() === cleanSeg.toLowerCase()
        );
        if (existing) {
          parentId = existing.id;
        } else {
          let folderNode: WorkspaceNode;
          if (hostedProject && user && isOwnerOfHosted) {
            folderNode = await createCloudNode(user, hostedProject, {
              parentId,
              name: cleanSeg,
              type: 'folder',
            });
          } else {
            folderNode = {
              id: generateSafeId('node'),
              projectId: 'local_draft',
              ownerId: user?.uid ?? 'local',
              isPublic: true,
              parentId,
              name: cleanSeg,
              type: 'folder',
              content: '',
              contentLoaded: true,
              chunkCount: 0,
              sizeBytes: 0,
              dirty: false,
            };
          }
          currentNodes = [...currentNodes, folderNode];
          parentId = folderNode.id;
        }
      }
      return parentId;
    };

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUploadProgress({
          completed: i,
          total: files.length,
          label: `Reading ${file.name} (${formatBytes(file.size)})`,
        });

        const textContent = await file.text();
        const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
        const parts = relPath ? relPath.split('/').filter(Boolean) : [file.name];
        const fileName = parts[parts.length - 1];
        const folderSegments = parts.slice(0, -1);

        const parentId =
          folderSegments.length > 0
            ? await ensureFolderPath(folderSegments, targetRootFolder)
            : targetRootFolder;

        const existingFile = currentNodes.find(
          (n) =>
            n.type === 'file' &&
            n.parentId === parentId &&
            n.name.toLowerCase() === fileName.toLowerCase()
        );

        if (existingFile) {
          if (hostedProject && user && isOwnerOfHosted) {
            const saved = await saveCloudFileContent(
              user,
              hostedProject,
              existingFile,
              textContent,
              (p) =>
                setUploadProgress({
                  completed: p.completed,
                  total: p.total,
                  label: `${fileName}: ${p.label}`,
                })
            );
            currentNodes = currentNodes.map((n) =>
              n.id === existingFile.id
                ? {
                    ...n,
                    content: textContent,
                    contentLoaded: true,
                    chunkCount: saved.chunkCount,
                    sizeBytes: saved.sizeBytes,
                    dirty: false,
                  }
                : n
            );
          } else {
            currentNodes = currentNodes.map((n) =>
              n.id === existingFile.id
                ? {
                    ...n,
                    content: textContent,
                    contentLoaded: true,
                    sizeBytes: getUtf8ByteLength(textContent),
                    dirty: true,
                  }
                : n
            );
          }
          lastUploadedFileId = existingFile.id;
        } else {
          let newNode: WorkspaceNode;
          if (hostedProject && user && isOwnerOfHosted) {
            newNode = await createCloudNode(
              user,
              hostedProject,
              {
                parentId,
                name: fileName,
                type: 'file',
                content: textContent,
              },
              (p) =>
                setUploadProgress({
                  completed: p.completed,
                  total: p.total,
                  label: `${fileName}: ${p.label}`,
                })
            );
          } else {
            newNode = {
              id: generateSafeId('node'),
              projectId: 'local_draft',
              ownerId: user?.uid ?? 'local',
              isPublic: true,
              parentId,
              name: fileName,
              type: 'file',
              content: textContent,
              contentLoaded: true,
              chunkCount: 0,
              sizeBytes: getUtf8ByteLength(textContent),
              dirty: false,
            };
          }
          currentNodes = [...currentNodes, newNode];
          lastUploadedFileId = newNode.id;
        }
      }

      setNodes(currentNodes);
      if (lastUploadedFileId) {
        setActiveFileId(lastUploadedFileId);
        setOpenTabIds((prev) =>
          prev.includes(lastUploadedFileId!) ? prev : [...prev, lastUploadedFileId!]
        );
      }

      if (hostedProject && isOwnerOfHosted) {
        const updatedFiles = currentNodes.filter((n) => n.type === 'file');
        const nextTotalBytes = updatedFiles.reduce((s, f) => s + f.sizeBytes, 0);
        await updateProjectMetadata(hostedProject.id, {
          fileCount: updatedFiles.length,
          totalBytes: nextTotalBytes,
        });
        setHostedProject((prev) =>
          prev ? { ...prev, fileCount: updatedFiles.length, totalBytes: nextTotalBytes } : prev
        );
      }

      setStatusMessage('Ready');
      showToast(
        `Uploaded ${files.length} ${files.length === 1 ? 'file' : 'files'} successfully`,
        'success'
      );
    } catch (err) {
      console.error(err);
      setStatusMessage('Upload failed');
      showToast('Failed to upload file(s). Please retry.', 'error');
    } finally {
      setUploadProgress(null);
    }
  };

  // Auto-scroll live terminal output when new chunks arrive
  useEffect(() => {
    if (outputScrollRef.current) {
      outputScrollRef.current.scrollTop = outputScrollRef.current.scrollHeight;
    }
  }, [terminalEntries, activeSessionId, interactiveExitInfo]);

  // Clean up any active interactive session on unmount
  useEffect(() => {
    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (activeSessionIdRef.current) {
        fetch(`/api/interactive/${encodeURIComponent(activeSessionIdRef.current)}/stop`, {
          method: 'POST',
          keepalive: true,
        }).catch(() => {});
        activeSessionIdRef.current = null;
      }
    };
  }, []);

  const stopInteractiveSession = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    activeSessionIdRef.current = null;
    setActiveSessionId(null);
    setIsExecuting(false);
    setStatusMessage('Stopped');
    if (sid) {
      try {
        await fetch(`/api/interactive/${encodeURIComponent(sid)}/stop`, {
          method: 'POST',
        });
      } catch {
        // Ignore network errors while stopping
      }
    }
  }, []);

  const sendLiveInput = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    const textToSend = liveInput;
    setLiveInput('');
    setTerminalEntries((prev) => [...prev, { kind: 'stdin', text: `${textToSend}\n` }]);
    try {
      const response = await fetch(`/api/interactive/${encodeURIComponent(sid)}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: `${textToSend}\n` }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        showToast(payload.error || 'Could not send input to program.', 'error');
      }
    } catch {
      showToast('Failed to send input to running program.', 'error');
    }
    liveInputRef.current?.focus();
  }, [liveInput, showToast]);

  const sendLiveEof = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    setTerminalEntries((prev) => [...prev, { kind: 'stdin', text: '^D\n' }]);
    try {
      await fetch(`/api/interactive/${encodeURIComponent(sid)}/eof`, {
        method: 'POST',
      });
    } catch {
      // Ignore network errors while closing stdin
    }
  }, []);

  // Execute (Live Interactive or Batch) or Check Syntax
  const handleRunCode = useCallback(
    async (checkOnly = false) => {
      if (isExecuting && !activeSessionIdRef.current) return;
      if (activeSessionIdRef.current) {
        await stopInteractiveSession();
      }

      const allFileNodes = nodes.filter((n) => n.type === 'file');
      if (allFileNodes.length === 0) {
        showToast('Add a source file first to execute.', 'error');
        return;
      }

      setIsExecuting(true);
      setRightMainTab('io');
      setExecError(null);
      setExecutionResult(null);
      setTerminalEntries([]);
      setInteractiveExitInfo(null);
      setInteractiveFallbackNotice(null);
      setLiveInput('');
      setStatusMessage(checkOnly ? 'Checking syntax...' : 'Executing...');

      let startedInteractive = false;

      try {
        // Ensure all chunked files are loaded before compiling multi-file workspace
        const preparedFiles: Array<{ path: string; content: string }> = [];
        for (const fNode of allFileNodes) {
          const content =
            !fNode.contentLoaded && fNode.chunkCount > 0 && hostedProject
              ? await loadNodeChunkedContent(hostedProject.id, fNode, user)
              : fNode.content;
          preparedFiles.push({
            path: buildNodeRelativePath(fNode.id, nodes),
            content,
          });
        }

        // Prefer active file if it matches the language extension, else entryFileId
        const activeIsRunnable =
          activeFile &&
          LANGUAGES[language].extensions.some((ext) =>
            activeFile.name.toLowerCase().endsWith(ext)
          );
        const entryNode =
          (activeIsRunnable ? activeFile : null) ??
          allFileNodes.find((n) => n.id === entryFileId) ??
          allFileNodes[0];

        const entryPath = buildNodeRelativePath(entryNode.id, nodes);
        const parsedArgs = parseCliArgs(cliArgsInput);

        // Live Interactive Mode (streams stdout/stderr and accepts live stdin typing)
        if (!checkOnly && interactiveMode) {
          const startRes = await fetch('/api/interactive/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              language,
              files: preparedFiles,
              entryFile: entryPath,
              args: parsedArgs,
            }),
          });

          const startPayload = await startRes.json();
          if (!startRes.ok) {
            setExecError(startPayload.error || 'Failed to start interactive session.');
            setStatusMessage('Error');
            return;
          }

          if (startPayload.supported) {
            if (!startPayload.compiled) {
              setExecutionResult({
                success: false,
                stdout: '',
                stderr: startPayload.compilerOutput || '',
                compilerOutput: startPayload.compilerOutput || '',
                exitCode: startPayload.exitCode ?? 1,
                executionTimeMs: startPayload.executionTimeMs ?? 0,
                runtimeLabel: startPayload.runtimeLabel || LANGUAGES[language].runtime,
              });
              setStatusMessage('Compilation failed');
              return;
            }

            if (startPayload.compilerOutput) {
              setTerminalEntries([{ kind: 'compiler', text: startPayload.compilerOutput }]);
            }

            const sessionId: string = startPayload.sessionId;
            startedInteractive = true;
            activeSessionIdRef.current = sessionId;
            setActiveSessionId(sessionId);
            setStatusMessage('Running (Interactive)...');

            const es = new EventSource(`/api/interactive/${encodeURIComponent(sessionId)}/stream`);
            eventSourceRef.current = es;

            es.onmessage = (event) => {
              try {
                const msg = JSON.parse(event.data);
                const chunkText = typeof msg.text === 'string' ? msg.text : typeof msg.data === 'string' ? msg.data : null;
                if (msg.type === 'stdout' && chunkText !== null) {
                  setTerminalEntries((prev) => [...prev, { kind: 'stdout', text: chunkText }]);
                } else if (msg.type === 'stderr' && chunkText !== null) {
                  setTerminalEntries((prev) => [...prev, { kind: 'stderr', text: chunkText }]);
                } else if (msg.type === 'exit') {
                  es.close();
                  if (eventSourceRef.current === es) {
                    eventSourceRef.current = null;
                  }
                  if (activeSessionIdRef.current === sessionId) {
                    activeSessionIdRef.current = null;
                    setActiveSessionId(null);
                  }
                  setIsExecuting(false);
                  const exitCode = typeof msg.exitCode === 'number' ? msg.exitCode : 0;
                  setInteractiveExitInfo({
                    exitCode,
                    executionTimeMs: typeof msg.executionTimeMs === 'number' ? msg.executionTimeMs : 0,
                    runtimeLabel:
                      msg.runtimeLabel || startPayload.runtimeLabel || LANGUAGES[language].runtime,
                  });
                  setStatusMessage(exitCode === 0 ? 'Ready' : 'Exited with error');
                }
              } catch {
                // Ignore malformed SSE event
              }
            };

            es.onerror = () => {
              if (es.readyState === EventSource.CLOSED && activeSessionIdRef.current === sessionId) {
                eventSourceRef.current = null;
                activeSessionIdRef.current = null;
                setActiveSessionId(null);
                setIsExecuting(false);
                setStatusMessage('Ready');
              }
            };

            window.setTimeout(() => liveInputRef.current?.focus(), 60);
            return;
          }
          // Local interactive runtime unavailable (e.g. OpenJDK not installed in preview container)
          setInteractiveFallbackNotice(
            startPayload.reason ||
              'Interactive terminal is unavailable for this runtime on this server; using Standard Input (Stdin) mode.'
          );
        }

        const response = await fetch('/api/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            language,
            files: preparedFiles,
            entryFile: entryPath,
            stdin: stdinValue,
            args: parsedArgs,
            checkOnly,
          }),
        });

        const payload = await response.json();
        if (!response.ok) {
          setExecError(payload.error || 'Execution request failed.');
          setExecutionResult(null);
          setStatusMessage('Error');
          return;
        }

        setExecutionResult(payload as ExecutionResponse);
        setStatusMessage(payload.success ? 'Ready' : 'Exited with error');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error during execution.';
        setExecError(msg);
        setExecutionResult(null);
        setStatusMessage('Error');
      } finally {
        if (!startedInteractive) {
          setIsExecuting(false);
        }
      }
    },
    [
      isExecuting,
      stopInteractiveSession,
      nodes,
      hostedProject,
      user,
      activeFile,
      language,
      entryFileId,
      interactiveMode,
      stdinValue,
      cliArgsInput,
      showToast,
    ]
  );

  // Download single file or full folder ZIP
  const handleDownloadWorkspace = async () => {
    const allFiles = nodes.filter((n) => n.type === 'file');
    if (allFiles.length === 0) return;

    if (allFiles.length === 1 && allFiles[0].parentId === 'root') {
      const f = allFiles[0];
      const content =
        !f.contentLoaded && hostedProject
          ? await loadNodeChunkedContent(hostedProject.id, f, user)
          : f.content;
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      a.click();
      URL.revokeObjectURL(url);
      return;
    }

    const zip = new JSZip();
    for (const f of allFiles) {
      const content =
        !f.contentLoaded && hostedProject
          ? await loadNodeChunkedContent(hostedProject.id, f, user)
          : f.content;
      zip.file(buildNodeRelativePath(f.id, nodes), content);
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${projectTitle.replace(/[^a-zA-Z0-9_-]/g, '_') || 'workspace'}.zip`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Downloaded project archive (.zip)', 'success');
  };

  const handleCopyActiveCode = async () => {
    if (!activeFile) return;
    try {
      await navigator.clipboard.writeText(activeFile.content);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1600);
      showToast(`Copied ${activeFile.name}`, 'info');
    } catch {
      // Ignore
    }
  };

  const handleCopyOutput = async () => {
    let combined = '';
    if (terminalEntries.length > 0) {
      combined = terminalEntries.map((entry) => entry.text).join('');
    } else if (executionResult) {
      combined = [
        executionResult.compilerOutput,
        executionResult.stdout,
        executionResult.stderr,
      ]
        .filter(Boolean)
        .join('\n');
    }
    if (!combined) return;
    try {
      await navigator.clipboard.writeText(combined);
      setCopiedOutput(true);
      setTimeout(() => setCopiedOutput(false), 1600);
    } catch {
      // Ignore
    }
  };

  // Title rename commit
  const commitTitleRename = async () => {
    setEditingTitle(false);
    const trimmed = projectTitle.trim() || 'Online Compiler';
    setProjectTitle(trimmed);
    if (hostedProject && isOwnerOfHosted && trimmed !== hostedProject.title) {
      await updateProjectMetadata(hostedProject.id, { title: trimmed });
      setHostedProject((prev) => (prev ? { ...prev, title: trimmed } : prev));
    }
  };

  // Global keyboard shortcuts (Ctrl+Enter to Execute, Ctrl+S to Save)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handleRunCode(false);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (canEdit) {
          handleSaveOrHost(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRunCode, handleSaveOrHost, canEdit]);

  // Split-pane drag handler
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!isDraggingSplitRef.current || !workspaceContainerRef.current) return;
      const rect = workspaceContainerRef.current.getBoundingClientRect();
      const relativeX = e.clientX - rect.left;
      const pct = Math.min(78, Math.max(30, (relativeX / rect.width) * 100));
      setSplitPercent(pct);
    };
    const onMouseUp = () => {
      isDraggingSplitRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, []);

  const startSplitDrag = () => {
    isDraggingSplitRef.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  const openTabs = useMemo(
    () =>
      openTabIds
        .map((id) => nodes.find((n) => n.id === id && n.type === 'file'))
        .filter((n): n is WorkspaceNode => Boolean(n)),
    [openTabIds, nodes]
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-[#f4f5f7] dark:bg-slate-950 text-slate-900 dark:text-slate-100 overflow-hidden">
      {/* Hidden native inputs for unlimited file & folder uploads */}
      <input
        ref={fileUploadInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => processUploadedFileList(e.target.files)}
      />
      <input
        ref={folderUploadInputRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => processUploadedFileList(e.target.files)}
      />

      {/* TOP BAR — Faithful to JDoodle layout, zero clutter */}
      <header className="h-12 shrink-0 px-3 flex items-center justify-between gap-4 bg-[#f4f5f7] dark:bg-slate-900 border-b border-[#e2e5ec] dark:border-slate-800 select-none z-30">
        {/* Left Zone: Logo, Grid Switcher, + New, Workspace Title */}
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => {
              if (!isReadOnlySharedView) setShowSidebar((v) => !v);
            }}
            title="CodeDesk Online Compiler"
            className="flex items-center justify-center p-1 rounded hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <SunriseLogo />
          </button>

          <button
            type="button"
            title="My Hosted Workspaces"
            onClick={handleOpenProjectsDrawer}
            className="p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded transition-colors cursor-pointer shrink-0"
          >
            <LayoutGrid className="w-4 h-4" />
          </button>

          <div className="h-5 w-px bg-[#d8dce3] dark:bg-slate-700 shrink-0" />

          <button
            type="button"
            onClick={handleNewWorkspace}
            className="inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            New
          </button>

          <div className="h-5 w-px bg-[#d8dce3] dark:bg-slate-700 shrink-0" />

          {editingTitle && canEdit ? (
            <input
              type="text"
              autoFocus
              value={projectTitle}
              maxLength={120}
              onChange={(e) => setProjectTitle(e.target.value)}
              onBlur={commitTitleRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitTitleRename();
                if (e.key === 'Escape') setEditingTitle(false);
              }}
              className="text-sm font-mono text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-500 rounded px-2 py-0.5 outline-none w-56"
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                if (canEdit) setEditingTitle(true);
              }}
              title={canEdit ? 'Click to rename workspace' : projectTitle}
              className={`text-sm font-mono text-slate-700 dark:text-slate-200 truncate max-w-[260px] px-1.5 py-0.5 rounded ${
                canEdit
                  ? 'hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-text'
                  : 'cursor-default'
              }`}
            >
              {projectTitle}
            </button>
          )}
        </div>

        {/* Right Zone: Language Dropdown + Share (for owner) + Login / Account */}
        <div className="flex items-center gap-2.5 shrink-0">
          {/* Language selector matching JDoodle's Java ▾ button */}
          <div className="relative">
            <button
              type="button"
              disabled={!canEdit}
              onClick={() => setShowLangMenu((v) => !v)}
              className={`h-8 px-3 inline-flex items-center gap-2 text-xs font-medium rounded-md border border-[#d8dce3] dark:border-slate-700 bg-[#eef0f5] dark:bg-slate-800 text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap shrink-0 ${
                canEdit
                  ? 'hover:bg-[#e5e8ef] dark:hover:bg-slate-700 cursor-pointer'
                  : 'opacity-90 cursor-default'
              }`}
            >
              <LanguageBadgeIcon language={language} />
              <span>{LANGUAGES[language].label}</span>
              {canEdit && <ChevronDown className="w-3.5 h-3.5 text-slate-500" />}
            </button>

            {showLangMenu && canEdit && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setShowLangMenu(false)} />
                <div className="absolute right-0 mt-1 w-44 bg-white dark:bg-slate-900 border border-[#d8dce3] dark:border-slate-700 rounded-md shadow-lg py-1 z-40">
                  {(Object.keys(LANGUAGES) as LanguageId[]).map((langKey) => {
                    const item = LANGUAGES[langKey];
                    return (
                      <button
                        key={langKey}
                        type="button"
                        onClick={() => handleLanguageChange(langKey)}
                        className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer ${
                          langKey === language
                            ? 'text-blue-700 dark:text-blue-400 font-semibold bg-blue-50/50 dark:bg-blue-950/30'
                            : 'text-slate-700 dark:text-slate-200'
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <LanguageBadgeIcon language={langKey} />
                          {item.label}
                        </span>
                        <span className="text-[10px] text-slate-400">{item.runtime}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          {/* Login / Account Button matching JDoodle top-right */}
          {user ? (
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowUserMenu((v) => !v)}
                className="h-8 px-2.5 inline-flex items-center gap-2 text-xs font-medium rounded-md border border-[#d8dce3] dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName || 'User'}
                    referrerPolicy="no-referrer"
                    className="w-5 h-5 rounded-full object-cover"
                  />
                ) : (
                  <span className="w-5 h-5 rounded-full bg-blue-600 text-white text-[10px] font-semibold flex items-center justify-center">
                    {(user.displayName || 'U').charAt(0).toUpperCase()}
                  </span>
                )}
                <span className="max-w-[110px] truncate">
                  {user.displayName?.split(' ')[0] || 'Account'}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
              </button>

              {showUserMenu && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setShowUserMenu(false)} />
                  <div className="absolute right-0 mt-1 w-52 bg-white dark:bg-slate-900 border border-[#d8dce3] dark:border-slate-700 rounded-md shadow-lg py-1 z-40">
                    <div className="px-3 py-2 border-b border-[#eef0f4] dark:border-slate-800">
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {user.displayName || 'Developer'}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate">{user.email}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setShowUserMenu(false);
                        handleOpenProjectsDrawer();
                      }}
                      className="w-full px-3 py-2 text-left text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2 cursor-pointer"
                    >
                      <FolderKanban className="w-3.5 h-3.5 text-slate-500" />
                      My Hosted Workspaces
                    </button>
                    <button
                      type="button"
                      onClick={handleLogout}
                      className="w-full px-3 py-2 text-left text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-2 cursor-pointer"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      Sign Out
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={handleLogin}
              className="h-8 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium rounded-md border border-[#d8dce3] dark:border-slate-700 bg-[#f8f9fb] dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-white dark:hover:bg-slate-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogIn className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
              Login
            </button>
          )}
        </div>
      </header>

      {/* MAIN BODY: Left Vertical Icon Rail + Optional Folder Sidebar + Split Editor / I/O */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* LEFT ICON RAIL — Exact 44px vertical icon toolbar from JDoodle */}
        <aside className="w-11 shrink-0 flex flex-col items-center justify-between py-2 bg-[#f8f9fb] dark:bg-slate-900 border-r border-[#e2e5ec] dark:border-slate-800 select-none z-20">
          <div className="flex flex-col items-center gap-1">
            {canEdit && (
              <button
                type="button"
                title="New File"
                onClick={() => {
                  setShowSidebar(true);
                  const num = fileNodes.length + 1;
                  const ext = LANGUAGES[language].extensions[0] || '.txt';
                  handleCreateFile(selectedFolderId, `File${num}${ext}`);
                }}
                className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <FilePlus className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              title="Toggle Files & Folders Explorer"
              onClick={() => setShowSidebar((v) => !v)}
              className={`w-8 h-8 flex items-center justify-center rounded transition-colors cursor-pointer ${
                showSidebar
                  ? 'bg-blue-100/80 text-blue-700 dark:bg-blue-950 dark:text-blue-400'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800'
              }`}
            >
              <Folder className="w-4 h-4" />
            </button>

            {canEdit && (
              <button
                type="button"
                title={hostedProject ? 'Save Changes (Ctrl+S)' : 'Save & Host Project (Ctrl+S)'}
                disabled={isSaving}
                onClick={() => handleSaveOrHost(false)}
                className={`w-8 h-8 flex items-center justify-center rounded transition-colors cursor-pointer ${
                  hasUnsavedChanges
                    ? 'text-blue-600 bg-blue-50 hover:bg-blue-100 dark:text-blue-400 dark:bg-blue-950/60'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800'
                }`}
              >
                {isSaving ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Save className="w-4 h-4" />
                )}
              </button>
            )}

            <button
              type="button"
              title="My Hosted Workspaces"
              onClick={handleOpenProjectsDrawer}
              className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <FolderKanban className="w-4 h-4" />
            </button>

            {canEdit && (
              <button
                type="button"
                title="Share Live Execution Link"
                onClick={handleShareClick}
                className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-blue-600 hover:bg-slate-200/70 dark:hover:text-blue-400 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <Share2 className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              title="Check Code Syntax (Compile Only)"
              disabled={isExecuting}
              onClick={() => handleRunCode(true)}
              className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-emerald-700 hover:bg-slate-200/70 dark:hover:text-emerald-400 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Code2 className="w-4 h-4" />
            </button>

            <div className="w-5 h-px bg-[#e2e5ec] dark:bg-slate-800 my-1.5" />

            {canEdit && (
              <button
                type="button"
                title="Upload Code Files (Unlimited Size)"
                onClick={() => triggerFileUpload(selectedFolderId)}
                className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <FileUp className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              title="Download Files / Project ZIP"
              onClick={handleDownloadWorkspace}
              className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4" />
            </button>

            <button
              type="button"
              title="Copy Active File Code"
              onClick={handleCopyActiveCode}
              className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {copiedCode ? (
                <Check className="w-4 h-4 text-emerald-600" />
              ) : (
                <Copy className="w-4 h-4" />
              )}
            </button>
          </div>

          <div className="flex flex-col items-center gap-1">
            <button
              type="button"
              title="Editor Settings"
              onClick={() => setShowSettingsModal(true)}
              className="w-8 h-8 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 hover:bg-slate-200/70 dark:hover:text-white dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </aside>

        {/* COLLAPSIBLE FOLDER & FILE TREE SIDEBAR */}
        {showSidebar && (
          <FileTreeSidebar
            nodes={nodes}
            activeFileId={activeFileId}
            entryFileId={entryFileId}
            canEdit={canEdit}
            selectedFolderId={selectedFolderId}
            uploadProgress={uploadProgress}
            onSelectFile={handleSelectFile}
            onSelectFolder={setSelectedFolderId}
            onCreateFile={handleCreateFile}
            onCreateFolder={handleCreateFolder}
            onRenameNode={handleRenameNode}
            onDeleteNode={handleDeleteNode}
            onSetEntryFile={handleSetEntryFile}
            onTriggerFileUpload={triggerFileUpload}
            onTriggerFolderUpload={triggerFolderUpload}
          />
        )}

        {/* SPLIT WORKSPACE CONTAINER: CODE EDITOR (LEFT) + EXECUTION & I/O (RIGHT) */}
        <div
          ref={workspaceContainerRef}
          className="flex-1 flex min-w-0 min-h-0 overflow-hidden relative"
        >
          {loadingProject ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-white dark:bg-slate-900 text-slate-500">
              <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
              <span className="text-sm">Loading hosted workspace...</span>
            </div>
          ) : projectLoadError ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 bg-white dark:bg-slate-900 text-center">
              <p className="text-base font-semibold text-slate-800 dark:text-slate-100 mb-2">
                Workspace Unavailable
              </p>
              <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mb-5">
                {projectLoadError}
              </p>
              <button
                type="button"
                onClick={handleNewWorkspace}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
              >
                Open Blank Compiler
              </button>
            </div>
          ) : (
            <>
              {/* LEFT PANE: TAB BAR + CODE EDITOR */}
              <div
                style={{ width: `${splitPercent}%` }}
                className="flex flex-col min-w-[260px] min-h-0 bg-white dark:bg-slate-900"
              >
                {/* Editor File Tabs Bar — Matches JDoodle's white active tab with blue dot */}
                <div className="h-[38px] shrink-0 flex items-center justify-between bg-[#f4f5f7] dark:bg-slate-950 border-b border-[#e2e5ec] dark:border-slate-800 select-none overflow-x-auto">
                  <div className="flex items-stretch h-full min-w-0">
                    {openTabs.map((tab) => {
                      const isActive = tab.id === activeFileId;
                      return (
                        <div
                          key={tab.id}
                          onClick={() => handleSelectFile(tab.id)}
                          className={`group h-full px-3.5 flex items-center gap-2 text-xs border-r border-[#e2e5ec] dark:border-slate-800 cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                            isActive
                              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-medium border-b-2 border-b-white dark:border-b-slate-900 -mb-px'
                              : 'bg-[#f4f5f7] dark:bg-slate-950 text-slate-600 dark:text-slate-400 hover:bg-[#ebedf2] dark:hover:bg-slate-900'
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              isActive ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-600'
                            }`}
                          />
                          <span className="max-w-[160px] truncate">{tab.name}</span>
                          {tab.dirty && (
                            <span className="text-blue-600 font-bold" title="Unsaved changes">
                              *
                            </span>
                          )}
                          {openTabs.length > 1 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCloseTab(tab.id);
                              }}
                              className="p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      );
                    })}

                    {canEdit && (
                      <button
                        type="button"
                        title="Add file"
                        onClick={() => setShowSidebar(true)}
                        className="px-2.5 h-full flex items-center justify-center text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Right inline indicator inside tab bar */}
                  <div className="px-3 flex items-center gap-3 text-xs shrink-0">
                    {isReadOnlySharedView && hostedProject && (
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        Shared by {hostedProject.ownerName} · View &amp; Execute
                      </span>
                    )}

                    {canEdit && (
                      <div className="flex items-center gap-2">
                        {hasUnsavedChanges && (
                          <button
                            type="button"
                            disabled={isSaving}
                            onClick={() => handleSaveOrHost(false)}
                            className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer whitespace-nowrap"
                          >
                            {isSaving ? 'Saving...' : 'Save changes'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleShareClick}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer whitespace-nowrap"
                        >
                          <Share2 className="w-3 h-3" />
                          {hostedProject ? 'Share Link' : 'Host & Share'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Code Editor Surface */}
                <div className="flex-1 min-h-0 overflow-hidden relative">
                  {activeFile ? (
                    <CodeEditorPane
                      fileName={activeFile.name}
                      language={language}
                      value={activeFile.content}
                      readOnly={isReadOnlySharedView}
                      loading={loadingFileId === activeFile.id}
                      settings={settings}
                      onChange={handleCodeChange}
                      onCursorChange={setCursorPos}
                    />
                  ) : (
                    <div className="h-full flex flex-col items-center justify-center text-xs text-slate-400 gap-2">
                      <FileCode2 className="w-7 h-7 text-slate-300" />
                      <p>Select a file from the explorer to inspect or edit.</p>
                    </div>
                  )}
                </div>
              </div>

              {/* DRAGGABLE VERTICAL RESIZE HANDLE — Matches JDoodle's 6-dot splitter */}
              <div
                onMouseDown={startSplitDrag}
                title="Drag to resize panels"
                className="w-2 shrink-0 bg-[#f4f5f7] dark:bg-slate-950 border-x border-[#e2e5ec] dark:border-slate-800 hover:bg-blue-100/70 dark:hover:bg-blue-950/60 flex items-center justify-center cursor-col-resize select-none transition-colors"
              >
                <div className="flex flex-col gap-1">
                  <span className="w-0.5 h-0.5 rounded-full bg-slate-400" />
                  <span className="w-0.5 h-0.5 rounded-full bg-slate-400" />
                  <span className="w-0.5 h-0.5 rounded-full bg-slate-400" />
                  <span className="w-0.5 h-0.5 rounded-full bg-slate-400" />
                  <span className="w-0.5 h-0.5 rounded-full bg-slate-400" />
                </div>
              </div>

              {/* RIGHT PANE: CLEAN I/O & OUTPUT EXECUTION PANEL (NO AI / API / ABOUT / ADS) */}
              <div className="flex-1 flex flex-col min-w-[280px] min-h-0 bg-[#f4f5f7] dark:bg-slate-950">
                {/* Right Top Tab Bar + Execute Button */}
                <div className="h-[38px] shrink-0 px-3 flex items-center justify-between bg-[#f4f5f7] dark:bg-slate-900 border-b border-[#e2e5ec] dark:border-slate-800 select-none">
                  <div className="flex items-stretch h-full gap-5">
                    <button
                      type="button"
                      onClick={() => setRightMainTab('io')}
                      className={`h-full text-xs font-semibold tracking-wide border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                        rightMainTab === 'io'
                          ? 'border-[#0d9488] text-slate-900 dark:text-white'
                          : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                      }`}
                    >
                      I/O
                    </button>
                    <button
                      type="button"
                      onClick={() => setRightMainTab('files')}
                      className={`h-full text-xs font-semibold tracking-wide border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                        rightMainTab === 'files'
                          ? 'border-[#0d9488] text-slate-900 dark:text-white'
                          : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                      }`}
                    >
                      FILES ({fileNodes.length})
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={interactiveMode}
                      onClick={() => setInteractiveMode((v) => !v)}
                      title={
                        interactiveMode
                          ? 'Interactive Terminal ON — type live input inside OUTPUT'
                          : 'Interactive Terminal OFF — uses pre-filled Stdin box'
                      }
                      className={`h-7 px-2 text-xs font-medium border rounded inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                        interactiveMode
                          ? 'bg-teal-50/80 dark:bg-teal-950/40 border-teal-300 dark:border-teal-800 text-teal-800 dark:text-teal-300'
                          : 'bg-white dark:bg-slate-800 border-[#d8dce3] dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'
                      }`}
                    >
                      <span
                        className={`w-6 h-3.5 rounded-full relative transition-colors inline-flex items-center shrink-0 ${
                          interactiveMode ? 'bg-[#0d9488]' : 'bg-slate-300 dark:bg-slate-600'
                        }`}
                      >
                        <span
                          className={`w-2.5 h-2.5 rounded-full bg-white shadow-xs transition-transform ${
                            interactiveMode ? 'translate-x-3' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                      Interactive
                    </button>

                    <button
                      type="button"
                      disabled={isExecuting}
                      onClick={() => handleRunCode(true)}
                      title="Check syntax / compile without running"
                      className="h-7 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-[#d8dce3] dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5 text-slate-500" />
                      Check
                    </button>

                    {activeSessionId ? (
                      <button
                        type="button"
                        onClick={stopInteractiveSession}
                        title="Stop running program"
                        className="h-7 px-3.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded inline-flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Square className="w-3 h-3 fill-current" />
                        Stop
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isExecuting}
                        onClick={() => handleRunCode(false)}
                        title="Compile & Execute (Ctrl+Enter)"
                        className="h-7 px-3.5 text-xs font-semibold text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded inline-flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60"
                      >
                        {isExecuting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                        {isExecuting ? 'Running...' : 'Execute'}
                      </button>
                    )}
                  </div>
                </div>

                {/* RIGHT CONTENT BODY */}
                {rightMainTab === 'io' ? (
                  <div className="flex-1 flex flex-col min-h-0 p-2.5 gap-2.5 overflow-hidden">
                    {/* Sub-panel 1: Collapsible OPTIONS / STDIN / FILES bar matching JDoodle */}
                    <div className="shrink-0 bg-[#eef1f6] dark:bg-slate-900 border border-[#dfe3ec] dark:border-slate-800 rounded-sm overflow-hidden">
                      <div className="h-9 px-3 flex items-center justify-between select-none">
                        <div className="flex items-stretch h-full gap-5">
                          <button
                            type="button"
                            onClick={() => {
                              setOptionsSubTab('stdin');
                              setOptionsExpanded(true);
                            }}
                            className={`h-full text-[11px] font-semibold tracking-wider border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                              optionsSubTab === 'stdin'
                                ? 'border-[#0d9488] text-slate-900 dark:text-white'
                                : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400'
                            }`}
                          >
                            STDIN &amp; ARGS
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setOptionsSubTab('files');
                              setOptionsExpanded(true);
                            }}
                            className={`h-full text-[11px] font-semibold tracking-wider border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                              optionsSubTab === 'files'
                                ? 'border-[#0d9488] text-slate-900 dark:text-white'
                                : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400'
                            }`}
                          >
                            FILES
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => setOptionsExpanded((v) => !v)}
                          title={optionsExpanded ? 'Collapse input options' : 'Expand input options'}
                          className="p-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 rounded cursor-pointer"
                        >
                          {optionsExpanded ? (
                            <ChevronUp className="w-4 h-4" />
                          ) : (
                            <ChevronDown className="w-4 h-4" />
                          )}
                        </button>
                      </div>

                      {optionsExpanded && (
                        <div className="p-2.5 bg-white dark:bg-slate-950 border-t border-[#dfe3ec] dark:border-slate-800">
                          {optionsSubTab === 'stdin' ? (
                            <div className="space-y-2.5">
                              <div>
                                <div className="flex items-center justify-between gap-2 mb-1">
                                  <label
                                    htmlFor="stdin-textarea"
                                    className="text-[11px] font-semibold text-slate-600 dark:text-slate-300"
                                  >
                                    Standard Input (Stdin)
                                  </label>
                                  {interactiveMode && (
                                    <span className="text-[11px] text-teal-700 dark:text-teal-400">
                                      Interactive ON — type live in OUTPUT below
                                    </span>
                                  )}
                                </div>
                                <textarea
                                  id="stdin-textarea"
                                  rows={3}
                                  value={stdinValue}
                                  onChange={(e) => setStdinValue(e.target.value)}
                                  placeholder={
                                    interactiveMode
                                      ? 'Interactive mode is ON — click Execute and type input directly in the OUTPUT box below (or turn Interactive OFF to use pre-filled Stdin)...'
                                      : 'Enter program input lines here (one per Scanner/input call)...'
                                  }
                                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-[#f8f9fb] dark:bg-slate-900 border border-[#dfe3ec] dark:border-slate-800 rounded text-slate-800 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:border-blue-500 resize-y"
                                />
                                {interactiveMode && stdinValue.trim().length > 0 && (
                                  <div className="mt-1 flex items-center justify-between text-[11px] text-amber-700 dark:text-amber-400">
                                    <span>Turn Interactive OFF to pass pre-filled Stdin automatically.</span>
                                    <button
                                      type="button"
                                      onClick={() => setInteractiveMode(false)}
                                      className="underline font-medium hover:text-amber-900 dark:hover:text-amber-300 cursor-pointer"
                                    >
                                      Switch to Stdin mode
                                    </button>
                                  </div>
                                )}
                              </div>
                              <div>
                                <label
                                  htmlFor="cli-args-input"
                                  className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"
                                >
                                  Command Line Arguments (optional)
                                </label>
                                <input
                                  id="cli-args-input"
                                  type="text"
                                  value={cliArgsInput}
                                  onChange={(e) => setCliArgsInput(e.target.value)}
                                  placeholder="Space-separated args passed to main(String[] args) / sys.argv"
                                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-[#f8f9fb] dark:bg-slate-900 border border-[#dfe3ec] dark:border-slate-800 rounded text-slate-800 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:border-blue-500"
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1.5 max-h-36 overflow-y-auto">
                              {fileNodes.map((f) => {
                                const rel = buildNodeRelativePath(f.id, nodes);
                                return (
                                  <button
                                    key={f.id}
                                    type="button"
                                    onClick={() => handleSelectFile(f.id)}
                                    className={`w-full px-2 py-1 text-left text-xs rounded flex items-center justify-between cursor-pointer ${
                                      f.id === activeFileId
                                        ? 'bg-blue-50 text-blue-700 font-medium dark:bg-blue-950/60 dark:text-blue-300'
                                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                                    }`}
                                  >
                                    <span className="truncate font-mono">{rel}</span>
                                    <span className="text-[11px] text-slate-400 tabular-nums shrink-0 ml-2">
                                      {formatBytes(f.sizeBytes)}
                                    </span>
                                  </button>
                                );
                              })}
                              {canEdit && (
                                <div className="pt-1 flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => triggerFileUpload(selectedFolderId)}
                                    className="px-2.5 py-1 text-[11px] font-medium text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <Upload className="w-3 h-3" />
                                    Upload Files
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setShowSidebar(true)}
                                    className="px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <FolderPlus className="w-3 h-3" />
                                    Manage Folders
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Sub-panel 2: OUTPUT Terminal Canvas — Faithful to JDoodle white output box */}
                    <div className="flex-1 flex flex-col min-h-0 bg-white dark:bg-slate-900 border border-[#dfe3ec] dark:border-slate-800 rounded-sm overflow-hidden">
                      <div className="h-9 shrink-0 px-3 flex items-center justify-between bg-[#eef1f6] dark:bg-slate-900 border-b border-[#dfe3ec] dark:border-slate-800 select-none">
                        <div className="flex items-center h-full gap-4">
                          <span className="h-full inline-flex items-center text-[11px] font-semibold tracking-wider text-slate-900 dark:text-white border-b-2 border-[#0d9488]">
                            OUTPUT
                          </span>
                          {activeSessionId ? (
                            <span className="text-[11px] font-medium text-teal-700 dark:text-teal-400">
                              Interactive · Waiting for input
                            </span>
                          ) : interactiveExitInfo ? (
                            <span
                              className={`text-[11px] tabular-nums font-medium ${
                                interactiveExitInfo.exitCode === 0
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                              }`}
                            >
                              {interactiveExitInfo.exitCode === 0
                                ? `Success · ${(interactiveExitInfo.executionTimeMs / 1000).toFixed(2)}s`
                                : `Exit ${interactiveExitInfo.exitCode} · ${(interactiveExitInfo.executionTimeMs / 1000).toFixed(2)}s`}
                            </span>
                          ) : executionResult ? (
                            <span
                              className={`text-[11px] tabular-nums font-medium ${
                                executionResult.success
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                              }`}
                            >
                              {executionResult.success
                                ? `Success · ${(executionResult.executionTimeMs / 1000).toFixed(2)}s`
                                : `Exit ${executionResult.exitCode} · ${(executionResult.executionTimeMs / 1000).toFixed(2)}s`}
                            </span>
                          ) : null}
                        </div>

                        <div className="flex items-center gap-1">
                          {(executionResult || terminalEntries.length > 0) && (
                            <button
                              type="button"
                              onClick={handleCopyOutput}
                              title="Copy output"
                              className="p-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 rounded cursor-pointer"
                            >
                              {copiedOutput ? (
                                <Check className="w-3.5 h-3.5 text-emerald-600" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                          {(executionResult ||
                            execError ||
                            terminalEntries.length > 0 ||
                            interactiveExitInfo ||
                            interactiveFallbackNotice) && (
                            <button
                              type="button"
                              onClick={() => {
                                setExecutionResult(null);
                                setExecError(null);
                                setTerminalEntries([]);
                                setInteractiveExitInfo(null);
                                setInteractiveFallbackNotice(null);
                              }}
                              title="Clear output"
                              className="p-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 rounded cursor-pointer"
                            >
                              <Eraser className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div
                        ref={outputScrollRef}
                        onClick={() => {
                          if (activeSessionId && !window.getSelection()?.toString()) {
                            liveInputRef.current?.focus();
                          }
                        }}
                        className={`flex-1 overflow-auto p-3.5 font-mono text-[13px] leading-relaxed bg-white dark:bg-slate-950 ${
                          activeSessionId ? 'cursor-text' : ''
                        }`}
                      >
                        {isExecuting && !activeSessionId ? (
                          <div className="flex items-center gap-2 text-slate-500 text-xs">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                            Compiling and executing with {LANGUAGES[language].runtime}...
                          </div>
                        ) : execError ? (
                          <pre className="whitespace-pre-wrap break-words text-red-600 dark:text-red-400">
                            {execError}
                          </pre>
                        ) : terminalEntries.length > 0 || activeSessionId || interactiveExitInfo ? (
                          <div className="space-y-3">
                            {terminalEntries
                              .filter((entry) => entry.kind === 'compiler')
                              .map((entry, idx) => (
                                <div key={`compiler-${idx}`}>
                                  <div className="text-[11px] font-sans font-semibold text-amber-700 dark:text-amber-400 mb-1">
                                    Compiler Warnings
                                  </div>
                                  <pre className="whitespace-pre-wrap break-words text-amber-800 dark:text-amber-300 bg-amber-50/70 dark:bg-amber-950/30 p-2.5 rounded border border-amber-200/70 dark:border-amber-900/50 text-xs">
                                    {entry.text}
                                  </pre>
                                </div>
                              ))}

                            {terminalEntries.some((entry) => entry.kind !== 'compiler') ||
                            activeSessionId ? (
                              <pre className="whitespace-pre-wrap break-words">
                                {terminalEntries
                                  .filter((entry) => entry.kind !== 'compiler')
                                  .map((entry, idx) => (
                                    <span
                                      key={idx}
                                      className={
                                        entry.kind === 'stdin'
                                          ? 'text-blue-600 dark:text-blue-400 font-semibold'
                                          : entry.kind === 'stderr'
                                            ? 'text-red-600 dark:text-red-400'
                                            : 'text-slate-900 dark:text-slate-100'
                                      }
                                    >
                                      {entry.text}
                                    </span>
                                  ))}
                                {activeSessionId && (
                                  <input
                                    ref={liveInputRef}
                                    type="text"
                                    value={liveInput}
                                    onChange={(e) => setLiveInput(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        sendLiveInput();
                                      } else if (e.ctrlKey && e.key.toLowerCase() === 'd') {
                                        e.preventDefault();
                                        sendLiveEof();
                                      }
                                    }}
                                    size={Math.max(liveInput.length + 2, 16)}
                                    placeholder={
                                      terminalEntries.some((entry) => entry.kind !== 'compiler')
                                        ? ''
                                        : 'Type input here and press Enter...'
                                    }
                                    aria-label="Interactive terminal input"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="inline bg-transparent font-mono text-[13px] text-blue-600 dark:text-blue-400 font-semibold caret-[#0d9488] outline-none placeholder:text-slate-400 placeholder:font-normal max-w-full align-baseline"
                                  />
                                )}
                              </pre>
                            ) : (
                              <div className="text-xs text-slate-400 italic">
                                Program finished with no output.
                              </div>
                            )}

                            {interactiveExitInfo && (
                              <div className="pt-2.5 mt-2 border-t border-slate-100 dark:border-slate-800 text-[11px] text-slate-400 tabular-nums font-sans">
                                {interactiveExitInfo.runtimeLabel} · Exit code{' '}
                                {interactiveExitInfo.exitCode} ·{' '}
                                {(interactiveExitInfo.executionTimeMs / 1000).toFixed(2)}s
                              </div>
                            )}
                          </div>
                        ) : executionResult ? (
                          <div className="space-y-3">
                            {interactiveFallbackNotice && (
                              <div className="font-sans text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/50 rounded px-2.5 py-1.5">
                                {interactiveFallbackNotice}
                              </div>
                            )}

                            {executionResult.compilerOutput && (
                              <div>
                                <div className="text-[11px] font-sans font-semibold text-amber-700 dark:text-amber-400 mb-1">
                                  Compiler Output
                                </div>
                                <pre className="whitespace-pre-wrap break-words text-red-700 dark:text-red-400 bg-red-50/60 dark:bg-red-950/30 p-2.5 rounded border border-red-200/70 dark:border-red-900/50 text-xs">
                                  {executionResult.compilerOutput}
                                </pre>
                              </div>
                            )}

                            {executionResult.stdout && (
                              <pre className="whitespace-pre-wrap break-words text-slate-900 dark:text-slate-100">
                                {executionResult.stdout}
                              </pre>
                            )}

                            {executionResult.stderr &&
                              executionResult.stderr !== executionResult.compilerOutput && (
                                <pre className="whitespace-pre-wrap break-words text-red-600 dark:text-red-400">
                                  {executionResult.stderr}
                                </pre>
                              )}

                            {!executionResult.stdout &&
                              !executionResult.stderr &&
                              !executionResult.compilerOutput && (
                                <div className="text-xs text-slate-400 italic">
                                  Program finished with no output.
                                </div>
                              )}

                            <div className="pt-2.5 mt-2 border-t border-slate-100 dark:border-slate-800 text-[11px] text-slate-400 tabular-nums font-sans">
                              {executionResult.runtimeLabel} · Exit code {executionResult.exitCode} ·{' '}
                              {(executionResult.executionTimeMs / 1000).toFixed(2)}s
                            </div>
                          </div>
                        ) : (
                          <div className="text-slate-400 dark:text-slate-500 text-xs flex items-center gap-2">
                            <Terminal className="w-3.5 h-3.5" />
                            <span>
                              {interactiveMode
                                ? 'Click Execute (Ctrl+Enter) to run interactively and type live input directly in this terminal.'
                                : 'Click Execute (Ctrl+Enter) to run code with pre-filled Stdin.'}
                            </span>
                          </div>
                        )}
                      </div>

                      {activeSessionId && (
                        <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-[#f8f9fb] dark:bg-slate-900 border-t border-[#dfe3ec] dark:border-slate-800">
                          <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            Type directly in terminal · Enter to send · Ctrl+D for EOF
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={sendLiveEof}
                              title="Send EOF (Ctrl+D) to close program input stream"
                              className="h-6 px-2 text-[11px] font-medium text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-800 border border-[#d8dce3] dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded transition-colors cursor-pointer"
                            >
                              EOF
                            </button>
                            <button
                              type="button"
                              onClick={sendLiveInput}
                              className="h-6 px-2.5 text-[11px] font-semibold text-white bg-[#0d9488] hover:bg-[#0f766e] rounded inline-flex items-center gap-1 transition-colors cursor-pointer"
                            >
                              Send
                              <CornerDownLeft className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  /* RIGHT PANEL: FULL FILES & FOLDERS OVERVIEW TAB */
                  <div className="flex-1 flex flex-col min-h-0 p-3 gap-3 overflow-hidden">
                    <div className="flex items-center justify-between">
                      <div className="text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                        {fileNodes.length} {fileNodes.length === 1 ? 'file' : 'files'} ·{' '}
                        {formatBytes(totalBytes)} total
                      </div>
                      {canEdit && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => triggerFileUpload(selectedFolderId)}
                            className="px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Upload className="w-3.5 h-3.5" />
                            Upload Files
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerFolderUpload(selectedFolderId)}
                            className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-[#d8dce3] dark:border-slate-700 hover:bg-slate-50 rounded inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <FolderPlus className="w-3.5 h-3.5 text-amber-500" />
                            Upload Folder
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex-1 overflow-y-auto bg-white dark:bg-slate-900 border border-[#dfe3ec] dark:border-slate-800 rounded-sm divide-y divide-[#eef0f4] dark:divide-slate-800">
                      {fileNodes.map((f) => {
                        const relPath = buildNodeRelativePath(f.id, nodes);
                        const isEntry = f.id === entryFileId;
                        return (
                          <div
                            key={f.id}
                            onClick={() => handleSelectFile(f.id)}
                            className={`px-3 py-2.5 flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                              f.id === activeFileId
                                ? 'bg-blue-50/70 dark:bg-blue-950/40'
                                : 'hover:bg-[#f8f9fb] dark:hover:bg-slate-800/50'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2">
                              <FileCode2 className="w-4 h-4 text-blue-600 shrink-0" />
                              <div className="min-w-0">
                                <div className="text-xs font-mono text-slate-800 dark:text-slate-100 truncate">
                                  {relPath}
                                </div>
                                <div className="text-[11px] text-slate-400 tabular-nums">
                                  {formatBytes(f.sizeBytes)}
                                  {f.chunkCount > 0 ? ` · ${f.chunkCount} chunks` : ''}
                                  {isEntry ? ' · Entry point' : ''}
                                </div>
                              </div>
                            </div>

                            {canEdit && !isEntry && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleSetEntryFile(f.id);
                                }}
                                className="px-2 py-1 text-[11px] text-slate-600 dark:text-slate-300 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-slate-800 rounded cursor-pointer whitespace-nowrap"
                              >
                                Set Entry
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* BOTTOM STATUS BAR — Faithful to JDoodle's clean bottom bar */}
      <footer className="h-[26px] shrink-0 px-3 flex items-center justify-between bg-[#f4f5f7] dark:bg-slate-900 border-t border-[#e2e5ec] dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-400 select-none">
        <div className="flex items-center gap-3 tabular-nums">
          <span className="font-medium text-slate-700 dark:text-slate-300">{statusMessage}</span>
          <span>{LANGUAGES[language].label}</span>
          <span>
            {fileNodes.length <= 1 ? 'Single file' : `Multi-file (${fileNodes.length})`}
          </span>
          <span>UTF-8</span>
          <span className="hidden sm:inline text-slate-400">{formatBytes(totalBytes)}</span>
        </div>

        <div className="hidden md:block text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-md">
          {isReadOnlySharedView
            ? 'Read-only shared link · Code execution enabled'
            : hostedProject
              ? `Hosted · ${hostedProject.isPublic ? 'Public link active' : 'Private'}`
              : 'Draft workspace · Sign in & Save to generate shareable link'}
        </div>

        <div className="flex items-center gap-3 tabular-nums">
          <span>
            Ln {cursorPos.line}, Col {cursorPos.col}
          </span>
          <span>Spaces: {settings.tabSize}</span>
        </div>
      </footer>

      {/* TOAST NOTIFICATION */}
      {toast && (
        <div
          className={`fixed bottom-9 right-4 z-50 px-3.5 py-2 rounded-md shadow-md text-xs font-medium border transition-opacity ${
            toast.kind === 'error'
              ? 'bg-red-50 border-red-200 text-red-700 dark:bg-red-950 dark:border-red-800 dark:text-red-200'
              : toast.kind === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950 dark:border-emerald-800 dark:text-emerald-200'
                : 'bg-white border-[#d8dce3] text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-100'
          }`}
        >
          {toast.text}
        </div>
      )}

      {/* MODALS */}
      {showShareModal && hostedProject && (
        <ShareModal
          project={hostedProject}
          isUpdatingVisibility={updatingVisibility}
          onClose={() => setShowShareModal(false)}
          onTogglePublic={handleTogglePublic}
        />
      )}

      {showProjectsDrawer && (
        <ProjectsDrawer
          projects={ownerProjects}
          activeProjectId={hostedProject?.id ?? null}
          loading={loadingProjectsList}
          onClose={() => setShowProjectsDrawer(false)}
          onOpenProject={(id) => openHostedProject(id, user)}
          onCreateNew={handleNewWorkspace}
          onDeleteProject={handleDeleteHostedProject}
        />
      )}

      {showSettingsModal && (
        <SettingsModal
          settings={settings}
          onChange={setSettings}
          onClose={() => setShowSettingsModal(false)}
        />
      )}
    </div>
  );
}
