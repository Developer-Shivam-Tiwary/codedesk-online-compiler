import React, { useState } from 'react';
import { Check, Copy, Globe, Link2, Lock, X } from 'lucide-react';
import type { HostedProject } from '../types';

interface ShareModalProps {
  project: HostedProject;
  isUpdatingVisibility: boolean;
  onClose: () => void;
  onTogglePublic: (nextPublic: boolean) => void;
}

export const ShareModal: React.FC<ShareModalProps> = ({
  project,
  isUpdatingVisibility,
  onClose,
  onTogglePublic,
}) => {
  const [copied, setCopied] = useState(false);
  const shareUrl = `${window.location.origin}/?p=${project.id}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback select
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-[1px] p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg bg-white dark:bg-slate-900 border border-[#e2e5ec] dark:border-slate-800 rounded-lg shadow-lg overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#e2e5ec] dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Share Live Compiler Link
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Anyone who opens this link can view all files and folders in{' '}
            <span className="font-semibold text-slate-800 dark:text-slate-200">{project.title}</span>{' '}
            and execute the code with live output. Only you can edit or upload files while signed in.
          </p>

          <div className="flex items-center justify-between p-3 rounded-md bg-[#f8f9fb] dark:bg-slate-800/70 border border-[#e2e5ec] dark:border-slate-700">
            <div className="flex items-center gap-2.5 min-w-0">
              {project.isPublic ? (
                <Globe className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <Lock className="w-4 h-4 text-slate-500 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  {project.isPublic ? 'Public Link Active' : 'Private Workspace'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {project.isPublic
                    ? 'Viewers can browse files and run code live (read-only)'
                    : 'Only you can open this project'}
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={isUpdatingVisibility}
              onClick={() => onTogglePublic(!project.isPublic)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                project.isPublic
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200'
              }`}
            >
              {isUpdatingVisibility
                ? 'Updating...'
                : project.isPublic
                  ? 'Make Private'
                  : 'Enable Link'}
            </button>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Shareable URL
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                value={shareUrl}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 text-xs font-mono px-3 py-2 bg-[#f8f9fb] dark:bg-slate-800 border border-[#d8dce3] dark:border-slate-700 rounded-md text-slate-800 dark:text-slate-200 outline-none"
              />
              <button
                type="button"
                onClick={handleCopy}
                className="px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy Link'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
