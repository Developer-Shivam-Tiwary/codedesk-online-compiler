import React from 'react';
import { Settings, X } from 'lucide-react';
import type { EditorSettings } from '../types';

interface SettingsModalProps {
  settings: EditorSettings;
  onChange: (next: EditorSettings) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ settings, onChange, onClose }) => {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-[1px] p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm bg-white dark:bg-slate-900 border border-[#e2e5ec] dark:border-slate-800 rounded-lg shadow-lg overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#e2e5ec] dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Settings className="w-4 h-4 text-slate-600 dark:text-slate-300" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Editor Settings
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

        <div className="p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Font Size</span>
            <div className="flex items-center gap-1.5">
              {[12, 13.5, 15, 16].map((size) => (
                <button
                  key={size}
                  type="button"
                  onClick={() => onChange({ ...settings, fontSize: size })}
                  className={`px-2.5 py-1 rounded border tabular-nums cursor-pointer ${
                    settings.fontSize === size
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#d8dce3] dark:border-slate-700'
                  }`}
                >
                  {size}px
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Indent Spaces</span>
            <div className="flex items-center gap-1.5">
              {[2, 4].map((tabSize) => (
                <button
                  key={tabSize}
                  type="button"
                  onClick={() => onChange({ ...settings, tabSize })}
                  className={`px-3 py-1 rounded border tabular-nums cursor-pointer ${
                    settings.tabSize === tabSize
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#d8dce3] dark:border-slate-700'
                  }`}
                >
                  {tabSize}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Word Wrap</span>
            <button
              type="button"
              onClick={() => onChange({ ...settings, wordWrap: !settings.wordWrap })}
              className={`px-3 py-1 rounded border cursor-pointer ${
                settings.wordWrap
                  ? 'bg-emerald-600 text-white border-emerald-600'
                  : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#d8dce3] dark:border-slate-700'
              }`}
            >
              {settings.wordWrap ? 'On' : 'Off'}
            </button>
          </div>

          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Appearance</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onChange({ ...settings, darkTheme: false })}
                className={`px-3 py-1 rounded border cursor-pointer ${
                  !settings.darkTheme
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#d8dce3] dark:border-slate-700'
                }`}
              >
                Light
              </button>
              <button
                type="button"
                onClick={() => onChange({ ...settings, darkTheme: true })}
                className={`px-3 py-1 rounded border cursor-pointer ${
                  settings.darkTheme
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#d8dce3] dark:border-slate-700'
                }`}
              >
                Dark
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
