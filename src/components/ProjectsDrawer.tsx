import React, { useState } from 'react';
import { Check, Copy, FolderCode, Globe, Lock, Plus, Trash2, X } from 'lucide-react';
import { formatBytes, LANGUAGES, type HostedProject } from '../types';

interface ProjectsDrawerProps {
  projects: HostedProject[];
  activeProjectId: string | null;
  loading: boolean;
  onClose: () => void;
  onOpenProject: (projectId: string) => void;
  onCreateNew: () => void;
  onDeleteProject: (projectId: string) => void;
}

export const ProjectsDrawer: React.FC<ProjectsDrawerProps> = ({
  projects,
  activeProjectId,
  loading,
  onClose,
  onOpenProject,
  onCreateNew,
  onDeleteProject,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const handleCopyLink = async (projectId: string) => {
    const url = `${window.location.origin}/?p=${projectId}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(projectId);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-[1px] p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[82vh] flex flex-col bg-white dark:bg-slate-900 border border-[#e2e5ec] dark:border-slate-800 rounded-lg shadow-lg overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#e2e5ec] dark:border-slate-800">
          <div className="flex items-center gap-2">
            <FolderCode className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              My Hosted Workspaces
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onCreateNew();
                onClose();
              }}
              className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              New Workspace
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-[#eef0f4] dark:divide-slate-800">
          {loading ? (
            <div className="py-12 text-center text-xs text-slate-500">
              Loading your hosted workspaces...
            </div>
          ) : projects.length === 0 ? (
            <div className="py-12 px-6 text-center">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">
                No hosted workspaces yet
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Click Save in the left toolbar to host your current code and generate a shareable execution link.
              </p>
            </div>
          ) : (
            projects.map((prj) => {
              const langLabel = LANGUAGES[prj.language]?.label ?? prj.language;
              const isCurrent = prj.id === activeProjectId;
              return (
                <div
                  key={prj.id}
                  className={`px-5 py-3 flex items-center justify-between gap-4 hover:bg-[#f8f9fb] dark:hover:bg-slate-800/50 transition-colors ${
                    isCurrent ? 'bg-blue-50/50 dark:bg-blue-950/30' : ''
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onOpenProject(prj.id);
                      onClose();
                    }}
                    className="min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {prj.title}
                      </span>
                      {isCurrent && (
                        <span className="text-[11px] text-blue-600 dark:text-blue-400 font-medium">
                          · Open
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      <span>{langLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {prj.fileCount} {prj.fileCount === 1 ? 'file' : 'files'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{formatBytes(prj.totalBytes)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1">
                        {prj.isPublic ? (
                          <>
                            <Globe className="w-3 h-3 text-emerald-600" />
                            Public link
                          </>
                        ) : (
                          <>
                            <Lock className="w-3 h-3 text-slate-400" />
                            Private
                          </>
                        )}
                      </span>
                    </div>
                  </button>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleCopyLink(prj.id)}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-[#d8dce3] dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      {copiedId === prj.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedId === prj.id ? 'Copied' : 'Copy Link'}
                    </button>

                    {confirmDeleteId === prj.id ? (
                      <button
                        type="button"
                        onClick={() => {
                          onDeleteProject(prj.id);
                          setConfirmDeleteId(null);
                        }}
                        className="px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer whitespace-nowrap"
                      >
                        Confirm
                      </button>
                    ) : (
                      <button
                        type="button"
                        title="Delete workspace"
                        onClick={() => setConfirmDeleteId(prj.id)}
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 rounded cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
