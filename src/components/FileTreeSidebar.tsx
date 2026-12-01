import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Play,
  Trash2,
  Upload,
  Check,
  X,
} from 'lucide-react';
import { formatBytes, type WorkspaceNode } from '../types';

interface FileTreeSidebarProps {
  nodes: WorkspaceNode[];
  activeFileId: string | null;
  entryFileId: string;
  canEdit: boolean;
  selectedFolderId: string;
  uploadProgress: { completed: number; total: number; label: string } | null;
  onSelectFile: (nodeId: string) => void;
  onSelectFolder: (folderId: string) => void;
  onCreateFile: (parentId: string, name: string) => void;
  onCreateFolder: (parentId: string, name: string) => void;
  onRenameNode: (nodeId: string, newName: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onSetEntryFile: (nodeId: string) => void;
  onTriggerFileUpload: (targetFolderId: string) => void;
  onTriggerFolderUpload: (targetFolderId: string) => void;
}

export const FileTreeSidebar: React.FC<FileTreeSidebarProps> = ({
  nodes,
  activeFileId,
  entryFileId,
  canEdit,
  selectedFolderId,
  uploadProgress,
  onSelectFile,
  onSelectFolder,
  onCreateFile,
  onCreateFolder,
  onRenameNode,
  onDeleteNode,
  onSetEntryFile,
  onTriggerFileUpload,
  onTriggerFolderUpload,
}) => {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [creatingMode, setCreatingMode] = useState<{
    type: 'file' | 'folder';
    parentId: string;
  } | null>(null);
  const [newItemName, setNewItemName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const childrenMap = useMemo(() => {
    const map = new Map<string, WorkspaceNode[]>();
    for (const node of nodes) {
      const parent = node.parentId || 'root';
      const list = map.get(parent) ?? [];
      list.push(node);
      map.set(parent, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }
    return map;
  }, [nodes]);

  const toggleFolder = (folderId: string) => {
    setExpandedFolders((prev) => ({
      ...prev,
      [folderId]: !(prev[folderId] ?? true),
    }));
    onSelectFolder(folderId);
  };

  const startCreating = (type: 'file' | 'folder', parentId: string) => {
    if (parentId !== 'root') {
      setExpandedFolders((prev) => ({ ...prev, [parentId]: true }));
    }
    setCreatingMode({ type, parentId });
    setNewItemName('');
  };

  const confirmCreating = (e: React.FormEvent) => {
    e.preventDefault();
    if (!creatingMode) return;
    const trimmed = newItemName.trim();
    if (!trimmed) {
      setCreatingMode(null);
      return;
    }
    if (creatingMode.type === 'file') {
      onCreateFile(creatingMode.parentId, trimmed);
    } else {
      onCreateFolder(creatingMode.parentId, trimmed);
    }
    setCreatingMode(null);
    setNewItemName('');
  };

  const confirmRename = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingId) return;
    const trimmed = renameValue.trim();
    if (trimmed) {
      onRenameNode(renamingId, trimmed);
    }
    setRenamingId(null);
    setRenameValue('');
  };

  const renderCreateInput = (parentId: string, depth: number) => {
    if (!creatingMode || creatingMode.parentId !== parentId) return null;
    return (
      <form
        onSubmit={confirmCreating}
        className="flex items-center gap-1 pr-2 py-1"
        style={{ paddingLeft: `${depth * 14 + 10}px` }}
      >
        {creatingMode.type === 'folder' ? (
          <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
        ) : (
          <FileCode2 className="w-3.5 h-3.5 text-blue-500 shrink-0" />
        )}
        <input
          type="text"
          autoFocus
          value={newItemName}
          onChange={(e) => setNewItemName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setCreatingMode(null);
          }}
          placeholder={creatingMode.type === 'folder' ? 'folder-name' : 'Filename.java'}
          className="min-w-0 flex-1 text-xs px-1.5 py-0.5 bg-white dark:bg-slate-800 border border-blue-500 rounded outline-none text-slate-900 dark:text-slate-100"
        />
        <button
          type="submit"
          title="Confirm"
          className="p-0.5 text-emerald-600 hover:bg-emerald-50 dark:hover:bg-slate-700 rounded cursor-pointer"
        >
          <Check className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          title="Cancel"
          onClick={() => setCreatingMode(null)}
          className="p-0.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 rounded cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </form>
    );
  };

  const renderNodes = (parentId: string, depth: number) => {
    const list = childrenMap.get(parentId) ?? [];
    return (
      <>
        {list.map((node) => {
          const isFolder = node.type === 'folder';
          const isExpanded = expandedFolders[node.id] ?? true;
          const isActive = node.id === activeFileId;
          const isSelectedFolder = isFolder && node.id === selectedFolderId;
          const isEntry = !isFolder && node.id === entryFileId;

          if (renamingId === node.id) {
            return (
              <form
                key={node.id}
                onSubmit={confirmRename}
                className="flex items-center gap-1 pr-2 py-1"
                style={{ paddingLeft: `${depth * 14 + 10}px` }}
              >
                <input
                  type="text"
                  autoFocus
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setRenamingId(null);
                  }}
                  className="min-w-0 flex-1 text-xs px-1.5 py-0.5 bg-white dark:bg-slate-800 border border-blue-500 rounded outline-none text-slate-900 dark:text-slate-100"
                />
                <button
                  type="submit"
                  className="p-0.5 text-emerald-600 hover:bg-emerald-50 rounded cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setRenamingId(null)}
                  className="p-0.5 text-slate-400 hover:bg-slate-100 rounded cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </form>
            );
          }

          return (
            <div key={node.id}>
              <div
                onClick={() => {
                  if (isFolder) {
                    toggleFolder(node.id);
                  } else {
                    onSelectFile(node.id);
                  }
                }}
                style={{ paddingLeft: `${depth * 14 + 8}px` }}
                className={`group flex items-center gap-1.5 pr-2 py-1.5 text-xs cursor-pointer select-none transition-colors ${
                  isActive
                    ? 'bg-blue-50 text-blue-700 font-medium dark:bg-blue-950/60 dark:text-blue-300'
                    : isSelectedFolder
                      ? 'bg-slate-200/70 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                      : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/70'
                }`}
              >
                {isFolder ? (
                  <>
                    {isExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    )}
                    {isExpanded ? (
                      <FolderOpen className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                    ) : (
                      <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                    )}
                  </>
                ) : (
                  <>
                    <span className="w-3.5 shrink-0" />
                    <FileCode2
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isActive ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400'
                      }`}
                    />
                  </>
                )}

                <span className="truncate flex-1" title={node.name}>
                  {node.name}
                </span>

                {!isFolder && (
                  <span className="text-[10px] text-slate-400 tabular-nums shrink-0 group-hover:hidden">
                    {isEntry ? 'Entry' : formatBytes(node.sizeBytes)}
                  </span>
                )}

                {canEdit && (
                  <div
                    className="hidden group-hover:flex items-center gap-0.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {isFolder ? (
                      <>
                        <button
                          type="button"
                          title="New file in folder"
                          onClick={() => startCreating('file', node.id)}
                          className="p-0.5 text-slate-500 hover:text-blue-600 rounded cursor-pointer"
                        >
                          <FilePlus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="New subfolder"
                          onClick={() => startCreating('folder', node.id)}
                          className="p-0.5 text-slate-500 hover:text-amber-600 rounded cursor-pointer"
                        >
                          <FolderPlus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="Upload files into folder"
                          onClick={() => onTriggerFileUpload(node.id)}
                          className="p-0.5 text-slate-500 hover:text-emerald-600 rounded cursor-pointer"
                        >
                          <Upload className="w-3 h-3" />
                        </button>
                      </>
                    ) : (
                      !isEntry && (
                        <button
                          type="button"
                          title="Set as main entry file"
                          onClick={() => onSetEntryFile(node.id)}
                          className="p-0.5 text-slate-500 hover:text-emerald-600 rounded cursor-pointer"
                        >
                          <Play className="w-3 h-3" />
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      title="Rename"
                      onClick={() => {
                        setRenamingId(node.id);
                        setRenameValue(node.name);
                      }}
                      className="p-0.5 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded cursor-pointer"
                    >
                      <Pencil className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      title="Delete"
                      onClick={() => onDeleteNode(node.id)}
                      className="p-0.5 text-slate-500 hover:text-red-600 rounded cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                )}
              </div>

              {isFolder && isExpanded && (
                <div>
                  {renderCreateInput(node.id, depth + 1)}
                  {renderNodes(node.id, depth + 1)}
                </div>
              )}
            </div>
          );
        })}
      </>
    );
  };

  return (
    <div className="w-56 shrink-0 flex flex-col border-r border-[#e2e5ec] dark:border-slate-800 bg-[#f8f9fb] dark:bg-slate-950 select-none">
      <div className="h-[38px] px-2.5 flex items-center justify-between border-b border-[#e2e5ec] dark:border-slate-800">
        <button
          type="button"
          onClick={() => onSelectFolder('root')}
          className="text-xs font-semibold text-slate-700 dark:text-slate-200 tracking-tight truncate cursor-pointer hover:text-blue-600"
          title="Workspace Files (click to target root)"
        >
          Files
        </button>

        {canEdit && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              title="New File"
              onClick={() => startCreating('file', selectedFolderId)}
              className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 rounded transition-colors cursor-pointer"
            >
              <FilePlus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="New Folder"
              onClick={() => startCreating('folder', selectedFolderId)}
              className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 rounded transition-colors cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="Upload Code Files (Unlimited Size)"
              onClick={() => onTriggerFileUpload(selectedFolderId)}
              className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 rounded transition-colors cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {uploadProgress && (
        <div className="px-2.5 py-2 border-b border-[#e2e5ec] dark:border-slate-800 bg-blue-50/70 dark:bg-blue-950/40">
          <div className="flex items-center justify-between text-[11px] text-blue-700 dark:text-blue-300 mb-1">
            <span className="truncate">{uploadProgress.label}</span>
            <span className="tabular-nums shrink-0 ml-1">
              {Math.round((uploadProgress.completed / Math.max(1, uploadProgress.total)) * 100)}%
            </span>
          </div>
          <div className="h-1.5 w-full bg-blue-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-blue-600 transition-all duration-150"
              style={{
                width: `${Math.min(100, Math.round((uploadProgress.completed / Math.max(1, uploadProgress.total)) * 100))}%`,
              }}
            />
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto py-1">
        {renderCreateInput('root', 0)}
        {renderNodes('root', 0)}
        {nodes.length === 0 && (
          <div className="px-3 py-6 text-center text-xs text-slate-400">
            No files yet.
          </div>
        )}
      </div>

      {canEdit && (
        <div className="p-2 border-t border-[#e2e5ec] dark:border-slate-800 flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => onTriggerFileUpload(selectedFolderId)}
            className="w-full py-1.5 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-[#d8dce3] dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5 text-blue-600" />
            Upload Files
          </button>
          <button
            type="button"
            onClick={() => onTriggerFolderUpload(selectedFolderId)}
            className="w-full py-1.5 px-2.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800 rounded flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <FolderPlus className="w-3.5 h-3.5 text-amber-500" />
            Upload Folder
          </button>
        </div>
      )}
    </div>
  );
};
