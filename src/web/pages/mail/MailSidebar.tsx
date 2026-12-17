import { useState, type ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router';
import { AlarmClock, Archive, CalendarClock, ChevronDown, FileText, Folder, Inbox, Layers, Mails, OctagonAlert, Plus, Send, Settings, SquarePen, Star, Trash2, UserCheck, UsersRound, X, Zap } from 'lucide-react';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { errorText } from '../../lib/api';
import { useSession } from '../../lib/session';
import { resolveBrandName } from '../../lib/brand';
import type { Mailbox } from '../../lib/types';
import { LogoMark } from '../../components/Logo';
import { Avatar } from '../../components/ui/misc';
import { ConfirmDialog, useToast } from '../../components/ui/overlay';
import { labelDot } from './labels';
import { resolveBrandIdentity } from '../../../crm/web/BrandBadge';
import type { CustomFolder } from '../../../folders/types';
import { FolderDialog } from '../../../folders/web/FolderDialog';
import { useCustomFolders, useDeleteFolder } from '../../../folders/web/useFolders';

const FOLDERS = [
  { view: 'inbox', label: 'Inbox', Icon: Inbox },
  { view: 'starred', label: 'Starred', Icon: Star },
  { view: 'snoozed', label: 'Snoozed', Icon: AlarmClock },
  { view: 'sent', label: 'Sent', Icon: Send },
  { view: 'drafts', label: 'Drafts', Icon: FileText },
  { view: 'scheduled', label: 'Scheduled', Icon: CalendarClock },
  { view: 'archive', label: 'Archive', Icon: Archive },
  { view: 'allmail', label: 'All mail', Icon: Mails },
  { view: 'spam', label: 'Spam', Icon: OctagonAlert },
  { view: 'trash', label: 'Trash', Icon: Trash2 },
];

// shrink-0: the nav scrolls, and flex items would otherwise squash to their text height.
const row = 'flex h-11 shrink-0 items-center gap-2.5 rounded-md px-2 text-[14.5px] transition-colors md:h-7 md:text-[13px]';

function Count({ n, strong, active }: { n?: number; strong?: boolean; active?: boolean }) {
  if (!n) return null;
  return <span className={cn('ml-auto text-xs tabular-nums', active ? 'font-semibold text-primary-text' : strong ? 'font-semibold text-fg' : 'text-faint')}>{n > 999 ? '999+' : n}</span>;
}

// A collapsible section: one per inbox, plus "All inboxes" when there are several.
function Group({
  title,
  icon,
  tone = 'neutral',
  open,
  onToggle,
  unread,
  badge,
  children,
}: {
  title: string;
  icon: ReactNode;
  tone?: 'primary' | 'neutral';
  open: boolean;
  onToggle: () => void;
  unread?: number;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex shrink-0 flex-col">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        title={title}
        className="group flex h-10 w-full shrink-0 items-center gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-surface-2 md:h-8"
      >
        <span className={cn('grid h-5 w-5 shrink-0 place-items-center rounded-[6px] [&>svg]:h-3 [&>svg]:w-3', tone === 'primary' ? 'bg-primary-soft text-primary-text' : 'bg-surface-3 text-muted')}>{icon}</span>
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-fg md:text-[12.5px]">{title}</span>
        {badge}
        {!open && !!unread && (
          <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-primary-soft px-[5px] text-[11px] font-semibold text-primary-text tabular-nums">{unread > 999 ? '999+' : unread}</span>
        )}
        <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-faint transition-transform group-hover:text-muted', !open && '-rotate-90')} />
      </button>
      {open && <div className="mt-px mb-1.5 ml-[15px] flex flex-col gap-px border-l border-border pl-1.5">{children}</div>}
    </div>
  );
}

export function MailSidebar({
  mailboxes,
  current,
  view,
  unreadOnly = false,
  onCompose,
  onNavigate,
  onClose,
}: {
  mailboxes: Mailbox[];
  current: string;
  view: string;
  unreadOnly?: boolean;
  onCompose: () => void;
  onNavigate?: () => void;
  onClose?: () => void;
}) {
  const { data: session } = useSession();
  const user = session?.user;
  const navigate = useNavigate();
  const toast = useToast();
  const { data: customFolders = [] } = useCustomFolders();
  const deleteFolder = useDeleteFolder();
  const [creatingFor, setCreatingFor] = useState<{ mailboxId: number | null; label?: string } | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<CustomFolder | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => storageGet('oi.sidebar', {}));
  const toggle = (k: string) => {
    const next = { ...collapsed, [k]: !collapsed[k] };
    setCollapsed(next);
    storageSet('oi.sidebar', next);
  };
  const totalUnread = mailboxes.reduce((n, m) => n + (m.unread.inbox ?? 0), 0);
  const totalDrafts = mailboxes.reduce((n, m) => n + (m.unread.drafts ?? 0), 0);
  const multi = mailboxes.length > 1;

  const item = (mailbox: string, v: string, label: string, Icon: typeof Inbox, opts: { count?: number; strong?: boolean } = {}) => {
    const active = current === mailbox && view === v && !unreadOnly;
    const strong = opts.strong && !!opts.count;
    return (
      <NavLink
        key={`${mailbox}-${v}`}
        to={`/mail/${mailbox}/${v}`}
        onClick={onNavigate}
        className={cn(row, active ? 'bg-primary-soft font-semibold text-primary-text' : strong ? 'font-semibold text-fg hover:bg-surface-2' : 'text-muted hover:bg-surface-2 hover:text-fg')}
      >
        <Icon className={cn('h-[18px] w-[18px] shrink-0 md:h-[15px] md:w-[15px]', active ? 'text-primary-text' : 'text-faint')} />
        <span className="truncate">{label}</span>
        <Count n={opts.count} strong={opts.strong} active={active} />
      </NavLink>
    );
  };

  // Custom Folders section placed above Labels, matching OpenInbox's sidebar typography and spacing.
  const customFoldersBlock = (base: string, mailboxId: number | null, mailboxLabel?: string) => {
    const scoped =
      mailboxId === null
        ? customFolders.filter((f) => f.mailboxId === null)
        : customFolders.filter((f) => f.mailboxId === String(mailboxId) || (!multi && f.mailboxId === null));
    return (
      <>
        <div className="mt-1.5 flex h-[26px] shrink-0 items-center justify-between px-2 text-[11.5px] font-medium text-faint">
          <span>Folders</span>
          <button
            type="button"
            onClick={() => setCreatingFor({ mailboxId, label: mailboxLabel })}
            aria-label="New folder"
            title="New folder"
            className="grid h-5 w-5 place-items-center rounded text-faint transition-colors hover:bg-surface-2 hover:text-fg"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        {scoped.map((f) => {
          const active = current === base && view === `folder-${f.id}`;
          return (
            <div key={f.id} className="group/folder relative flex items-center">
              <NavLink
                to={`/mail/${base}/folder-${f.id}`}
                onClick={onNavigate}
                className={cn(
                  row,
                  'min-w-0 flex-1 pr-12',
                  active
                    ? 'bg-primary-soft font-semibold text-primary-text'
                    : f.unreadCount > 0
                      ? 'font-semibold text-fg hover:bg-surface-2'
                      : 'text-muted hover:bg-surface-2 hover:text-fg',
                )}
              >
                <Folder className="h-[17px] w-[17px] shrink-0 md:h-[15px] md:w-[15px]" style={{ color: f.color }} />
                <span className="truncate">{f.name}</span>
                <Count n={f.unreadCount} strong={f.unreadCount > 0} active={active} />
              </NavLink>
              <div className="absolute right-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/folder:opacity-100 focus-within:opacity-100">
                <button
                  type="button"
                  aria-label={`Create rule for ${f.name}`}
                  title="Create auto-routing rule"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onNavigate?.();
                    const qs = new URLSearchParams({ folder: f.id });
                    if (f.mailboxId) qs.set('inbox', f.mailboxId);
                    else if (mailboxId !== null) qs.set('inbox', String(mailboxId));
                    navigate(`/settings/folder-rules?${qs.toString()}`);
                  }}
                  className="grid h-5 w-5 place-items-center rounded text-faint hover:bg-surface-3 hover:text-primary-text"
                >
                  <Zap className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  aria-label={`Delete folder ${f.name}`}
                  title="Delete folder"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setDeletingFolder(f);
                  }}
                  className="grid h-5 w-5 place-items-center rounded text-faint hover:bg-surface-3 hover:text-danger"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>
          );
        })}
      </>
    );
  };

  // One inbox's folders and labels; `base` is its id in the URL ("all" when it's the only one).
  const folders = (m: Mailbox, base: string) => {
    const brand = resolveBrandIdentity(m);
    return (
      <>
        {FOLDERS.map((f) =>
          item(base, f.view, f.label, f.Icon, {
            count: f.view === 'inbox' ? m.unread.inbox : f.view === 'spam' ? m.unread.spam : f.view === 'drafts' ? m.unread.drafts : undefined,
            strong: f.view === 'inbox',
          }),
        )}
        {m.kind === 'shared' && item(base, 'assigned', 'Assigned to me', UserCheck)}
        {customFoldersBlock(base, m.id, brand.label)}
        {m.labels.length > 0 && (
          <>
            <div className="mt-1.5 flex h-[26px] shrink-0 items-center px-2 text-[11.5px] font-medium text-faint">Labels</div>
            {m.labels.map((l) => (
              <NavLink
                key={l.id}
                to={`/mail/${base}/label-${l.id}`}
                onClick={onNavigate}
                className={cn(row, current === base && view === `label-${l.id}` ? 'bg-primary-soft font-semibold text-primary-text' : 'text-muted hover:bg-surface-2 hover:text-fg')}
              >
                <span className="grid w-[18px] shrink-0 place-items-center md:w-[15px]">
                  <span className="h-2 w-2 rounded-full" style={labelDot(l.color)} />
                </span>
                <span className="truncate">{l.name}</span>
              </NavLink>
            ))}
          </>
        )}
      </>
    );
  };

  return (
    <div className="flex h-full flex-col">
      {onClose && (
        <div className="flex items-center gap-2.5 px-4 pt-3 pb-2 md:hidden">
          <LogoMark size={24} name={resolveBrandName(session?.instanceName)} />
          <span className="flex-1 truncate text-[15px] font-semibold">{resolveBrandName(session?.instanceName)}</span>
          <button type="button" onClick={onClose} className="grid h-9 w-9 place-items-center rounded-lg text-muted hover:bg-surface-2" aria-label="Close menu">
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>
      )}
      <div className="px-3 pt-3 pb-1.5 max-md:pt-1.5">
        <button
          type="button"
          onClick={onCompose}
          className="flex h-11 w-full items-center gap-[9px] rounded-[10px] bg-primary pr-2.5 pl-3 text-[15px] font-medium text-primary-fg shadow-[var(--shadow),inset_0_1px_0_rgb(255_255_255/0.12)] transition-colors hover:bg-primary-hover md:h-[38px] md:rounded-[9px] md:text-sm"
        >
          <SquarePen className="h-4 w-4" />
          <span className="flex-1 text-left">Compose</span>
          <span className="hidden h-[18px] w-[18px] place-items-center rounded bg-white/15 font-mono text-[11px] leading-none font-medium md:grid">C</span>
        </button>
      </div>

      {/* Unified Master View: All Businesses & All Unread quick switcher */}
      {mailboxes.length > 0 && (
        <div className="px-2.5 pt-1 pb-1.5">
          <div className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-surface p-1">
            <NavLink
              to="/mail/all/inbox"
              onClick={onNavigate}
              className={cn(
                'flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors',
                current === 'all' && !unreadOnly
                  ? 'bg-primary-soft font-semibold text-primary-text'
                  : 'text-muted hover:bg-surface-2 hover:text-fg',
              )}
            >
              <Layers className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">All Businesses</span>
            </NavLink>
            <NavLink
              to="/mail/all/inbox?unread=1"
              onClick={onNavigate}
              className={cn(
                'flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors',
                current === 'all' && unreadOnly
                  ? 'bg-primary-soft font-semibold text-primary-text'
                  : 'text-muted hover:bg-surface-2 hover:text-fg',
              )}
            >
              <span className="truncate">All Unread</span>
              {totalUnread > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 py-px text-[10px] font-semibold text-primary-text tabular-nums">
                  {totalUnread > 99 ? '99+' : totalUnread}
                </span>
              )}
            </NavLink>
          </div>
        </div>
      )}

      <nav className="scroll-thin flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 pt-1 pb-2">
        {multi ? (
          <>
            <Group title="All Businesses" icon={<Layers />} tone="primary" open={!collapsed.all} onToggle={() => toggle('all')} unread={totalUnread}>
              {item('all', 'inbox', 'Unified inbox', Inbox, { count: totalUnread, strong: true })}
              {FOLDERS.slice(1).map((f) => item('all', f.view, f.label, f.Icon, { count: f.view === 'drafts' ? totalDrafts : undefined }))}
              {customFoldersBlock('all', null)}
            </Group>
            {mailboxes.map((m) => {
              const key = String(m.id);
              const brand = resolveBrandIdentity(m);
              return (
                <Group
                  key={m.id}
                  title={m.brandLabel?.trim() ? `${brand.label} · ${m.address}` : m.address}
                  icon={
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: brand.color }}
                    />
                  }
                  open={!collapsed[key]}
                  onToggle={() => toggle(key)}
                  unread={m.unread.inbox}
                  badge={m.kind === 'shared' ? <span className="shrink-0 rounded-[5px] bg-surface-2 px-1.5 py-px text-[10.5px] font-medium text-faint">Shared</span> : undefined}
                >
                  {folders(m, key)}
                </Group>
              );
            })}
          </>
        ) : (
          mailboxes.map((m) => {
            const brand = resolveBrandIdentity(m);
            return (
              <div key={m.id} className="flex shrink-0 flex-col gap-px">
                <div className="mt-1 flex h-7 shrink-0 items-center gap-1.5 truncate px-2 text-[11.5px] font-medium text-faint">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: brand.color }} />
                  <span className="truncate">{m.brandLabel?.trim() ? `${brand.label} · ${m.address}` : m.address}</span>
                  {m.kind === 'shared' && <UsersRound className="h-3 w-3 shrink-0" aria-label="Shared inbox" />}
                </div>
                {folders(m, 'all')}
              </div>
            );
          })
        )}
        {mailboxes.length === 0 && <div className="px-3 text-[13px] text-muted">You don't have access to any inbox yet. Ask an admin to add you to one.</div>}
      </nav>
      <div className="hidden border-t border-border p-2 md:block">
        <NavLink to="/settings" onClick={onNavigate} className="flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] text-muted hover:bg-surface-2 hover:text-fg">
          <Settings className="h-[15px] w-[15px] text-faint" /> Settings
        </NavLink>
      </div>
      <div className="flex items-center gap-2.5 border-t border-border px-3 pt-2.5 pb-[max(env(safe-area-inset-bottom),12px)] md:hidden">
        <Avatar name={user?.name ?? ''} address={user?.email ?? ''} size={32} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[13.5px] font-semibold">{user?.name}</div>
          <div className="truncate text-xs text-muted">{user?.email}</div>
        </div>
        <NavLink to="/settings" onClick={onNavigate} className="grid h-9 w-9 place-items-center rounded-lg text-muted hover:bg-surface-2" aria-label="Settings">
          <Settings className="h-[18px] w-[18px]" />
        </NavLink>
      </div>

      <FolderDialog
        open={!!creatingFor}
        onClose={() => setCreatingFor(null)}
        mailboxId={creatingFor?.mailboxId ?? null}
        mailboxLabel={creatingFor?.label}
      />

      <ConfirmDialog
        open={!!deletingFolder}
        onClose={() => setDeletingFolder(null)}
        icon={<Trash2 />}
        danger
        title={`Delete folder “${deletingFolder?.name ?? ''}”?`}
        confirmLabel="Delete folder"
        onConfirm={() => {
          if (!deletingFolder) return;
          const target = deletingFolder;
          setDeletingFolder(null);
          void deleteFolder
            .mutateAsync(target.id)
            .then((r) => {
              toast.success(
                r.movedBackToInbox > 0
                  ? `Deleted "${target.name}" · ${r.movedBackToInbox} conversation${r.movedBackToInbox === 1 ? '' : 's'} moved back to Inbox`
                  : `Deleted "${target.name}"`,
              );
              if (view === `folder-${target.id}`) {
                navigate(`/mail/${current}/inbox`);
              }
            })
            .catch((e) => toast.error(errorText(e)));
        }}
      >
        Emails inside this folder will be moved back to your main Inbox. No messages will be deleted.
      </ConfirmDialog>
    </div>
  );
}
