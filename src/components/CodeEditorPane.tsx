import React, { useMemo } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { java } from '@codemirror/lang-java';
import { python } from '@codemirror/lang-python';
import { cpp } from '@codemirror/lang-cpp';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { EditorSettings, LanguageId } from '../types';

interface CodeEditorPaneProps {
  fileName: string;
  language: LanguageId;
  value: string;
  readOnly: boolean;
  loading?: boolean;
  settings: EditorSettings;
  onChange: (value: string) => void;
  onCursorChange: (pos: { line: number; col: number }) => void;
}

const lightSyntax = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: '#1d4ed8' },
  { tag: [t.typeName, t.className, t.standard(t.typeName)], color: '#1d4ed8' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#1d4ed8' },
  { tag: [t.string, t.special(t.string), t.character], color: '#15803d' },
  { tag: [t.number, t.integer, t.float, t.bool, t.null], color: '#c2410c' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: '#64748b', fontStyle: 'italic' },
  { tag: [t.variableName], color: '#0f172a' },
  { tag: [t.propertyName], color: '#1e293b' },
  { tag: [t.operator, t.punctuation, t.bracket, t.paren, t.brace], color: '#334155' },
  { tag: [t.annotation, t.meta], color: '#7c3aed' },
]);

const darkSyntax = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: '#60a5fa' },
  { tag: [t.typeName, t.className, t.standard(t.typeName)], color: '#93c5fd' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#7dd3fc' },
  { tag: [t.string, t.special(t.string), t.character], color: '#4ade80' },
  { tag: [t.number, t.integer, t.float, t.bool, t.null], color: '#fb923c' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: '#64748b', fontStyle: 'italic' },
  { tag: [t.variableName], color: '#e2e8f0' },
  { tag: [t.propertyName], color: '#cbd5e1' },
  { tag: [t.operator, t.punctuation, t.bracket, t.paren, t.brace], color: '#94a3b8' },
  { tag: [t.annotation, t.meta], color: '#c084fc' },
]);

function getLanguageExtension(fileName: string, fallbackLang: LanguageId) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.java')) return java();
  if (lower.endsWith('.py')) return python();
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.cxx') || lower.endsWith('.hpp') || lower.endsWith('.c') || lower.endsWith('.h')) {
    return cpp();
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs') || lower.endsWith('.jsx')) {
    return javascript({ jsx: true });
  }
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) {
    return javascript({ jsx: true, typescript: true });
  }
  if (lower.endsWith('.json')) return json();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return html();
  if (lower.endsWith('.css')) return css();

  switch (fallbackLang) {
    case 'java':
      return java();
    case 'python':
      return python();
    case 'cpp':
    case 'c':
      return cpp();
    case 'javascript':
      return javascript();
    default:
      return java();
  }
}

export const CodeEditorPane: React.FC<CodeEditorPaneProps> = ({
  fileName,
  language,
  value,
  readOnly,
  loading,
  settings,
  onChange,
  onCursorChange,
}) => {
  const extensions = useMemo(() => {
    const isDark = settings.darkTheme;
    const baseTheme = EditorView.theme(
      {
        '&': {
          backgroundColor: isDark ? '#0f172a' : '#ffffff',
          color: isDark ? '#e2e8f0' : '#0f172a',
          fontSize: `${settings.fontSize}px`,
        },
        '.cm-content': {
          caretColor: isDark ? '#60a5fa' : '#1d4ed8',
          paddingTop: '8px',
          paddingBottom: '40px',
        },
        '.cm-cursor, .cm-dropCursor': {
          borderLeftColor: isDark ? '#60a5fa' : '#1d4ed8',
          borderLeftWidth: '2px',
        },
        '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
          backgroundColor: isDark ? '#1e3a8a' : '#dbeafe',
        },
      },
      { dark: isDark }
    );

    const list = [
      getLanguageExtension(fileName, language),
      baseTheme,
      syntaxHighlighting(isDark ? darkSyntax : lightSyntax),
      EditorState.tabSize.of(settings.tabSize),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const line = update.state.doc.lineAt(head);
          onCursorChange({ line: line.number, col: head - line.from + 1 });
        }
      }),
    ];

    if (settings.wordWrap) {
      list.push(EditorView.lineWrapping);
    }

    return list;
  }, [fileName, language, settings.darkTheme, settings.fontSize, settings.tabSize, settings.wordWrap, onCursorChange]);

  if (loading) {
    return (
      <div className="h-full w-full flex items-center justify-center bg-white dark:bg-slate-900 text-sm text-slate-500">
        Loading file content...
      </div>
    );
  }

  return (
    <div className="h-full w-full overflow-hidden bg-white dark:bg-slate-900">
      <CodeMirror
        value={value}
        height="100%"
        className="h-full"
        theme="none"
        readOnly={readOnly}
        editable={!readOnly}
        extensions={extensions}
        onChange={onChange}
        basicSetup={{
          lineNumbers: true,
          highlightActiveLineGutter: true,
          highlightActiveLine: true,
          foldGutter: true,
          dropCursor: !readOnly,
          allowMultipleSelections: true,
          indentOnInput: !readOnly,
          bracketMatching: true,
          closeBrackets: !readOnly,
          autocompletion: !readOnly,
          rectangularSelection: true,
          highlightSelectionMatches: true,
          tabSize: settings.tabSize,
        }}
      />
    </div>
  );
};
