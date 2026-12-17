// Interactive sender email trigger & popover card for the Thread View message header.
// Supports smooth hover + click open, one-click Copy Email ("Copied ✓"), quick Add to Contacts
// (with optional inline Name/Company/Phone fields), and Edit Contact / Notes linking to CrmContactPanel.
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, CalendarPlus, Check, Copy, Pencil, Phone, UserCheck, UserPlus } from 'lucide-react';
import { errorText, get, put } from '../../web/lib/api';
import { cn, copyText } from '../../web/lib/utils';
import { Avatar, Badge } from '../../web/components/ui/misc';
import { Button } from '../../web/components/ui/button';
import { Input } from '../../web/components/ui/form';
import { useToast } from '../../web/components/ui/overlay';
import type { CrmContact, CrmContactProfile } from '../types';

export interface SenderEmailPopoverProps {
  name: string;
  email: string;
  logo?: string | null;
  /** Optional custom class for the inline trigger button (e.g., bold primary text when sender has no display name). */
  triggerClassName?: string;
  onEditContact?: (email: string, name?: string) => void;
  onSendInvite?: (target: { email: string; name: string; company?: string; fromCrm?: boolean }) => void;
}

const CARD_WIDTH = 304;
const HOVER_OPEN_DELAY_MS = 160;
const HOVER_CLOSE_DELAY_MS = 240;

export function SenderEmailPopover({
  name,
  email,
  logo,
  triggerClassName,
  onEditContact,
  onSendInvite,
}: SenderEmailPopoverProps) {
  const normalizedEmail = email.trim().toLowerCase();
  const displayName = name.trim();
  const qc = useQueryClient();
  const toast = useToast();

  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showInlineForm, setShowInlineForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fullNameDraft, setFullNameDraft] = useState(displayName);
  const [companyDraft, setCompanyDraft] = useState('');
  const [phoneDraft, setPhoneDraft] = useState('');
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeAll = useCallback(() => {
    clearTimers();
    setOpen(false);
    setPinned(false);
    setShowInlineForm(false);
  }, [clearTimers]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cardH = cardRef.current?.offsetHeight ?? (showInlineForm ? 320 : 236);
    const margin = 10;

    let left = rect.left;
    if (left + CARD_WIDTH > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - CARD_WIDTH - margin);
    }
    if (left < margin) left = margin;

    let top = rect.bottom + 6;
    if (top + cardH > window.innerHeight - margin && rect.top - cardH - 6 > margin) {
      top = rect.top - cardH - 6;
    }
    setPos({ top, left });
  }, [showInlineForm]);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    const onScrollOrResize = () => updatePosition();
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, showInlineForm, updatePosition]);

  // Close on outside click or Escape key without triggering parent message collapse/expand.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || cardRef.current?.contains(target)) return;
      closeAll();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeAll();
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, closeAll]);

  useEffect(() => {
    return () => {
      clearTimers();
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
    };
  }, [clearTimers]);

  // Query CRM contact status lazily once the popover opens (strictly scoped to authenticated user_id).
  const profileQ = useQuery({
    queryKey: ['crm', 'contact', normalizedEmail],
    queryFn: () => {
      const qs = new URLSearchParams({ email: normalizedEmail });
      if (displayName) qs.set('name', displayName);
      return get<CrmContactProfile>(`/crm/contact?${qs.toString()}`);
    },
    enabled: open && Boolean(normalizedEmail),
    staleTime: 30_000,
  });

  const contact = profileQ.data?.contact ?? null;
  const isSaved = Boolean(contact?.id);
  const resolvedDisplayName = (contact?.fullName || displayName || email).trim();

  const handleMouseEnterTrigger = () => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open) return;
    openTimerRef.current = window.setTimeout(() => {
      setOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseLeaveTrigger = () => {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (pinned || showInlineForm) return;
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleMouseEnterCard = () => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const handleMouseLeaveCard = () => {
    if (pinned || showInlineForm) return;
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleTriggerClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    clearTimers();
    if (open && pinned) {
      closeAll();
    } else {
      setOpen(true);
      setPinned(true);
    }
  };

  const handleCopyEmail = async (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    try {
      await copyText(email);
      setCopied(true);
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Unable to copy email to clipboard.');
    }
  };

  const persistContact = async (payload: { fullName: string; company?: string; phone?: string }) => {
    setSaving(true);
    try {
      const res = await put<{ contact: CrmContact }>('/crm/contact', {
        email: normalizedEmail,
        fullName: payload.fullName.trim() || null,
        company: payload.company?.trim() || null,
        phone: payload.phone?.trim() || null,
      });
      qc.setQueryData<CrmContactProfile>(['crm', 'contact', normalizedEmail], (prev) =>
        prev
          ? { ...prev, contact: res.contact }
          : {
              contact: res.contact,
              history: { threadCount: 0, threads: [], bookings: [], documents: [], sentInvites: [] },
            },
      );
      void qc.invalidateQueries({ queryKey: ['crm', 'contact', normalizedEmail] });
      const label = res.contact.fullName || displayName || email;
      toast.success(`Added ${label} to Contacts`);
      setShowInlineForm(false);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleQuickAdd = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    void persistContact({ fullName: displayName });
  };

  const handleInlineSubmit = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void persistContact({
      fullName: fullNameDraft,
      company: companyDraft,
      phone: phoneDraft,
    });
  };

  const handleEditContactClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const targetName = contact?.fullName || displayName || undefined;
    closeAll();
    onEditContact?.(normalizedEmail, targetName);
  };

  const handleSendInviteClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const targetName = (contact?.fullName || displayName || '').trim();
    const targetCompany = contact?.company?.trim() || undefined;
    const saved = isSaved;
    closeAll();
    onSendInvite?.({
      email: normalizedEmail,
      name: targetName,
      company: targetCompany,
      fromCrm: saved,
    });
  };

  if (!normalizedEmail) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleTriggerClick}
        onMouseEnter={handleMouseEnterTrigger}
        onMouseLeave={handleMouseLeaveTrigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cn(
          'max-w-full cursor-pointer truncate rounded-[5px] px-1 -mx-1 py-0.5 text-left transition-colors hover:bg-surface-2 hover:text-fg hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
          triggerClassName ?? 'text-[12.5px] text-faint',
          open && 'bg-surface-2 text-fg',
        )}
      >
        {email}
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={cardRef}
            role="dialog"
            aria-label={`Contact actions for ${email}`}
            style={{ top: pos.top, left: pos.left, width: CARD_WIDTH }}
            onMouseEnter={handleMouseEnterCard}
            onMouseLeave={handleMouseLeaveCard}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 rounded-xl border border-border bg-surface p-3.5 text-fg shadow-pop animate-fade-in"
          >
            {/* Header: Avatar initials + Display Name + full email */}
            <div className="flex items-start gap-2.5">
              <Avatar name={resolvedDisplayName} address={email} logo={logo} size={36} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13.5px] font-semibold leading-tight text-fg">
                    {resolvedDisplayName}
                  </span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11.5px] text-muted">{email}</div>
                {isSaved && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <Badge tone="success" pill>
                      <UserCheck className="h-3 w-3" />
                      Saved in Contacts ✓
                    </Badge>
                  </div>
                )}
              </div>
            </div>

            {isSaved && (contact?.company || contact?.phone) && (
              <div className="mt-2.5 space-y-1 rounded-lg border border-border/70 bg-surface-2/50 px-2.5 py-2 text-[11.5px] text-muted">
                {contact.company && (
                  <div className="flex items-center gap-1.5 truncate">
                    <Building2 className="h-3 w-3 shrink-0 text-faint" />
                    <span className="truncate">{contact.company}</span>
                  </div>
                )}
                {contact.phone && (
                  <div className="flex items-center gap-1.5 truncate">
                    <Phone className="h-3 w-3 shrink-0 text-faint" />
                    <span className="truncate">{contact.phone}</span>
                  </div>
                )}
              </div>
            )}

            {/* Primary Actions */}
            <div className="mt-3 flex flex-col gap-1.5 border-t border-border pt-3">
              <Button
                type="button"
                size="sm"
                onClick={(e) => void handleCopyEmail(e)}
                icon={copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
                className={cn(
                  'w-full justify-start',
                  copied && 'border-success/40 bg-success-soft text-success hover:border-success/40',
                )}
              >
                {copied ? 'Copied ✓' : 'Copy email'}
              </Button>

              {profileQ.isLoading ? (
                <div className="px-2 py-1.5 text-center text-[11.5px] text-faint">Checking contacts…</div>
              ) : isSaved ? (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={handleEditContactClick}
                  icon={<Pencil className="h-3.5 w-3.5" />}
                  className="w-full justify-start"
                >
                  Edit Contact / Notes
                </Button>
              ) : !showInlineForm ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={saving}
                    onClick={handleQuickAdd}
                    icon={<UserPlus className="h-3.5 w-3.5" />}
                    className="flex-1 justify-start"
                  >
                    Add to Contacts
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPinned(true);
                      setFullNameDraft(displayName);
                      setCompanyDraft('');
                      setPhoneDraft('');
                      setShowInlineForm(true);
                    }}
                    title="Add with company or phone details"
                  >
                    Details…
                  </Button>
                </div>
              ) : (
                <form onSubmit={handleInlineSubmit} className="mt-1 space-y-2 rounded-lg border border-border bg-surface-2/40 p-2.5">
                  <Input
                    value={fullNameDraft}
                    onChange={(e) => setFullNameDraft(e.target.value)}
                    placeholder="Full name"
                    maxLength={120}
                    className="h-8 text-xs"
                    autoFocus
                  />
                  <Input
                    value={companyDraft}
                    onChange={(e) => setCompanyDraft(e.target.value)}
                    placeholder="Company (optional)"
                    maxLength={120}
                    className="h-8 text-xs"
                  />
                  <Input
                    value={phoneDraft}
                    onChange={(e) => setPhoneDraft(e.target.value)}
                    placeholder="Phone (optional)"
                    maxLength={60}
                    className="h-8 text-xs"
                  />
                  <div className="flex items-center justify-end gap-1.5 pt-0.5">
                    <Button
                      type="button"
                      size="xs"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowInlineForm(false);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" size="xs" variant="primary" loading={saving}>
                      Save Contact
                    </Button>
                  </div>
                </form>
              )}

              {onSendInvite && !showInlineForm && (
                <Button
                  type="button"
                  size="sm"
                  onClick={handleSendInviteClick}
                  icon={<CalendarPlus className="h-3.5 w-3.5" />}
                  className="w-full justify-start"
                >
                  Send Invite
                </Button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
