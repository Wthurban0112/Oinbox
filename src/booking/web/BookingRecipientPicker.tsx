// Modular recipient picker for the "Send Booking / Invite" modal.
// Supports:
//   - Typing/pasting brand-new emails (including "John Doe <john@example.com>")
//   - Real-time CRM contact autocomplete dropdown (name, email, company, tags)
//   - "Contacts" multi-pick popover with checkboxes + "Add Selected"
//   - Checked-by-default "Save new recipients to CRM Contacts" toggle for new addresses
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookUser, Building2, Check, Plus, Search, Sparkles, UserPlus, X } from 'lucide-react';
import { get } from '../../web/lib/api';
import { Button } from '../../web/components/ui/button';
import { Checkbox, Input, Tick } from '../../web/components/ui/form';
import { Avatar, Badge, Spinner } from '../../web/components/ui/misc';
import type { CrmContactSummary } from '../../crm/types';
import { parseNamedRecipientString } from '../shared/recipients';

export interface BookingRecipientItem {
  email: string;
  name: string;
  fromCrm?: boolean;
  company?: string;
}

const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function useDebouncedValue(value: string, delayMs = 180): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}

export function BookingRecipientPicker({
  recipients,
  onChange,
  nameDraft,
  onNameDraftChange,
  emailDraft,
  onEmailDraftChange,
  saveNewContacts,
  onSaveNewContactsChange,
  maxRecipients = 20,
}: {
  recipients: BookingRecipientItem[];
  onChange: (updater: BookingRecipientItem[] | ((prev: BookingRecipientItem[]) => BookingRecipientItem[])) => void;
  nameDraft: string;
  onNameDraftChange: (v: string) => void;
  emailDraft: string;
  onEmailDraftChange: (v: string) => void;
  saveNewContacts: boolean;
  onSaveNewContactsChange: (v: boolean) => void;
  maxRecipients?: number;
}) {
  const [nameDraftFromCrm, setNameDraftFromCrm] = useState(false);
  const [activeField, setActiveField] = useState<'none' | 'name' | 'email'>('none');
  const [highlightIdx, setHighlightIdx] = useState(0);

  // "Select from Contacts" multi-pick popover state
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerChecked, setPickerChecked] = useState<Set<string>>(new Set());

  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const crmCacheRef = useRef<Map<string, CrmContactSummary | null>>(new Map());

  const searchInputText = activeField === 'name' ? nameDraft.trim() : emailDraft.trim();
  const debouncedAutocomplete = useDebouncedValue(searchInputText, 160);
  const debouncedPickerSearch = useDebouncedValue(pickerSearch.trim(), 160);

  // Preload recent CRM contacts for instant zero-latency filtering & the Contacts popover.
  const baseContactsQuery = useQuery({
    queryKey: ['crm', 'contacts', 'base'],
    queryFn: () => get<{ contacts: CrmContactSummary[] }>('/crm/contacts?limit=50'),
    staleTime: 30_000,
  });

  // Server-side search when the user types in the autocomplete inputs.
  const autocompleteQuery = useQuery({
    queryKey: ['crm', 'contacts', 'autocomplete', debouncedAutocomplete],
    queryFn: () =>
      get<{ contacts: CrmContactSummary[] }>(
        `/crm/contacts?q=${encodeURIComponent(debouncedAutocomplete)}&limit=25`,
      ),
    enabled: activeField !== 'none' && debouncedAutocomplete.length > 0,
    staleTime: 15_000,
  });

  // Server-side search inside the "Select from Contacts" multi-pick popover.
  const pickerQuery = useQuery({
    queryKey: ['crm', 'contacts', 'picker', debouncedPickerSearch],
    queryFn: () =>
      get<{ contacts: CrmContactSummary[] }>(
        `/crm/contacts?q=${encodeURIComponent(debouncedPickerSearch)}&limit=50`,
      ),
    enabled: pickerOpen && debouncedPickerSearch.length > 0,
    staleTime: 15_000,
  });

  const baseContacts = useMemo(() => baseContactsQuery.data?.contacts ?? [], [baseContactsQuery.data]);
  const knownContactEmails = useMemo(() => {
    const map = new Map<string, CrmContactSummary>();
    for (const c of baseContacts) map.set(c.email.toLowerCase(), c);
    for (const c of autocompleteQuery.data?.contacts ?? []) map.set(c.email.toLowerCase(), c);
    for (const c of pickerQuery.data?.contacts ?? []) map.set(c.email.toLowerCase(), c);
    return map;
  }, [baseContacts, autocompleteQuery.data, pickerQuery.data]);

  const selectedEmailSet = useMemo(() => new Set(recipients.map((r) => r.email.toLowerCase())), [recipients]);

  // Combine instant local filtering + server results for smooth autocomplete.
  const autocompleteMatches = useMemo(() => {
    if (activeField === 'none') return [];
    const q = searchInputText.toLowerCase();
    if (!q) return [];
    const merged = new Map<string, CrmContactSummary>();
    for (const c of autocompleteQuery.data?.contacts ?? []) {
      merged.set(c.email.toLowerCase(), c);
    }
    for (const c of baseContacts) {
      const hay = `${c.fullName} ${c.email} ${c.company} ${c.tags.join(' ')}`.toLowerCase();
      if (hay.includes(q)) {
        merged.set(c.email.toLowerCase(), c);
      }
    }
    return [...merged.values()].slice(0, 8);
  }, [activeField, searchInputText, autocompleteQuery.data, baseContacts]);

  // Reset highlight index when matches change.
  useEffect(() => {
    setHighlightIdx(0);
  }, [autocompleteMatches.length, searchInputText]);

  // Contacts list inside the multi-pick popover.
  const pickerContacts = useMemo(() => {
    if (debouncedPickerSearch) {
      return pickerQuery.data?.contacts ?? [];
    }
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return baseContacts;
    return baseContacts.filter((c) =>
      `${c.fullName} ${c.email} ${c.company} ${c.tags.join(' ')}`.toLowerCase().includes(q),
    );
  }, [debouncedPickerSearch, pickerQuery.data, pickerSearch, baseContacts]);

  // Close autocomplete dropdown & multi-pick popover on outside click or Escape.
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current && !containerRef.current.contains(target)) {
        setActiveField('none');
      }
      if (pickerOpen && popoverRef.current && !popoverRef.current.contains(target)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && (pickerOpen || activeField !== 'none')) {
        e.stopPropagation();
        setActiveField('none');
        setPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pickerOpen, activeField]);

  const lookupCrmContact = async (email: string): Promise<CrmContactSummary | null> => {
    const clean = email.trim().toLowerCase();
    if (!SIMPLE_EMAIL_RE.test(clean)) return null;
    const fromKnown = knownContactEmails.get(clean);
    if (fromKnown) return fromKnown;
    if (crmCacheRef.current.has(clean)) return crmCacheRef.current.get(clean) ?? null;
    try {
      const res = await get<{ email: string; fullName: string | null }>(
        `/booking/contact-lookup?email=${encodeURIComponent(clean)}`,
      );
      if (res.fullName?.trim()) {
        const synthesized: CrmContactSummary = {
          id: clean,
          email: clean,
          fullName: res.fullName.trim(),
          full_name: res.fullName.trim(),
          company: '',
          phone: '',
          tags: [],
          updatedAt: '',
        };
        crmCacheRef.current.set(clean, synthesized);
        return synthesized;
      }
      crmCacheRef.current.set(clean, null);
      return null;
    } catch {
      return null;
    }
  };

  // Auto-fill nameDraft when a complete known email address is typed into emailDraft.
  useEffect(() => {
    const clean = emailDraft.trim().toLowerCase();
    if (!SIMPLE_EMAIL_RE.test(clean)) return;
    if (nameDraft.trim() && !nameDraftFromCrm) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void lookupCrmContact(clean).then((found) => {
        if (cancelled) return;
        if (found?.fullName) {
          onNameDraftChange(found.fullName);
          setNameDraftFromCrm(true);
        } else if (nameDraftFromCrm) {
          onNameDraftChange('');
          setNameDraftFromCrm(false);
        }
      });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emailDraft, nameDraft, nameDraftFromCrm]);

  const enrichRecipientsFromCrm = (emailsToCheck: string[]) => {
    for (const addr of emailsToCheck) {
      void lookupCrmContact(addr).then((found) => {
        if (!found) return;
        onChange((prev) =>
          prev.map((r) =>
            r.email === addr
              ? {
                  ...r,
                  name: r.name.trim() ? r.name : found.fullName,
                  fromCrm: true,
                  company: r.company || found.company || undefined,
                }
              : r,
          ),
        );
      });
    }
  };

  const addCrmContact = (contact: CrmContactSummary) => {
    const cleanEmail = contact.email.trim().toLowerCase();
    onChange((prev) => {
      const idx = prev.findIndex((r) => r.email === cleanEmail);
      if (idx >= 0) {
        const next = [...prev];
        if (!next[idx].name && contact.fullName) {
          next[idx] = {
            ...next[idx],
            name: contact.fullName,
            fromCrm: true,
            company: contact.company || next[idx].company,
          };
        }
        return next;
      }
      if (prev.length >= maxRecipients) return prev;
      return [
        ...prev,
        {
          email: cleanEmail,
          name: contact.fullName,
          fromCrm: true,
          company: contact.company || undefined,
        },
      ];
    });
    onEmailDraftChange('');
    onNameDraftChange('');
    setNameDraftFromCrm(false);
    setActiveField('none');
  };

  const commitDraftEntry = (rawEmail = emailDraft, rawName = nameDraft, fromCrm = nameDraftFromCrm) => {
    const trimmedEmail = rawEmail.trim();
    if (!trimmedEmail) return;
    const parsed = parseNamedRecipientString(trimmedEmail);
    if (!parsed.length) return;

    const cleanDraftName = rawName.trim();
    const toLookup: string[] = [];

    onChange((prev) => {
      const next = [...prev];
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        const known = knownContactEmails.get(item.email);
        const effectiveName = item.name || (parsed.length === 1 ? cleanDraftName : '') || known?.fullName || '';
        const idx = next.findIndex((r) => r.email === item.email);
        if (idx >= 0) {
          if (!next[idx].name && effectiveName) {
            next[idx] = {
              ...next[idx],
              name: effectiveName,
              fromCrm: Boolean(known) || (!item.name && fromCrm),
              company: known?.company || next[idx].company,
            };
          }
        } else if (next.length < maxRecipients) {
          next.push({
            email: item.email,
            name: effectiveName,
            fromCrm: Boolean(known) || (!item.name && Boolean(effectiveName) && fromCrm),
            company: known?.company || undefined,
          });
          if (!effectiveName && !known) toLookup.push(item.email);
        }
      }
      return next;
    });

    onEmailDraftChange('');
    onNameDraftChange('');
    setNameDraftFromCrm(false);
    setActiveField('none');
    if (toLookup.length) enrichRecipientsFromCrm(toLookup);
  };

  const handleAutocompleteKeyDown = (e: KeyboardEvent<HTMLInputElement>, field: 'name' | 'email') => {
    const showDropdown = activeField !== 'none' && autocompleteMatches.length > 0;
    if (showDropdown) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (i + 1) % autocompleteMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (i - 1 + autocompleteMatches.length) % autocompleteMatches.length);
        return;
      }
      if (e.key === 'Enter') {
        const picked = autocompleteMatches[highlightIdx];
        if (picked && !selectedEmailSet.has(picked.email.toLowerCase())) {
          e.preventDefault();
          addCrmContact(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setActiveField('none');
        return;
      }
    }

    if (field === 'email') {
      if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
        e.preventDefault();
        commitDraftEntry();
      } else if (e.key === 'Backspace' && !emailDraft && !nameDraft && recipients.length > 0) {
        onChange((prev) => prev.slice(0, -1));
      }
    } else if (field === 'name' && e.key === 'Enter' && emailDraft.trim()) {
      e.preventDefault();
      commitDraftEntry();
    }
  };

  const togglePickerContact = (email: string) => {
    const key = email.toLowerCase();
    if (selectedEmailSet.has(key)) return;
    setPickerChecked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const addSelectedFromPicker = () => {
    if (pickerChecked.size === 0) {
      setPickerOpen(false);
      return;
    }
    const toAdd: BookingRecipientItem[] = [];
    for (const email of pickerChecked) {
      if (selectedEmailSet.has(email)) continue;
      const c = knownContactEmails.get(email) ?? pickerContacts.find((x) => x.email.toLowerCase() === email);
      if (c) {
        toAdd.push({
          email: c.email.toLowerCase(),
          name: c.fullName,
          fromCrm: true,
          company: c.company || undefined,
        });
      }
    }
    if (toAdd.length > 0) {
      onChange((prev) => {
        const existing = new Set(prev.map((r) => r.email));
        const next = [...prev];
        for (const item of toAdd) {
          if (!existing.has(item.email) && next.length < maxRecipients) {
            next.push(item);
            existing.add(item.email);
          }
        }
        return next;
      });
    }
    setPickerChecked(new Set());
    setPickerSearch('');
    setPickerOpen(false);
  };

  // Detect whether any current or drafted recipient is brand-new (not yet in crm_contacts).
  const newRecipientCount = useMemo(() => {
    let count = 0;
    const seen = new Set<string>();
    for (const r of recipients) {
      const key = r.email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!r.fromCrm && !knownContactEmails.has(key)) count++;
    }
    if (emailDraft.trim()) {
      const parsed = parseNamedRecipientString(emailDraft.trim());
      for (const item of parsed) {
        if (seen.has(item.email)) continue;
        seen.add(item.email);
        if (!knownContactEmails.has(item.email)) count++;
      }
    }
    return count;
  }, [recipients, emailDraft, knownContactEmails]);

  const showAutocomplete = activeField !== 'none' && autocompleteMatches.length > 0;

  return (
    <div ref={containerRef} className="space-y-2.5">
      {/* Selected recipients list */}
      {recipients.length > 0 && (
        <div className="space-y-1.5 rounded-lg border border-border bg-surface-2/40 p-2">
          {recipients.map((r) => (
            <div
              key={r.email}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-surface px-2.5 py-1.5 text-xs"
            >
              <Avatar name={r.name || r.email} address={r.email} size={24} />
              <input
                type="text"
                value={r.name}
                onChange={(e) => {
                  const val = e.target.value;
                  onChange((prev) =>
                    prev.map((x) => (x.email === r.email ? { ...x, name: val } : x)),
                  );
                }}
                placeholder="Full Name (optional)"
                aria-label={`Full name for ${r.email}`}
                className="min-w-[120px] flex-1 bg-transparent text-[12.5px] font-medium text-fg outline-none placeholder:font-normal placeholder:text-faint"
              />
              {r.company && (
                <Badge tone="neutral">
                  <span className="inline-flex items-center gap-1">
                    <Building2 className="h-2.5 w-2.5" />
                    {r.company}
                  </span>
                </Badge>
              )}
              <span className="truncate font-mono text-[11.5px] text-muted">{r.email}</span>
              {r.fromCrm && (
                <Badge tone="primary">
                  <span className="inline-flex items-center gap-0.5">
                    <Sparkles className="h-2.5 w-2.5" />
                    CRM
                  </span>
                </Badge>
              )}
              <button
                type="button"
                aria-label={`Remove ${r.email}`}
                onClick={() => onChange((prev) => prev.filter((x) => x.email !== r.email))}
                className="rounded p-0.5 text-faint hover:bg-surface-2 hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          {recipients.length > 1 && (
            <div className="px-1 pt-0.5 text-[11px] text-muted">
              Each recipient receives their own individual <span className="font-mono text-fg">To:</span> email (no shared CC/BCC).
            </div>
          )}
        </div>
      )}

      {/* Recipient input bar with CRM autocomplete + "Contacts" multi-pick popover */}
      <div className="relative">
        <div className="grid gap-2 sm:grid-cols-[1fr_1.35fr_auto_auto]">
          <div className="relative">
            <Input
              value={nameDraft}
              onFocus={() => setActiveField('name')}
              onChange={(e) => {
                onNameDraftChange(e.target.value);
                setNameDraftFromCrm(false);
                setActiveField('name');
              }}
              onKeyDown={(e) => handleAutocompleteKeyDown(e, 'name')}
              placeholder="Name or search contacts..."
              maxLength={120}
              autoComplete="off"
            />
            {nameDraftFromCrm && nameDraft && (
              <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary-text">
                CRM
              </span>
            )}
          </div>

          <Input
            value={emailDraft}
            onFocus={() => setActiveField('email')}
            onChange={(e) => {
              onEmailDraftChange(e.target.value);
              setActiveField('email');
            }}
            onKeyDown={(e) => handleAutocompleteKeyDown(e, 'email')}
            placeholder='john@example.com or "John Doe <john@example.com>"'
            autoComplete="off"
          />

          <Button
            type="button"
            size="sm"
            icon={<Plus className="h-3.5 w-3.5" />}
            disabled={!emailDraft.trim() || recipients.length >= maxRecipients}
            onClick={() => commitDraftEntry()}
          >
            Add
          </Button>

          <div ref={popoverRef} className="relative">
            <Button
              type="button"
              size="sm"
              variant={pickerOpen ? 'primary' : undefined}
              icon={<BookUser className="h-3.5 w-3.5" />}
              onClick={() => {
                setPickerOpen((o) => !o);
                setActiveField('none');
              }}
              aria-expanded={pickerOpen}
              aria-haspopup="dialog"
            >
              Contacts
              {baseContacts.length > 0 && (
                <span className="ml-0.5 rounded-full bg-surface-3 px-1.5 py-0.2 text-[10px] font-semibold text-muted">
                  {baseContacts.length}
                </span>
              )}
            </Button>

            {/* Compact dark-mode "Select from Contacts" multi-pick popover */}
            {pickerOpen && (
              <div
                role="dialog"
                aria-label="Select from CRM Contacts"
                className="animate-fade-in absolute right-0 z-50 mt-1.5 w-[340px] max-w-[calc(100vw-3rem)] overflow-hidden rounded-xl border border-border bg-surface shadow-pop"
              >
                <div className="border-b border-border bg-surface-2/60 p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-semibold text-fg">Select from CRM Contacts</span>
                    <button
                      type="button"
                      onClick={() => setPickerOpen(false)}
                      className="rounded p-0.5 text-faint hover:bg-surface-2 hover:text-fg"
                      aria-label="Close contacts picker"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                    <input
                      type="text"
                      value={pickerSearch}
                      onChange={(e) => setPickerSearch(e.target.value)}
                      placeholder="Filter by name, email, or company..."
                      autoFocus
                      className="h-8 w-full rounded-lg border border-border bg-surface pr-2.5 pl-8 text-xs text-fg placeholder:text-faint focus:border-primary focus:outline-none"
                    />
                  </div>
                </div>

                <div className="max-h-60 overflow-y-auto p-1.5">
                  {baseContactsQuery.isLoading || (debouncedPickerSearch && pickerQuery.isFetching) ? (
                    <div className="flex items-center justify-center py-6">
                      <Spinner />
                    </div>
                  ) : pickerContacts.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-muted">
                      {pickerSearch.trim()
                        ? 'No matching contacts found.'
                        : 'No saved CRM contacts yet. New recipients can be saved automatically below.'}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {pickerContacts.map((c) => {
                        const key = c.email.toLowerCase();
                        const alreadyAdded = selectedEmailSet.has(key);
                        const checked = alreadyAdded || pickerChecked.has(key);
                        return (
                          <div
                            key={c.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => togglePickerContact(c.email)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                togglePickerContact(c.email);
                              }
                            }}
                            className={`flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                              alreadyAdded
                                ? 'cursor-default opacity-60'
                                : checked
                                  ? 'cursor-pointer bg-primary-soft/50'
                                  : 'cursor-pointer hover:bg-surface-2'
                            }`}
                          >
                            <Tick
                              checked={checked}
                              onChange={() => togglePickerContact(c.email)}
                              label={`Select ${c.fullName || c.email}`}
                            />
                            <Avatar name={c.fullName || c.email} address={c.email} size={26} />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium text-fg">
                                  {c.fullName || c.email.split('@')[0]}
                                </span>
                                {c.company && (
                                  <span className="truncate rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted">
                                    {c.company}
                                  </span>
                                )}
                              </div>
                              <div className="truncate font-mono text-[11px] text-muted">{c.email}</div>
                            </div>
                            {alreadyAdded && (
                              <span className="shrink-0 text-[10px] font-medium text-primary-text">Added</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-border bg-surface-2/40 px-2.5 py-2">
                  <span className="text-[11px] text-muted">
                    {pickerChecked.size > 0 ? `${pickerChecked.size} selected` : 'Pick one or more contacts'}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={pickerChecked.size === 0}
                    onClick={addSelectedFromPicker}
                  >
                    Add Selected{pickerChecked.size > 0 ? ` (${pickerChecked.size})` : ''}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Real-time CRM Autocomplete Dropdown */}
        {showAutocomplete && (
          <div
            role="listbox"
            aria-label="Matching CRM contacts"
            className="animate-fade-in absolute right-0 left-0 z-40 mt-1.5 max-h-60 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-pop"
          >
            <div className="flex items-center justify-between px-2.5 py-1 text-[10.5px] font-medium tracking-wide text-faint uppercase">
              <span>CRM Contacts</span>
              {autocompleteQuery.isFetching && <Spinner className="h-3 w-3" />}
            </div>
            {autocompleteMatches.map((c, idx) => {
              const alreadyAdded = selectedEmailSet.has(c.email.toLowerCase());
              const highlighted = idx === highlightIdx;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="option"
                  aria-selected={highlighted}
                  disabled={alreadyAdded}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    if (!alreadyAdded) addCrmContact(c);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                    alreadyAdded
                      ? 'cursor-default opacity-55'
                      : highlighted
                        ? 'bg-primary-soft/60 text-fg'
                        : 'hover:bg-surface-2'
                  }`}
                >
                  <Avatar name={c.fullName || c.email} address={c.email} size={28} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium text-fg">
                        {c.fullName || c.email.split('@')[0]}
                      </span>
                      {c.company && (
                        <Badge tone="neutral">
                          <span className="inline-flex items-center gap-1">
                            <Building2 className="h-2.5 w-2.5" />
                            {c.company}
                          </span>
                        </Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted">{c.email}</div>
                  </div>
                  {alreadyAdded ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary-text">
                      <Check className="h-3 w-3" />
                      Added
                    </span>
                  ) : (
                    <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[10.5px] font-medium text-muted">
                      Select
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Checked-by-default auto-save option when brand-new recipients are entered */}
      {newRecipientCount > 0 && (
        <div className="rounded-lg border border-border/70 bg-surface-2/35 px-3 py-2">
          <Checkbox
            checked={saveNewContacts}
            onChange={onSaveNewContactsChange}
            label={
              <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                <UserPlus className="h-3.5 w-3.5 text-primary-text" />
                Save new recipient{newRecipientCount === 1 ? '' : 's'} to CRM Contacts
              </span>
            }
            hint="Automatically saves brand-new email addresses & names so future invites remember them."
          />
        </div>
      )}
    </div>
  );
}
