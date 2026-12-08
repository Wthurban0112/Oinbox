// Rich Text & Raw HTML editor for Booking Event Type descriptions.
// Uses TipTap (StarterKit + Placeholder + FontSize extensions) matching OpenInbox's light/dark theme,
// with Font Size increment/decrement & preset controls, Heading toggle, an inline Insert/Edit
// Hyperlink bar (defaulting to target="_blank" rel="noopener noreferrer"), and a Raw HTML "< >" toggle.
import { useEffect, useRef, useState } from 'react';
import { EditorContent, Extension, Mark, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extension-placeholder';
import {
  AArrowDown,
  AArrowUp,
  Bold,
  Code2,
  Heading2,
  Italic,
  Link2,
  List,
  ListOrdered,
  Underline,
  Unlink,
  X,
} from 'lucide-react';
import { Button } from '../../web/components/ui/button';
import { Input } from '../../web/components/ui/form';
import { Tooltip } from '../../web/components/ui/tooltip';
import { cn } from '../../web/lib/utils';
import {
  escapeHtmlBasic,
  looksLikeHtml,
  normalizeFontSizeValue,
  normalizeUserLinkUrl,
  parseFontSizePx,
  plainTextDescriptionToHtml,
} from '../shared/description';
import { sanitizeBookingDescriptionClient } from './descriptionHtml';

const FONT_SIZE_STEPS = [12, 14, 16, 18, 20, 24, 28, 32, 36, 42, 48] as const;
const DEFAULT_BODY_PX = 14;
const DEFAULT_HEADING_PX: Record<number, number> = { 1: 24, 2: 20, 3: 17, 4: 15, 5: 14, 6: 13 };

// Inline font-size mark (<span style="font-size:20px">...</span>) for highlighted text and for
// any pasted HTML tag carrying an inline font-size (span, strong, b, em, i, u, a, div, li, etc.).
const InlineFontSize = Mark.create({
  name: 'fontSize',
  addAttributes() {
    return {
      size: {
        default: null,
        parseHTML: (el) => normalizeFontSizeValue((el as HTMLElement).style?.fontSize ?? ''),
        renderHTML: (attrs) => (attrs.size ? { style: `font-size:${attrs.size}` } : {}),
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: '*',
        getAttrs: (node) => {
          const el = node as HTMLElement;
          if (!el?.style?.fontSize) return false;
          // Headings and paragraphs carry their own block-level fontSize attribute via BlockFontSize.
          if (/^(?:H[1-6]|P)$/.test(el.tagName)) return false;
          const size = normalizeFontSizeValue(el.style.fontSize);
          return size ? { size } : false;
        },
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes, 0];
  },
});

function blockStyleFromAttrs(attrs: { fontSize?: string | null; textAlign?: string | null }): Record<string, string> {
  const parts: string[] = [];
  if (attrs.fontSize) parts.push(`font-size:${attrs.fontSize}`);
  if (attrs.textAlign) parts.push(`text-align:${attrs.textAlign}`);
  return parts.length ? { style: parts.join(';') } : {};
}

// Block-level font-size & alignment attributes so pasted or edited HTML like
// <h2 style="font-size:32px">...</h2> and <p style="font-size:18px;text-align:center">...</p>
// round-trips faithfully between Raw HTML and Visual modes.
const BlockFontSize = Extension.create({
  name: 'blockFontSize',
  addGlobalAttributes() {
    return [
      {
        types: ['heading', 'paragraph'],
        attributes: {
          fontSize: {
            default: null,
            parseHTML: (el) => normalizeFontSizeValue((el as HTMLElement).style?.fontSize ?? ''),
            renderHTML: (attrs) => blockStyleFromAttrs({ fontSize: attrs.fontSize as string | null }),
          },
          textAlign: {
            default: null,
            parseHTML: (el) => {
              const v = ((el as HTMLElement).style?.textAlign ?? '').trim().toLowerCase();
              return /^(?:left|center|right|justify)$/.test(v) ? v : null;
            },
            renderHTML: (attrs) => blockStyleFromAttrs({ textAlign: attrs.textAlign as string | null }),
          },
        },
      },
    ];
  },
});

function currentFontSizePx(editor: Editor | null): number {
  if (!editor) return DEFAULT_BODY_PX;
  const markSize = editor.getAttributes('fontSize')?.size as string | undefined;
  const fromMark = parseFontSizePx(markSize);
  if (fromMark) return fromMark;

  if (editor.isActive('heading')) {
    const attrs = editor.getAttributes('heading') as { fontSize?: string; level?: number };
    const fromHeading = parseFontSizePx(attrs.fontSize);
    if (fromHeading) return fromHeading;
    return DEFAULT_HEADING_PX[attrs.level ?? 2] ?? 20;
  }

  const paraAttrs = editor.getAttributes('paragraph') as { fontSize?: string };
  const fromPara = parseFontSizePx(paraAttrs.fontSize);
  if (fromPara) return fromPara;

  return DEFAULT_BODY_PX;
}

function applyFontSizeToEditor(editor: Editor, px: number | null) {
  const sizeVal = px ? `${px}px` : null;
  const { empty, $from, $to } = editor.state.selection;
  const sameBlock = $from.parent === $to.parent;
  const spansWholeBlock = sameBlock && $from.parentOffset === 0 && $to.parentOffset === $from.parent.content.size;
  const activeBlockType = editor.isActive('heading') ? 'heading' : editor.isActive('paragraph') ? 'paragraph' : null;

  if ((empty || spansWholeBlock) && activeBlockType) {
    // Update the entire heading/paragraph cleanly (e.g. <h2 style="font-size:32px">Meeting Agenda</h2>)
    const chain = editor.chain().focus();
    if (!empty) {
      chain.unsetMark('fontSize');
    } else if (editor.isActive('fontSize')) {
      chain.extendMarkRange('fontSize').unsetMark('fontSize');
    }
    chain.updateAttributes(activeBlockType, { fontSize: sizeVal }).run();
    return;
  }

  if (sizeVal) {
    editor.chain().focus().setMark('fontSize', { size: sizeVal }).run();
  } else {
    editor.chain().focus().unsetMark('fontSize').run();
  }
}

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
  const editorRef = useRef<Editor | null>(null);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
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
      InlineFontSize,
      BlockFontSize,
      Placeholder.configure({ placeholder }),
    ],
    editorProps: {
      // Sanitize clipboard HTML pastes while preserving safe font-size, headings, lists, and links.
      transformPastedHTML: (html) => sanitizeBookingDescriptionClient(html),
      // If a user pastes raw HTML code (e.g. <h2 style="font-size:32px">Meeting Agenda</h2>)
      // directly into Visual mode, sanitize and apply it as formatted HTML automatically.
      handlePaste: (_view, event) => {
        const dt = event.clipboardData;
        if (!dt) return false;
        const htmlData = dt.getData('text/html');
        const plainData = dt.getData('text/plain');
        if (!htmlData && plainData && looksLikeHtml(plainData)) {
          const cleaned = sanitizeBookingDescriptionClient(plainData);
          if (cleaned) {
            event.preventDefault();
            editorRef.current?.chain().focus().insertContent(cleaned).run();
            return true;
          }
        }
        return false;
      },
    },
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
    editorRef.current = editor;
  }, [editor]);

  useEffect(() => {
    if (linkOpen) {
      const id = window.setTimeout(() => urlInputRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [linkOpen]);

  const activePx = currentFontSizePx(editor);

  const stepFontSize = (direction: 1 | -1) => {
    if (!editor || rawMode) return;
    if (direction === 1) {
      const next = FONT_SIZE_STEPS.find((s) => s > activePx) ?? Math.min(72, activePx + 4);
      applyFontSizeToEditor(editor, next);
    } else {
      const prev = [...FONT_SIZE_STEPS].reverse().find((s) => s < activePx) ?? Math.max(10, activePx - 2);
      applyFontSizeToEditor(editor, prev);
    }
  };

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
      const current = editor ? (editor.isEmpty ? '' : editor.getHTML()) : value;
      setRawHtml(current);
      setLinkOpen(false);
      setRawMode(true);
    } else {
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

  const sizeOptions = [...new Set([...FONT_SIZE_STEPS, activePx])].sort((a, b) => a - b);

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-surface transition-colors focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20">
      {/* Compact Formatting Toolbar */}
      <div className="flex flex-wrap items-center gap-0.5 border-b border-border bg-surface-2/60 px-2 py-1.5">
        {toolBtn('Bold (Ctrl+B)', Bold, Boolean(editor?.isActive('bold')), () => editor?.chain().focus().toggleBold().run(), rawMode)}
        {toolBtn('Italic (Ctrl+I)', Italic, Boolean(editor?.isActive('italic')), () => editor?.chain().focus().toggleItalic().run(), rawMode)}
        {toolBtn('Underline (Ctrl+U)', Underline, Boolean(editor?.isActive('underline')), () => editor?.chain().focus().toggleUnderline().run(), rawMode)}

        <div className="mx-1 h-4 w-px bg-border" />

        {toolBtn('Heading', Heading2, Boolean(editor?.isActive('heading')), () => editor?.chain().focus().toggleHeading({ level: 2 }).run(), rawMode)}

        {/* Font Size Decrement / Selector / Increment */}
        <div className="inline-flex items-center rounded-md border border-border/80 bg-surface/60 px-0.5">
          {toolBtn('Decrease font size', AArrowDown, false, () => stepFontSize(-1), rawMode || activePx <= 10)}
          <select
            aria-label="Font size"
            disabled={rawMode}
            value={String(activePx)}
            onChange={(e) => {
              if (!editor) return;
              const next = Number(e.target.value);
              if (Number.isFinite(next) && next > 0) applyFontSizeToEditor(editor, next);
            }}
            className={cn(
              'h-7 rounded-md border border-transparent bg-transparent px-1 font-mono text-[11.5px] font-medium text-fg outline-none transition-colors hover:bg-surface-3/70',
              rawMode && 'cursor-not-allowed opacity-40',
            )}
          >
            {sizeOptions.map((px) => (
              <option key={px} value={px} className="bg-surface text-fg">
                {px}px
              </option>
            ))}
          </select>
          {toolBtn('Increase font size', AArrowUp, false, () => stepFontSize(1), rawMode || activePx >= 72)}
        </div>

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
          placeholder='<h2 style="font-size:32px">Meeting Agenda</h2>&#10;<p>Review our <a href="https://example.com/prep" target="_blank" rel="noopener noreferrer">Prep Guide</a> before we meet.</p>'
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
