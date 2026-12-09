// Reusable "Move to Folder" dropdown menu for ThreadView and ThreadList bulk toolbars.
import { useMemo, useState } from 'react';
import { ChevronDown, Folder, FolderInput, FolderPlus, Inbox, Zap } from 'lucide-react';
import { errorText } from '../../web/lib/api';
import { cn } from '../../web/lib/utils';
import { Menu, MenuItem, MenuLabel, MenuSeparator, useToast } from '../../web/components/ui/overlay';
import { Tooltip } from '../../web/components/ui/tooltip';
import type { CustomFolder } from '../types';
import { FolderDialog } from './FolderDialog';
import { QuickSenderRuleDialog } from './QuickSenderRuleDialog';
import { useCustomFolders, useMoveToFolder } from './useFolders';

export function MoveToFolderMenu({
  threadIds,
  mailboxId,
  mailboxLabel,
  currentFolderId = null,
  inInbox = false,
  compact = false,
  senderEmail,
  onMoved,
  onQuickRuleCompleted,
}: {
  threadIds: number[];
  mailboxId: number | null;
  mailboxLabel?: string;
  currentFolderId?: string | null;
  inInbox?: boolean;
  compact?: boolean;
  senderEmail?: string | null;
  onMoved?: (folder: CustomFolder | null) => void;
  onQuickRuleCompleted?: () => void;
}) {
  const { data: allFolders = [] } = useCustomFolders();
  const move = useMoveToFolder();
  const toast = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [quickRuleOpen, setQuickRuleOpen] = useState(false);

  // Only show folders valid for the target thread(s): matching mailbox or global folders.
  const applicableFolders = useMemo(() => {
    if (mailboxId === null) {
      return allFolders.filter((f) => f.mailboxId === null);
    }
    const mbStr = String(mailboxId);
    return allFolders.filter((f) => f.mailboxId === null || f.mailboxId === mbStr);
  }, [allFolders, mailboxId]);

  const handleMove = async (target: CustomFolder | null) => {
    if (!threadIds.length) return;
    try {
      await move.mutateAsync({ threadIds, folderId: target?.id ?? null });
      toast.success(target ? `Moved to "${target.name}"` : 'Moved to Inbox');
      onMoved?.(target);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const singleThreadId = threadIds.length === 1 ? threadIds[0] : null;
  const cleanSender = senderEmail?.trim().toLowerCase() || null;

  return (
    <>
      <Menu
        align="start"
        className="w-[250px]"
        trigger={({ onClick, open }) => (
          <Tooltip content="Move to Folder">
            <button
              type="button"
              onClick={onClick}
              aria-label="Move to Folder"
              className={cn(
                'flex items-center gap-[3px] rounded-[7px] px-1.5 text-muted hover:text-fg',
                compact ? 'h-7 hover:bg-surface' : 'h-[30px] hover:bg-surface-2',
                open && (compact ? 'bg-surface text-fg shadow-card' : 'bg-surface-2 text-fg'),
              )}
            >
              <FolderInput className={compact ? 'h-[15px] w-[15px]' : 'h-4 w-4'} />
              <ChevronDown className="h-3 w-3 text-faint" />
            </button>
          </Tooltip>
        )}
      >
        <MenuLabel>Move to Folder</MenuLabel>
        {(!inInbox || currentFolderId !== null) && (
          <MenuItem icon={<Inbox />} onClick={() => void handleMove(null)}>
            Move to Inbox
          </MenuItem>
        )}
        {applicableFolders.length > 0 && (!inInbox || currentFolderId !== null) && <MenuSeparator />}
        {applicableFolders.length === 0 ? (
          <div className="px-2.5 py-2 text-xs text-faint">No custom folders yet.</div>
        ) : (
          applicableFolders.map((f) => (
            <MenuItem
              key={f.id}
              checked={currentFolderId === f.id}
              icon={<Folder className="h-3.5 w-3.5" style={{ color: f.color }} />}
              onClick={() => void handleMove(f)}
            >
              <span className="truncate">{f.name}</span>
            </MenuItem>
          ))
        )}
        <MenuSeparator />
        {singleThreadId && mailboxId !== null && cleanSender && (
          <MenuItem icon={<Zap className="text-primary-text" />} onClick={() => setQuickRuleOpen(true)}>
            <span className="truncate">Always move from {cleanSender}…</span>
          </MenuItem>
        )}
        <MenuItem icon={<FolderPlus />} onClick={() => setCreateOpen(true)}>
          New folder…
        </MenuItem>
      </Menu>

      <FolderDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        mailboxId={mailboxId}
        mailboxLabel={mailboxLabel}
        onCreated={(created) => {
          void handleMove(created);
        }}
      />

      {singleThreadId && mailboxId !== null && cleanSender && (
        <QuickSenderRuleDialog
          open={quickRuleOpen}
          onClose={() => setQuickRuleOpen(false)}
          threadId={singleThreadId}
          mailboxId={mailboxId}
          senderEmail={cleanSender}
          onCompleted={() => onQuickRuleCompleted?.()}
        />
      )}
    </>
  );
}
