// Unified In-App Activity Center:
//   - Top-bar Bell button with unread badge
//   - Slide-over Activity Center drawer with type filters, Mark all as read, manual Run Follow-Ups trigger,
//     and Browser Desktop Notifications toggle (native Notification API)
//   - Visibility-aware 20-second polling of /api/activity/unread + sleek bottom-right live pop-up banners
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  BellOff,
  BellRing,
  CalendarCheck,
  CalendarX,
  CheckCheck,
  Clock,
  ExternalLink,
  Eye,
  FileCheck2,
  Mail,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { del, errorText, get, post } from '../../web/lib/api';
import { timeAgo } from '../../web/lib/format';
import { cn } from '../../web/lib/utils';
import { Button } from '../../web/components/ui/button';
import { Badge, PageSpinner } from '../../web/components/ui/misc';
import { useToast } from '../../web/components/ui/overlay';
import { Tooltip } from '../../web/components/ui/tooltip';
import type {
  ActivityEventType,
  ActivityFeedResponse,
  ActivityFilter,
  ActivityLogItem,
  ActivityUnreadResponse,
  RunFollowupsResult,
} from '../types';
import { BrandBadge, resolveBrandIdentity } from '../../crm/web/BrandBadge';

const POLL_INTERVAL_MS = 20_000;
const POPUP_AUTO_DISMISS_MS = 8_500;
const DESKTOP_NOTIF_KEY = 'oi_desktop_notifications';

const FILTERS: Array<{ id: ActivityFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'ai', label: 'AI Drafts' },
  { id: 'bookings', label: 'Bookings' },
  { id: 'signatures', label: 'Signatures' },
  { id: 'followups', label: 'Follow-Ups' },
];

function eventVisual(type: ActivityEventType): { Icon: typeof Sparkles; bg: string } {
  switch (type) {
    case 'ai.draft_created':
      return { Icon: Sparkles, bg: 'bg-primary-soft text-primary-text' };
    case 'booking.created':
      return { Icon: CalendarCheck, bg: 'bg-success-soft text-success' };
    case 'booking.cancelled':
      return { Icon: CalendarX, bg: 'bg-danger-soft text-danger' };
    case 'document.viewed':
      return { Icon: Eye, bg: 'bg-surface-3 text-fg' };
    case 'document.signed':
      return { Icon: FileCheck2, bg: 'bg-success-soft text-success' };
    case 'followup.nudged':
      return { Icon: Clock, bg: 'bg-warning-soft text-warning' };
    case 'email.received':
    default:
      return { Icon: Mail, bg: 'bg-surface-3 text-muted' };
  }
}

function readDesktopNotifPref(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(DESKTOP_NOTIF_KEY) === '1';
  } catch {
    return false;
  }
}

export function ActivityCenter() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();

  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [unreadCount, setUnreadCount] = useState(0);
  const [popups, setPopups] = useState<ActivityLogItem[]>([]);
  const [runningFollowups, setRunningFollowups] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [desktopNotifs, setDesktopNotifs] = useState<boolean>(readDesktopNotifPref);

  const initializedRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const desktopNotifsRef = useRef(desktopNotifs);
  const dismissTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    desktopNotifsRef.current = desktopNotifs;
  }, [desktopNotifs]);

  const feedQ = useQuery({
    queryKey: ['activity', 'feed', filter],
    queryFn: () => get<ActivityFeedResponse>(`/activity?filter=${filter}&limit=50`),
    enabled: open,
  });

  useEffect(() => {
    if (feedQ.data) setUnreadCount(feedQ.data.unreadCount);
  }, [feedQ.data]);

  const dismissPopup = useCallback((id: string) => {
    const timer = dismissTimersRef.current.get(id);
    if (timer) {
      window.clearTimeout(timer);
      dismissTimersRef.current.delete(id);
    }
    setPopups((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const openActivityItem = useCallback(
    async (item: ActivityLogItem) => {
      dismissPopup(item.id);
      if (!item.isRead) {
        setUnreadCount((c) => Math.max(0, c - 1));
        void post(`/activity/${encodeURIComponent(item.id)}/read`).then(() => {
          void qc.invalidateQueries({ queryKey: ['activity'] });
        });
      }
      setOpen(false);
      if (item.actionUrl) navigate(item.actionUrl);
    },
    [dismissPopup, navigate, qc],
  );

  const fireDesktopNotification = useCallback(
    (item: ActivityLogItem) => {
      if (!desktopNotifsRef.current) return;
      if (typeof window === 'undefined' || !('Notification' in window)) return;
      if (Notification.permission !== 'granted') return;
      try {
        const n = new Notification(item.title, {
          body: item.description || undefined,
          tag: item.id,
        });
        n.onclick = () => {
          window.focus();
          void openActivityItem(item);
          n.close();
        };
      } catch {
        // Ignore restricted notification environments
      }
    },
    [openActivityItem],
  );

  // Light visibility-aware polling of /api/activity/unread every 20 seconds.
  const pollUnread = useCallback(async () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    try {
      const data = await get<ActivityUnreadResponse>('/activity/unread?limit=5');
      setUnreadCount(data.unreadCount);

      if (!initializedRef.current) {
        initializedRef.current = true;
        for (const item of data.latest) seenIdsRef.current.add(item.id);
        return;
      }

      const fresh = data.latest.filter((item) => !seenIdsRef.current.has(item.id));
      if (!fresh.length) return;

      for (const item of fresh) seenIdsRef.current.add(item.id);
      // Keep the drawer fresh if it's open
      void qc.invalidateQueries({ queryKey: ['activity', 'feed'] });

      // Show up to 3 stacked bottom-right live pop-ups
      setPopups((prev) => [...fresh, ...prev].slice(0, 3));
      for (const item of fresh) {
        fireDesktopNotification(item);
        const t = window.setTimeout(() => dismissPopup(item.id), POPUP_AUTO_DISMISS_MS);
        dismissTimersRef.current.set(item.id, t);
      }
    } catch {
      // Transient polling errors are ignored quietly
    }
  }, [dismissPopup, fireDesktopNotification, qc]);

  useEffect(() => {
    const timers = dismissTimersRef.current;
    void pollUnread();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void pollUnread();
    }, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void pollUnread();
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
    };
  }, [pollUnread]);

  // Close drawer on Escape
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const toggleDesktopNotifications = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      toast.info('Browser desktop notifications are not supported in this browser.');
      return;
    }
    if (desktopNotifs) {
      setDesktopNotifs(false);
      try {
        window.localStorage.setItem(DESKTOP_NOTIF_KEY, '0');
      } catch {
        // ignore
      }
      toast.info('Desktop notifications disabled');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm === 'granted') {
      setDesktopNotifs(true);
      try {
        window.localStorage.setItem(DESKTOP_NOTIF_KEY, '1');
      } catch {
        // ignore
      }
      toast.success('Desktop notifications enabled');
    } else {
      setDesktopNotifs(false);
      toast.error('Browser notifications are blocked in your browser site settings.');
    }
  };

  const handleMarkAllRead = async () => {
    setMarkingAll(true);
    try {
      await post('/activity/read-all');
      setUnreadCount(0);
      setPopups([]);
      void qc.invalidateQueries({ queryKey: ['activity'] });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setMarkingAll(false);
    }
  };

  const handleDismissItem = async (e: MouseEvent, item: ActivityLogItem) => {
    e.stopPropagation();
    dismissPopup(item.id);
    const prevSnapshots = qc.getQueriesData<ActivityFeedResponse>({ queryKey: ['activity', 'feed'] });
    const prevUnread = unreadCount;

    // Optimistic removal across all cached filter views
    qc.setQueriesData<ActivityFeedResponse>({ queryKey: ['activity', 'feed'] }, (old) => {
      if (!old) return old;
      const nextItems = old.items.filter((x) => x.id !== item.id);
      const nextUnread = item.isRead ? old.unreadCount : Math.max(0, old.unreadCount - 1);
      return { items: nextItems, unreadCount: nextUnread };
    });
    if (!item.isRead) setUnreadCount((c) => Math.max(0, c - 1));

    try {
      await del(`/activity/${encodeURIComponent(item.id)}`);
      void qc.invalidateQueries({ queryKey: ['activity'] });
    } catch (err) {
      // Roll back optimistic state on error
      for (const [key, data] of prevSnapshots) {
        qc.setQueryData(key, data);
      }
      setUnreadCount(prevUnread);
      toast.error(errorText(err));
    }
  };

  const handleClearAll = async () => {
    setClearingAll(true);
    const prevSnapshots = qc.getQueriesData<ActivityFeedResponse>({ queryKey: ['activity', 'feed'] });
    const prevUnread = unreadCount;

    qc.setQueriesData<ActivityFeedResponse>({ queryKey: ['activity', 'feed'] }, () => ({
      items: [],
      unreadCount: 0,
    }));
    setUnreadCount(0);
    setPopups([]);

    try {
      await del('/activity/clear');
      void qc.invalidateQueries({ queryKey: ['activity'] });
    } catch (err) {
      for (const [key, data] of prevSnapshots) {
        qc.setQueryData(key, data);
      }
      setUnreadCount(prevUnread);
      toast.error(errorText(err));
    } finally {
      setClearingAll(false);
    }
  };

  const handleRunFollowups = async () => {
    setRunningFollowups(true);
    try {
      const res = await post<RunFollowupsResult>('/activity/run-followups');
      await qc.invalidateQueries({ queryKey: ['activity'] });
      void pollUnread();
      const parts: string[] = [];
      if (res.unsignedDocumentsNudged > 0) {
        parts.push(`${res.unsignedDocumentsNudged} unsigned contract${res.unsignedDocumentsNudged === 1 ? '' : 's'} nudged`);
      }
      if (res.threadsDrafted > 0) {
        parts.push(`${res.threadsDrafted} follow-up draft${res.threadsDrafted === 1 ? '' : 's'} created`);
      }
      if (parts.length) {
        toast.success(`Follow-ups: ${parts.join(', ')}`);
      } else {
        toast.info('All caught up — no stalled contracts (>48h) or unanswered threads (>72h).');
      }
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setRunningFollowups(false);
    }
  };

  const items = feedQ.data?.items ?? [];

  return (
    <>
      {/* Top-Bar Activity Bell Button */}
      <Tooltip content={unreadCount > 0 ? `Activity Center (${unreadCount} unread)` : 'Activity Center'}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open Activity Center"
          className={cn(
            'relative grid h-[30px] w-[30px] place-items-center rounded-lg border border-border bg-surface text-muted transition-colors hover:border-border-strong hover:text-fg',
            open && 'border-primary text-fg',
          )}
        >
          <Bell className="h-4 w-4" />
          {unreadCount > 0 && (
            <span className="absolute -top-1 -right-1 flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none text-white shadow-sm">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>
      </Tooltip>

      {/* Slide-Over Activity Center Drawer */}
      {open && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div className="fixed inset-0 bg-[var(--scrim)] animate-fade-in" onClick={() => setOpen(false)} />
          <aside
            role="dialog"
            aria-label="Activity Center"
            className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-border bg-surface shadow-pop"
          >
            {/* Drawer Header */}
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-primary-text" />
                <h2 className="text-sm font-semibold text-fg">Activity Center</h2>
                {unreadCount > 0 && <Badge tone="primary">{unreadCount} unread</Badge>}
              </div>
              <div className="flex items-center gap-1">
                <Tooltip
                  content={
                    desktopNotifs
                      ? 'Browser Desktop Notifications: On (click to disable)'
                      : 'Enable Browser Desktop Notifications'
                  }
                >
                  <button
                    type="button"
                    onClick={() => void toggleDesktopNotifications()}
                    aria-label="Toggle Browser Desktop Notifications"
                    aria-pressed={desktopNotifs}
                    className={cn(
                      'grid h-7 w-7 place-items-center rounded-md transition-colors',
                      desktopNotifs
                        ? 'bg-primary-soft text-primary-text'
                        : 'text-muted hover:bg-surface-2 hover:text-fg',
                    )}
                  >
                    {desktopNotifs ? <BellRing className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
                  </button>
                </Tooltip>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="Close Activity Center"
                  className="grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Action Controls Row */}
            <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border bg-surface-2/40 px-4 py-2">
              <Button
                size="xs"
                icon={<RefreshCw className={cn('h-3.5 w-3.5', runningFollowups && 'animate-spin')} />}
                loading={runningFollowups}
                onClick={() => void handleRunFollowups()}
              >
                Check Follow-Ups
              </Button>
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<CheckCheck className="h-3.5 w-3.5" />}
                  disabled={unreadCount === 0 || markingAll || clearingAll}
                  loading={markingAll}
                  onClick={() => void handleMarkAllRead()}
                >
                  Mark all as read
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  disabled={(items.length === 0 && unreadCount === 0) || clearingAll}
                  loading={clearingAll}
                  onClick={() => void handleClearAll()}
                  className="hover:text-danger"
                >
                  Clear all
                </Button>
              </div>
            </div>

            {/* Filter Pills */}
            <div className="flex items-center gap-1 overflow-x-auto border-b border-border px-3 py-2">
              {FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilter(f.id)}
                  className={cn(
                    'shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    filter === f.id ? 'bg-surface-3 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg',
                  )}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {/* Chronological Activity Feed */}
            <div className="scroll-thin flex-1 overflow-y-auto">
              {feedQ.isLoading ? (
                <div className="flex h-48 items-center justify-center">
                  <PageSpinner />
                </div>
              ) : items.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
                  <div className="mb-3 grid h-10 w-10 place-items-center rounded-xl bg-surface-2 text-muted">
                    <Bell className="h-5 w-5" />
                  </div>
                  <div className="text-sm font-medium text-fg">No activity yet</div>
                  <p className="mt-1 text-xs text-muted">
                    AI auto-drafts, bookings, document views/signatures, and proactive follow-ups will appear here in real time.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {items.map((item) => {
                    const { Icon, bg } = eventVisual(item.eventType);
                    const createdMs = Date.parse(item.createdAt) || Date.now();
                    const brand = item.mailboxId
                      ? resolveBrandIdentity({
                          brandLabel: item.brandLabel,
                          brandColor: item.brandColor,
                          address: item.mailboxAddress,
                        })
                      : null;
                    return (
                      <div
                        key={item.id}
                        className={cn(
                          'group relative flex items-start transition-colors hover:bg-surface-2/70',
                          !item.isRead && 'bg-primary-soft/25',
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => void openActivityItem(item)}
                          className="flex min-w-0 flex-1 items-start gap-3 py-3 pr-9 pl-4 text-left"
                        >
                          <div className={cn('mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg', bg)}>
                            <Icon className="h-4 w-4" />
                          </div>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-start justify-between gap-2">
                              <span className={cn('text-[13px] leading-snug', item.isRead ? 'font-medium text-fg' : 'font-semibold text-fg')}>
                                {item.title}
                              </span>
                              {!item.isRead && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" />}
                            </div>
                            {item.description && <p className="line-clamp-2 text-xs text-muted">{item.description}</p>}
                            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-faint">
                              {brand && <BrandBadge label={brand.label} color={brand.color} size="xs" />}
                              <span>{timeAgo(createdMs)}</span>
                              {item.actionUrl && (
                                <span className="inline-flex items-center gap-0.5 text-primary-text">
                                  Open <ExternalLink className="h-2.5 w-2.5" />
                                </span>
                              )}
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => void handleDismissItem(e, item)}
                          aria-label={`Dismiss ${item.title}`}
                          title="Dismiss notification"
                          className="absolute top-2.5 right-2.5 grid h-6 w-6 place-items-center rounded-md text-faint opacity-100 transition-opacity hover:bg-surface-3 hover:text-fg focus-visible:opacity-100 md:opacity-0 md:group-hover:opacity-100"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Live Pop-Up Toast Banners (bottom-right) */}
      {popups.length > 0 && (
        <div
          aria-live="polite"
          className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-full max-w-sm flex-col gap-2.5"
        >
          {popups.map((item) => {
            const { Icon, bg } = eventVisual(item.eventType);
            const brand = item.mailboxId
              ? resolveBrandIdentity({
                  brandLabel: item.brandLabel,
                  brandColor: item.brandColor,
                  address: item.mailboxAddress,
                })
              : null;
            return (
              <div
                key={item.id}
                className="pointer-events-auto flex items-start gap-3 rounded-xl border border-border-strong bg-surface p-3.5 shadow-pop animate-slide-up"
              >
                <div className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-lg', bg)}>
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {brand && <BrandBadge label={brand.label} color={brand.color} size="xs" />}
                    <span className="text-[13px] font-semibold leading-snug text-fg">{item.title}</span>
                  </div>
                  {item.description && <p className="mt-0.5 line-clamp-2 text-xs text-muted">{item.description}</p>}
                  <div className="mt-2 flex items-center gap-2">
                    {item.actionUrl && (
                      <button
                        type="button"
                        onClick={() => void openActivityItem(item)}
                        className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90"
                      >
                        Open
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => dismissPopup(item.id)}
                      className="text-[11.5px] font-medium text-muted hover:text-fg"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Dismiss notification"
                  onClick={() => dismissPopup(item.id)}
                  className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-fg"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
