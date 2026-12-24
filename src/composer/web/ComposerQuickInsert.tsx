// Modular Composer Quick-Insert UI (Slash command `/` + Bottom Toolbar `⚡ Quick Insert` button).
// Scoped to the composer's active sending mailbox and strictly backed by authenticated /api/composer/quick-insert/* endpoints.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Editor } from '@tiptap/react';
import {
  ArrowLeft,
  BookOpen,
  Calendar,
  CornerDownLeft,
  FileSignature,
  Loader2,
  Search,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
import type { Address } from '../../web/lib/types';
import { cn } from '../../web/lib/utils';
import { Button } from '../../web/components/ui/button';
import { Input } from '../../web/components/ui/form';
import { useToast } from '../../web/components/ui/overlay';
import { Tooltip } from '../../web/components/ui/tooltip';
import {
  bookingLinkToInsertHtml,
  filterQuickInsertCatalog,
  matchSlashQueryBeforeCursor,
  signatureLinkToInsertHtml,
  snippetToInsertHtml,
  type QuickInsertItem,
} from '../slash';
import type {
  ComposerQuickInsertCatalog,
  QuickInsertBookingLink,
  QuickInsertBookingLogResponse,
  QuickInsertKnowledgeSnippet,
  QuickInsertSignatureLinkResponse,
  QuickInsertSignatureTemplate,
} from '../types';

export interface SlashRange {
  from: number;
  to: number;
  query: string;
}

export interface QuickInsertAnchorRect {
  left: number;
  top: number;
  bottom: number;
}

export interface QuickInsertState {
  open: boolean;
  mode: 'slash' | 'button';
  query: string;
  slashRange: SlashRange | null;
  anchor: QuickInsertAnchorRect | null;
}

export function detectSlashTrigger(editor: Editor | null): SlashRange | null {
  if (!editor || editor.isDestroyed) return null;
  const { selection } = editor.state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if ($from.parent.type.name === 'codeBlock') return null;
  if (editor.isActive('link')) return null;

  // Use '\n' as leafText for inline hardBreaks (nodeSize 1) so offsets stay 1:1 with ProseMirror positions.
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\n');
  const match = matchSlashQueryBeforeCursor(textBefore);
  if (!match) return null;

  const blockStart = $from.start();
  return {
    from: blockStart + match.startOffset,
    to: selection.from,
    query: match.query,
  };
}

export function useComposerQuickInsert({
  editor,
  mailboxId,
  toRecipients,
  onAddRecipient,
}: {
  editor: Editor | null;
  mailboxId: number;
  toRecipients: Address[];
  onAddRecipient?: (addr: Address) => void;
}) {
  const [state, setState] = useState<QuickInsertState>({
    open: false,
    mode: 'slash',
    query: '',
    slashRange: null,
    anchor: null,
  });

  // Tracks the ProseMirror position where the user explicitly dismissed a slash popup via Escape
  // so it does not immediately reopen while they keep typing at that same slash.
  const dismissedSlashPos = useRef<number | null>(null);
  const triggerButtonRef = useRef<HTMLButtonElement>(null);

  const close = useCallback((rememberDismissPos = false) => {
    setState((prev) => {
      if (rememberDismissPos && prev.mode === 'slash' && prev.slashRange) {
        dismissedSlashPos.current = prev.slashRange.from;
      }
      if (!prev.open) return prev;
      return { open: false, mode: 'slash', query: '', slashRange: null, anchor: null };
    });
  }, []);

  const openFromButton = useCallback(() => {
    setState((prev) => {
      if (prev.open && prev.mode === 'button') {
        return { open: false, mode: 'slash', query: '', slashRange: null, anchor: null };
      }
      const rect = triggerButtonRef.current?.getBoundingClientRect();
      return {
        open: true,
        mode: 'button',
        query: '',
        slashRange: null,
        anchor: rect
          ? { left: rect.left, top: rect.top, bottom: rect.bottom }
          : { left: Math.max(16, window.innerWidth / 2 - 180), top: window.innerHeight - 120, bottom: window.innerHeight - 90 },
      };
    });
  }, []);

  const setButtonQuery = useCallback((query: string) => {
    setState((prev) => (prev.open ? { ...prev, query } : prev));
  }, []);

  // Sync slash command state with TipTap updates & cursor movements.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;

    const syncSlash = () => {
      const match = detectSlashTrigger(editor);
      if (!match) {
        dismissedSlashPos.current = null;
        setState((prev) => (prev.open && prev.mode === 'slash' ? { open: false, mode: 'slash', query: '', slashRange: null, anchor: null } : prev));
        return;
      }
      if (dismissedSlashPos.current === match.from) return;

      let anchor: QuickInsertAnchorRect | null = null;
      try {
        const coords = editor.view.coordsAtPos(match.from);
        anchor = { left: coords.left, top: coords.top, bottom: coords.bottom };
      } catch {
        // Fallback if editor view isn't mounted yet
      }
      setState({
        open: true,
        mode: 'slash',
        query: match.query,
        slashRange: match,
        anchor,
      });
    };

    editor.on('update', syncSlash);
    editor.on('selectionUpdate', syncSlash);
    return () => {
      editor.off('update', syncSlash);
      editor.off('selectionUpdate', syncSlash);
    };
  }, [editor]);

  return {
    state,
    close,
    openFromButton,
    setButtonQuery,
    triggerButtonRef,
    mailboxId,
    toRecipients,
    onAddRecipient,
  };
}

export function QuickInsertToolbarButton({
  buttonRef,
  active,
  onClick,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip content="Quick Insert (or type / in the message)">
      <button
        ref={buttonRef}
        type="button"
        aria-label="Quick Insert"
        aria-expanded={active}
        onMouseDown={(e) => {
          // Keep TipTap cursor selection intact when opening from the toolbar.
          e.preventDefault();
        }}
        onClick={onClick}
        className={cn(
          'inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] font-medium transition-colors',
          active
            ? 'bg-primary/15 text-primary-text ring-1 ring-primary/35'
            : 'text-muted hover:bg-surface-2 hover:text-fg',
        )}
      >
        <Zap className="h-3.5 w-3.5 text-warning" />
        <span className="max-sm:hidden">Quick Insert</span>
      </button>
    </Tooltip>
  );
}

const POPOVER_WIDTH = 376;
const POPOVER_EST_HEIGHT = 380;

export function ComposerQuickInsertPopover({
  editor,
  state,
  mailboxId,
  toRecipients,
  onAddRecipient,
  onClose,
  onQueryChange,
  triggerButtonRef,
  keyDownHandlerRef,
}: {
  editor: Editor | null;
  state: QuickInsertState;
  mailboxId: number;
  toRecipients: Address[];
  onAddRecipient?: (addr: Address) => void;
  onClose: (rememberDismissPos?: boolean) => void;
  onQueryChange: (q: string) => void;
  triggerButtonRef: RefObject<HTMLButtonElement | null>;
  keyDownHandlerRef: MutableRefObject<((e: KeyboardEvent) => boolean) | null>;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const [activeIndex, setActiveIndex] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Inline recipient prompt when selecting an E-Signature template with an empty `To:` field.
  const [pendingTemplate, setPendingTemplate] = useState<QuickInsertSignatureTemplate | null>(null);
  const [promptName, setPromptName] = useState('');
  const [promptEmail, setPromptEmail] = useState('');
  const [promptError, setPromptError] = useState('');
  const [promptBusy, setPromptBusy] = useState(false);

  const { data: catalog, isLoading } = useQuery({
    queryKey: ['composer', 'quick-insert', mailboxId],
    queryFn: () => get<ComposerQuickInsertCatalog>(`/composer/quick-insert?mailboxId=${mailboxId}`),
    enabled: state.open && mailboxId > 0,
    staleTime: 30_000,
  });

  const filtered = useMemo(() => filterQuickInsertCatalog(catalog, state.query), [catalog, state.query]);
  const flatItems = filtered.flat;

  // Reset active highlight & inline prompt when closed or query changes.
  useEffect(() => {
    setActiveIndex(0);
  }, [state.query, state.open, mailboxId]);

  useEffect(() => {
    if (!state.open) {
      setPendingTemplate(null);
      setPromptName('');
      setPromptEmail('');
      setPromptError('');
      setBusyKey(null);
      return;
    }
    if (state.mode === 'button') {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [state.open, state.mode]);

  // Keep active row scrolled into view during keyboard navigation.
  useEffect(() => {
    const active = flatItems[activeIndex];
    if (!active) return;
    itemRefs.current.get(active.key)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, flatItems]);

  // Close on click outside.
  useEffect(() => {
    if (!state.open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerButtonRef.current?.contains(target)) return;
      onClose(true);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [state.open, onClose, triggerButtonRef]);

  const insertHtmlIntoEditor = useCallback(
    (html: string) => {
      if (!editor || editor.isDestroyed) return;
      const chain = editor.chain().focus();
      if (state.mode === 'slash' && state.slashRange) {
        chain.deleteRange({ from: state.slashRange.from, to: state.slashRange.to });
      }
      chain.insertContent(html).run();
    },
    [editor, state.mode, state.slashRange],
  );

  const handleSelectBooking = useCallback(
    async (booking: QuickInsertBookingLink) => {
      insertHtmlIntoEditor(bookingLinkToInsertHtml(booking.title, booking.durationMinutes, booking.bookingUrl));
      onClose(false);

      const recipients = toRecipients
        .filter((r) => r.address?.trim())
        .map((r) => ({ email: r.address.trim(), name: r.name?.trim() || undefined }));

      try {
        await post<QuickInsertBookingLogResponse>('/composer/quick-insert/booking-link', {
          mailboxId,
          eventTypeId: booking.id,
          recipients,
        });
        qc.invalidateQueries({ queryKey: ['crm', 'contact'] }).catch(() => undefined);
        qc.invalidateQueries({ queryKey: ['activity'] }).catch(() => undefined);
      } catch {
        // Link is already inserted; don't block composing if logging fails transiently.
      }
      toast.info(`Inserted booking link: ${booking.title}`);
    },
    [insertHtmlIntoEditor, onClose, toRecipients, mailboxId, qc, toast],
  );

  const generateAndInsertSignature = useCallback(
    async (template: QuickInsertSignatureTemplate, signerEmail: string, signerName: string, addToComposer: boolean) => {
      const cleanEmail = signerEmail.trim();
      const cleanName = signerName.trim();
      const key = `sig:${template.id ?? template.starterKind ?? template.title}`;
      setBusyKey(key);
      setPromptBusy(true);
      setPromptError('');
      try {
        const res = await post<QuickInsertSignatureLinkResponse>('/composer/quick-insert/signature-link', {
          mailboxId,
          templateId: template.id,
          starterKind: template.starterKind,
          signerEmail: cleanEmail,
          signerName: cleanName || undefined,
        });
        insertHtmlIntoEditor(signatureLinkToInsertHtml(res.templateTitle, res.signingUrl));
        if (addToComposer && onAddRecipient) {
          onAddRecipient({ name: res.signerName || cleanName, address: res.signerEmail });
        }
        onClose(false);
        qc.invalidateQueries({ queryKey: ['crm', 'contact'] }).catch(() => undefined);
        qc.invalidateQueries({ queryKey: ['esign'] }).catch(() => undefined);
        qc.invalidateQueries({ queryKey: ['composer', 'quick-insert', mailboxId] }).catch(() => undefined);
        qc.invalidateQueries({ queryKey: ['activity'] }).catch(() => undefined);
        toast.info(`Inserted signing link for ${res.signerName}`);
      } catch (e) {
        const msg = errorText(e);
        if (pendingTemplate) setPromptError(msg);
        else toast.error(msg);
      } finally {
        setBusyKey(null);
        setPromptBusy(false);
      }
    },
    [mailboxId, insertHtmlIntoEditor, onAddRecipient, onClose, qc, toast, pendingTemplate],
  );

  const handleSelectSignature = useCallback(
    (template: QuickInsertSignatureTemplate) => {
      const primaryRecipient = toRecipients.find((r) => r.address && r.address.includes('@'));
      if (primaryRecipient) {
        void generateAndInsertSignature(template, primaryRecipient.address, primaryRecipient.name ?? '', false);
        return;
      }
      setPendingTemplate(template);
      setPromptName('');
      setPromptEmail('');
      setPromptError('');
    },
    [toRecipients, generateAndInsertSignature],
  );

  const handleSelectSnippet = useCallback(
    (snippet: QuickInsertKnowledgeSnippet) => {
      const html = snippetToInsertHtml(snippet.content);
      if (html) insertHtmlIntoEditor(html);
      onClose(false);
      toast.info(`Inserted snippet: ${snippet.title}`);
    },
    [insertHtmlIntoEditor, onClose, toast],
  );

  const handleSelectItem = useCallback(
    (entry: QuickInsertItem | undefined) => {
      if (!entry || busyKey) return;
      if (entry.kind === 'booking') void handleSelectBooking(entry.item);
      else if (entry.kind === 'signature') handleSelectSignature(entry.item);
      else handleSelectSnippet(entry.item);
    },
    [busyKey, handleSelectBooking, handleSelectSignature, handleSelectSnippet],
  );

  // Shared keyboard navigation handler for both TipTap (slash mode) and the search input (button mode).
  const handleNavKey = useCallback(
    (key: string): boolean => {
      if (!state.open) return false;
      if (key === 'Escape') {
        if (pendingTemplate) {
          setPendingTemplate(null);
          return true;
        }
        onClose(true);
        return true;
      }
      if (pendingTemplate) return false;
      if (!flatItems.length) return false;

      if (key === 'ArrowDown') {
        setActiveIndex((i) => (i + 1) % flatItems.length);
        return true;
      }
      if (key === 'ArrowUp') {
        setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
        return true;
      }
      if (key === 'Enter' || key === 'Tab') {
        handleSelectItem(flatItems[activeIndex] ?? flatItems[0]);
        return true;
      }
      return false;
    },
    [state.open, pendingTemplate, flatItems, activeIndex, onClose, handleSelectItem],
  );

  // Wire TipTap editorProps.handleKeyDown via ref when open in slash mode.
  useEffect(() => {
    if (!state.open || state.mode !== 'slash') {
      keyDownHandlerRef.current = null;
      return;
    }
    keyDownHandlerRef.current = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return false;
      const handled = handleNavKey(e.key);
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
      return handled;
    };
    return () => {
      keyDownHandlerRef.current = null;
    };
  }, [state.open, state.mode, handleNavKey, keyDownHandlerRef]);

  if (!state.open || !state.anchor || typeof document === 'undefined') return null;

  // Viewport-clamped positioning (prefers below caret/button, flips above if near bottom edge).
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(POPOVER_WIDTH, vw - 24);
  const left = Math.max(12, Math.min(state.anchor.left, vw - width - 12));
  const spaceBelow = vh - state.anchor.bottom - 12;
  const placeAbove = spaceBelow < POPOVER_EST_HEIGHT && state.anchor.top > spaceBelow;
  const maxHeight = Math.max(180, Math.min(POPOVER_EST_HEIGHT, (placeAbove ? state.anchor.top : spaceBelow) - 10));
  const style: React.CSSProperties = placeAbove
    ? { position: 'fixed', left, bottom: vh - state.anchor.top + 6, width, maxHeight }
    : { position: 'fixed', left, top: state.anchor.bottom + 6, width, maxHeight };

  const primaryTo = toRecipients.find((r) => r.address && r.address.includes('@'));
  let runningIdx = -1;

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (handleNavKey(e.key)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const submitPrompt = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingTemplate || promptBusy) return;
    const email = promptEmail.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setPromptError('Enter a valid recipient email address.');
      return;
    }
    void generateAndInsertSignature(pendingTemplate, email, promptName.trim(), true);
  };

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Quick Insert"
      style={style}
      className="z-[90] flex flex-col overflow-hidden rounded-xl border border-border-strong bg-surface text-fg shadow-pop animate-fade-in"
      onMouseDown={(e) => {
        // Keep focus inside TipTap when clicking items in slash mode (unless interacting with inputs).
        if (!(e.target instanceof HTMLInputElement)) {
          e.preventDefault();
        }
      }}
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Zap className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="truncate text-[12px] font-semibold">
            {pendingTemplate ? 'Prepare E-Signature Link' : 'Quick Insert'}
          </span>
          {state.mode === 'slash' && !pendingTemplate && (
            <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted">
              /{state.query}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label="Close Quick Insert"
          onClick={() => onClose(true)}
          className="grid h-6 w-6 place-items-center rounded-md text-faint hover:bg-surface-2 hover:text-fg"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Inline Recipient Prompt (when To: is empty and user selected an E-Signature Template) */}
      {pendingTemplate ? (
        <form onSubmit={submitPrompt} className="flex flex-col gap-2.5 p-3">
          <div className="flex items-start gap-2 rounded-lg border border-border bg-surface-2/60 p-2.5">
            <FileSignature className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" />
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-medium">{pendingTemplate.title}</div>
              <div className="text-[11px] text-muted">
                No recipient in <span className="font-mono">To:</span> yet. Enter the signer below to generate a personalized link and add them to <span className="font-mono">To:</span>.
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Recipient Name (optional)</label>
              <Input
                value={promptName}
                onChange={(e) => setPromptName(e.target.value)}
                placeholder="Jane Doe"
                className="h-8 text-[12.5px]"
                autoFocus
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Recipient Email *</label>
              <Input
                type="email"
                value={promptEmail}
                onChange={(e) => {
                  setPromptEmail(e.target.value);
                  if (promptError) setPromptError('');
                }}
                placeholder="jane@company.com"
                className="h-8 text-[12.5px]"
                required
              />
            </div>
          </div>

          {promptError && <div className="text-[11.5px] text-danger">{promptError}</div>}

          <div className="flex items-center justify-between pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setPendingTemplate(null)}
              disabled={promptBusy}
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={promptBusy}>
              {promptBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileSignature className="h-3.5 w-3.5" />}
              Generate &amp; Insert Link
            </Button>
          </div>
        </form>
      ) : (
        <>
          {/* Filter search input when opened via toolbar button */}
          {state.mode === 'button' && (
            <div className="shrink-0 border-b border-border px-2.5 py-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={state.query}
                  onChange={(e) => onQueryChange(e.target.value)}
                  onKeyDown={onSearchKeyDown}
                  placeholder="Filter booking links, templates, snippets…"
                  className="h-8 w-full rounded-lg border border-border bg-bg pr-2.5 pl-8 text-[12.5px] text-fg outline-none placeholder:text-faint focus:border-primary"
                />
              </div>
            </div>
          )}

          {/* Scrollable grouped list */}
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1.5">
            {isLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-muted">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading business items…
              </div>
            ) : !flatItems.length ? (
              <div className="px-3 py-6 text-center text-[12px] text-muted">
                {state.query
                  ? `No booking links, templates, or snippets matching "${state.query}".`
                  : 'No active booking links, templates, or snippets for this mailbox yet.'}
              </div>
            ) : (
              <div className="space-y-2">
                {/* Category 1: Booking Links */}
                {filtered.bookingLinks.length > 0 && (
                  <div>
                    <div className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-semibold tracking-wide text-faint uppercase">
                      <Calendar className="h-3 w-3 text-primary-text" />
                      <span>Booking Links</span>
                    </div>
                    <div className="space-y-0.5">
                      {filtered.bookingLinks.map((b) => {
                        runningIdx += 1;
                        const idx = runningIdx;
                        const key = `booking:${b.id}`;
                        const active = idx === activeIndex;
                        const displayUrl = b.bookingUrl.replace(/^https?:\/\//i, '');
                        return (
                          <button
                            key={key}
                            ref={(el) => {
                              if (el) itemRefs.current.set(key, el);
                              else itemRefs.current.delete(key);
                            }}
                            type="button"
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => void handleSelectBooking(b)}
                            className={cn(
                              'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                              active ? 'bg-surface-2 text-fg' : 'text-fg/90 hover:bg-surface-2/60',
                            )}
                          >
                            <Calendar className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[12.5px] font-medium">{b.title}</span>
                                <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[10px] font-medium text-muted">
                                  {b.durationMinutes} min
                                </span>
                              </div>
                              <div className="truncate font-mono text-[11px] text-faint">{displayUrl}</div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Category 2: E-Signature Templates */}
                {filtered.signatureTemplates.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between gap-1.5 px-2 py-1 text-[10.5px] font-semibold tracking-wide text-faint uppercase">
                      <span className="flex items-center gap-1.5">
                        <FileSignature className="h-3 w-3 text-success" />
                        <span>E-Signature Templates</span>
                      </span>
                      {primaryTo && (
                        <span className="max-w-[165px] truncate font-mono text-[10px] font-normal normal-case text-muted">
                          for {primaryTo.name || primaryTo.address}
                        </span>
                      )}
                    </div>
                    <div className="space-y-0.5">
                      {filtered.signatureTemplates.map((t) => {
                        runningIdx += 1;
                        const idx = runningIdx;
                        const key = `sig:${t.id ?? t.starterKind ?? t.title}`;
                        const active = idx === activeIndex;
                        const isBusy = busyKey === key;
                        return (
                          <button
                            key={key}
                            ref={(el) => {
                              if (el) itemRefs.current.set(key, el);
                              else itemRefs.current.delete(key);
                            }}
                            type="button"
                            disabled={Boolean(busyKey)}
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => handleSelectSignature(t)}
                            className={cn(
                              'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:opacity-60',
                              active ? 'bg-surface-2 text-fg' : 'text-fg/90 hover:bg-surface-2/60',
                            )}
                          >
                            {isBusy ? (
                              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-success" />
                            ) : (
                              <FileSignature className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[12.5px] font-medium">{t.title}</span>
                                {t.starterKind ? (
                                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary-text">
                                    <Sparkles className="h-2.5 w-2.5" /> Starter
                                  </span>
                                ) : (
                                  <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-muted">
                                    {t.fieldCount} field{t.fieldCount === 1 ? '' : 's'}
                                  </span>
                                )}
                              </div>
                              <div className="truncate text-[11px] text-muted">
                                {isBusy
                                  ? 'Generating personalized signing link…'
                                  : primaryTo
                                    ? `Generates /sign link for ${primaryTo.address}`
                                    : t.description || 'Click to enter signer & generate /sign link'}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Category 3: Knowledge Snippets */}
                {filtered.knowledgeSnippets.length > 0 && (
                  <div>
                    <div className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-semibold tracking-wide text-faint uppercase">
                      <BookOpen className="h-3 w-3 text-warning" />
                      <span>Knowledge Snippets</span>
                    </div>
                    <div className="space-y-0.5">
                      {filtered.knowledgeSnippets.map((s) => {
                        runningIdx += 1;
                        const idx = runningIdx;
                        const key = `kb:${s.id}`;
                        const active = idx === activeIndex;
                        return (
                          <button
                            key={key}
                            ref={(el) => {
                              if (el) itemRefs.current.set(key, el);
                              else itemRefs.current.delete(key);
                            }}
                            type="button"
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => handleSelectSnippet(s)}
                            className={cn(
                              'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                              active ? 'bg-surface-2 text-fg' : 'text-fg/90 hover:bg-surface-2/60',
                            )}
                          >
                            <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[12.5px] font-medium">{s.title}</span>
                                {s.keywords && (
                                  <span className="max-w-[120px] truncate rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-muted">
                                    {s.keywords}
                                  </span>
                                )}
                              </div>
                              <div className="line-clamp-2 text-[11px] text-muted">{s.content}</div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Footer keyboard hint */}
          <div className="flex shrink-0 items-center justify-between border-t border-border bg-surface-2/40 px-3 py-1.5 text-[10.5px] text-faint">
            <span className="flex items-center gap-2">
              <span>↑↓ Navigate</span>
              <span className="inline-flex items-center gap-0.5">
                <CornerDownLeft className="h-2.5 w-2.5" /> / Tab Insert
              </span>
              <span>Esc Close</span>
            </span>
            <span className="font-mono">Type /</span>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
