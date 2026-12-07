// Rich Text & Raw HTML editor for Booking Event Type descriptions.
// Uses TipTap (StarterKit + Placeholder) matching OpenInbox's light/dark theme, with an inline
// Insert/Edit Hyperlink popover (defaulting to target="_blank" rel="noopener noreferrer") and
// a Raw HTML "< >" mode toggle.
import { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extension-placeholder';
import { Bold, Code2, Italic, Link2, List, ListOrdered, Underline, Unlink, X } from 'lucide-react';
import { Button } from '../../web/components/ui/button';
import { Input } from '../../web/components/ui/form';
import { Tooltip } from '../../web/components/ui/tooltip';
import { cn } from '../../web/lib/utils';
import {
  escapeHtmlBasic,
  looksLikeHtml,
  normalizeUserLinkUrl,
  plainTextDescriptionToHtml,
} from '../shared/description';
import { sanitizeBookingDescriptionClient } from './descriptionHtml';

export interface DescriptionEditorProps {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
}

function initialEditorHtml(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return looksLikeHtml(trimmed) ? sanitizeBookingDescriptionClient(trimmed) : plainTextDescriptionToHtml(trimmed);
}

export function DescriptionEditor({
  value,
  onChange,
  placeholder = 'Share what to expect, prep links, or a brief agenda…',
}: DescriptionEditorProps) {
  const [rawMode, setRawMode] = useState(false);
  const [rawHtml, setRawHtml] = useState(() => (value.trim() ? initialEditorHtml(value) : ''));
  const [, setTick] = useState(0);

  // Inline hyperlink editor bar state
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkText, setLinkText] = useState('');
  const [linkError, setLinkError] = useState('');
  const [editingExistingLink, setEditingExistingLink] = useState(false);
  const savedSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: false,
        codeBlock: false,
        link: {
          openOnClick: false,
          autolink: true,
          defaultProtocol: 'https',
          HTMLAttributes: {
            target: '_blank',
            rel: 'noopener noreferrer',
          },
        },
      }),
      Placeholder.configure({ placeholder }),
    ],
    content: initialEditorHtml(value),
    onUpdate: ({ editor: ed }) => {
      const nextHtml = ed.isEmpty ? '' : ed.getHTML();
      setRawHtml(nextHtml);
      onChange(nextHtml);
    },
    onSelectionUpdate: () => setTick((t) => t + 1),
    onTransaction: () => setTick((t) => t + 1),
  });

  useEffect(() => {
    if (linkOpen) {
      const id = window.setTimeout(() => urlInputRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [linkOpen]);

  const openLinkBar = () => {
    if (!editor || rawMode) return;
    const isLink = editor.isActive('link');
    if (isLink) {
      editor.chain().focus().extendMarkRange('link').run();
    }
    const { from, to } = editor.state.selection;
    savedSelectionRef.current = { from, to };
    const selectedText = editor.state.doc.textBetween(from, to, ' ');
    const currentHref = isLink ? String(editor.getAttributes('link').href ?? '') : '';
    setEditingExistingLink(isLink);
    setLinkUrl(currentHref);
    setLinkText(selectedText);
    setLinkError('');
    setLinkOpen(true);
  };

  const applyLink = () => {
    if (!editor) return;
    const normalized = normalizeUserLinkUrl(linkUrl);
    if (!normalized) {
      setLinkError('Enter a valid http(s), mailto, or tel URL.');
      return;
    }

    const label = linkText.trim() || normalized;
    const sel = savedSelectionRef.current;

    if (sel) {
      editor.chain().focus().setTextSelection(sel).run();
    } else {
      editor.chain().focus().run();
    }

    const { from, to } = editor.state.selection;
    const selectedText = editor.state.doc.textBetween(from, to, ' ');

    if (from === to || selectedText !== label) {
      // Insert or replace the range with the requested text + safe link attributes.
      const anchorHtml = `<a href="${escapeHtmlBasic(normalized)}" target="_blank" rel="noopener noreferrer">${escapeHtmlBasic(label)}</a>`;
      editor.chain().focus().insertContentAt({ from, to }, anchorHtml).run();
    } else {
      editor
        .chain()
        .focus()
        .extendMarkRange('link')
        .setLink({ href: normalized, target: '_blank', rel: 'noopener noreferrer' })
        .run();
    }

    setLinkOpen(false);
    setLinkError('');
  };

  const removeLink = () => {
    if (!editor) return;
    const sel = savedSelectionRef.current;
    if (sel) editor.chain().focus().setTextSelection(sel).run();
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    setLinkOpen(false);
    setLinkError('');
  };

  const toggleRawMode = () => {
    if (!rawMode) {
      // Visual -> Raw HTML
      const current = editor ? (editor.isEmpty ? '' : editor.getHTML()) : value;
      setRawHtml(current);
      setLinkOpen(false);
      setRawMode(true);
    } else {
      // Raw HTML -> Visual (sanitize so preview stays safe & faithful)
      const cleaned = sanitizeBookingDescriptionClient(rawHtml);
      setRawHtml(cleaned);
      onChange(cleaned);
      if (editor) {
        editor.commands.setContent(cleaned, { emitUpdate: false });
      }
      setRawMode(false);
    }
  };

  const handleRawChange = (next: string) => {
    setRawHtml(next);
    onChange(next);
  };

  const toolBtn = (label: string, Icon: typeof Bold, active: boolean, run: () => void, disabled = false) => (
    <Tooltip key={label} content={label}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onMouseDown={(e) => {
          e.preventDefault();
          if (!disabled) run();
        }}
        className={cn(
          'grid h-7 w-7 place-items-center rounded-md transition-colors',
          disabled
            ? 'cursor-not-allowed opacity-40 text-faint'
            : active
              ? 'bg-surface-3 text-fg'
              : 'text-muted hover:bg-surface-3/70 hover:text-fg',
        )}
      >
        <Icon className="h-[14px] w-[14px]" />
      </button>
    </Tooltip>
  );

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-surface transition-colors focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20">
      {/* Compact Formatting Toolbar */}
      <div className="flex flex-wrap items-center gap-0.5 border-b border-border bg-surface-2/60 px-2 py-1.5">
        {toolBtn('Bold (Ctrl+B)', Bold, Boolean(editor?.isActive('bold')), () => editor?.chain().focus().toggleBold().run(), rawMode)}
        {toolBtn('Italic (Ctrl+I)', Italic, Boolean(editor?.isActive('italic')), () => editor?.chain().focus().toggleItalic().run(), rawMode)}
        {toolBtn('Underline (Ctrl+U)', Underline, Boolean(editor?.isActive('underline')), () => editor?.chain().focus().toggleUnderline().run(), rawMode)}

        <div className="mx-1 h-4 w-px bg-border" />

        {toolBtn('Bullet list', List, Boolean(editor?.isActive('bulletList')), () => editor?.chain().focus().toggleBulletList().run(), rawMode)}
        {toolBtn('Numbered list', ListOrdered, Boolean(editor?.isActive('orderedList')), () => editor?.chain().focus().toggleOrderedList().run(), rawMode)}

        <div className="mx-1 h-4 w-px bg-border" />

        {toolBtn('Insert / Edit link', Link2, linkOpen || Boolean(editor?.isActive('link')), openLinkBar, rawMode)}

        <div className="flex-1" />

        <Tooltip content={rawMode ? 'Switch to Visual Editor' : 'Edit Raw HTML'}>
          <button
            type="button"
            aria-label={rawMode ? 'Switch to Visual Editor' : 'Edit Raw HTML'}
            aria-pressed={rawMode}
            onClick={toggleRawMode}
            className={cn(
              'inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors',
              rawMode
                ? 'bg-primary-soft text-primary-text'
                : 'text-muted hover:bg-surface-3/70 hover:text-fg',
            )}
          >
            <Code2 className="h-3.5 w-3.5" />
            <span>HTML</span>
          </button>
        </Tooltip>
      </div>

      {/* Inline Insert / Edit Hyperlink Bar */}
      {linkOpen && !rawMode && (
        <div
          className="space-y-2 border-b border-border bg-surface-2/80 px-3 py-2.5"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setLinkOpen(false);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              applyLink();
            }
          }}
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Link text</label>
              <Input
                value={linkText}
                onChange={(e) => setLinkText(e.target.value)}
                placeholder="e.g. Prep Checklist"
                className="h-8 text-xs"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">URL (opens in new tab)</label>
              <Input
                ref={urlInputRef}
                value={linkUrl}
                onChange={(e) => {
                  setLinkUrl(e.target.value);
                  if (linkError) setLinkError('');
                }}
                placeholder="https://example.com/prep"
                className="h-8 font-mono text-xs"
              />
            </div>
          </div>
          {linkError && <div className="text-[11.5px] text-danger">{linkError}</div>}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {editingExistingLink && (
              <Button type="button" size="xs" variant="ghost" icon={<Unlink className="h-3.5 w-3.5" />} onClick={removeLink}>
                Remove link
              </Button>
            )}
            <Button type="button" size="xs" icon={<X className="h-3.5 w-3.5" />} onClick={() => setLinkOpen(false)}>
              Cancel
            </Button>
            <Button type="button" size="xs" variant="primary" onClick={applyLink}>
              {editingExistingLink ? 'Update link' : 'Insert link'}
            </Button>
          </div>
        </div>
      )}

      {/* Editor Body: Visual TipTap vs Raw HTML */}
      {rawMode ? (
        <textarea
          value={rawHtml}
          onChange={(e) => handleRawChange(e.target.value)}
          rows={6}
          spellCheck={false}
          aria-label="Raw HTML description"
          placeholder="<p>Quick intro call. Review our <a href=&quot;https://example.com/prep&quot; target=&quot;_blank&quot; rel=&quot;noopener noreferrer&quot;>Prep Guide</a> before we meet.</p>"
          className="block w-full resize-y bg-surface p-3 font-mono text-xs leading-relaxed text-fg placeholder:text-faint outline-none"
        />
      ) : (
        <div className="editor editor-booking text-fg">
          <EditorContent editor={editor} />
        </div>
      )}
    </div>
  );
}
