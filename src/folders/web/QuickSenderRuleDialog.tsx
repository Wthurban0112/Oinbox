// One-click "Always move emails from this sender..." modal inside an open email thread.
// Creates an active folder_routing_rules entry, optionally creates a new folder inline,
// immediately moves the current thread + matching unfiled Inbox threads, and returns to the list.
import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Folder, FolderPlus, Globe, Mail, Zap } from 'lucide-react';
import { errorText, post } from '../../web/lib/api';
import { cn } from '../../web/lib/utils';
import { Button } from '../../web/components/ui/button';
import { Checkbox, Field, Input, Select } from '../../web/components/ui/form';
import { Dialog, useToast } from '../../web/components/ui/overlay';
import type { QuickFolderRuleResult } from '../types';
import { FOLDER_COLOR_PRESETS } from './FolderDialog';
import { useCustomFolders } from './useFolders';

function domainOfEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at >= 0 ? email.slice(at + 1).toLowerCase() : '';
}

export function QuickSenderRuleDialog({
  open,
  onClose,
  threadId,
  mailboxId,
  senderEmail,
  onCompleted,
}: {
  open: boolean;
  onClose: () => void;
  threadId: number;
  mailboxId: number;
  senderEmail: string;
  onCompleted?: (result: QuickFolderRuleResult) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: allFolders = [] } = useCustomFolders();

  const compatibleFolders = useMemo(() => {
    const mbStr = String(mailboxId);
    return allFolders.filter((f) => f.mailboxId === null || f.mailboxId === mbStr);
  }, [allFolders, mailboxId]);

  const cleanEmail = senderEmail.trim().toLowerCase();
  const domain = domainOfEmail(cleanEmail);

  const [matchType, setMatchType] = useState<'exact_email' | 'entire_domain'>('exact_email');
  const [folderMode, setFolderMode] = useState<'existing' | 'new'>('existing');
  const [folderId, setFolderId] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderColor, setNewFolderColor] = useState('#3b82f6');
  const [moveExisting, setMoveExisting] = useState(true);
  const [markAsRead, setMarkAsRead] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMatchType('exact_email');
    setMoveExisting(true);
    setMarkAsRead(false);
    setNewFolderName('');
    setNewFolderColor('#3b82f6');
    if (compatibleFolders.length > 0) {
      setFolderMode('existing');
      setFolderId(compatibleFolders[0].id);
    } else {
      setFolderMode('new');
      setFolderId('');
    }
  }, [open, compatibleFolders]);

  const canSave =
    !!cleanEmail &&
    (folderMode === 'new' ? newFolderName.trim().length > 0 : folderId.length > 0);

  const handleSave = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    try {
      const res = await post<QuickFolderRuleResult>('/folders/rules/quick', {
        threadId,
        senderEmail: cleanEmail,
        matchType,
        folderId: folderMode === 'existing' ? folderId : null,
        newFolderName: folderMode === 'new' ? newFolderName.trim() : null,
        newFolderColor: folderMode === 'new' ? newFolderColor : null,
        markAsRead,
        moveExisting,
      });

      await Promise.all([
        qc.invalidateQueries({ queryKey: ['folders'] }),
        qc.invalidateQueries({ queryKey: ['folder-rules'] }),
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['mailboxes'] }),
        qc.invalidateQueries({ queryKey: ['thread', threadId] }),
      ]);

      const movedLabel =
        res.movedCount === 1
          ? `1 email moved to ${res.folder.name}`
          : `${res.movedCount} emails moved to ${res.folder.name}`;
      toast.success(`Rule created & ${movedLabel}`);
      onClose();
      onCompleted?.(res);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Always move emails from this sender"
      description="Create a zero-neuron auto-routing rule and file matching emails immediately."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            icon={<Zap className="h-3.5 w-3.5" />}
            loading={saving}
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            Save & Move
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        {/* Match Exact Email vs Entire Domain */}
        <Field label="Match condition">
          <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-surface-2/60 p-1">
            <button
              type="button"
              onClick={() => setMatchType('exact_email')}
              className={cn(
                'flex items-center justify-center gap-1.5 rounded-md px-2.5 py-2 text-xs font-medium transition-colors',
                matchType === 'exact_email'
                  ? 'bg-surface text-fg shadow-card'
                  : 'text-muted hover:text-fg',
              )}
            >
              <Mail className="h-3.5 w-3.5 shrink-0 text-primary-text" />
              <span className="truncate">Exact Email</span>
            </button>
            <button
              type="button"
              disabled={!domain}
              onClick={() => setMatchType('entire_domain')}
              className={cn(
                'flex items-center justify-center gap-1.5 rounded-md px-2.5 py-2 text-xs font-medium transition-colors disabled:opacity-40',
                matchType === 'entire_domain'
                  ? 'bg-surface text-fg shadow-card'
                  : 'text-muted hover:text-fg',
              )}
            >
              <Globe className="h-3.5 w-3.5 shrink-0 text-primary-text" />
              <span className="truncate">Entire Domain</span>
            </button>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted">
            <span>Matching:</span>
            <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11.5px] font-medium text-fg">
              {matchType === 'entire_domain' && domain ? `@${domain}` : cleanEmail}
            </span>
          </div>
        </Field>

        {/* Destination Custom Folder (Existing or Inline Create) */}
        <Field label="Move to folder">
          <div className="space-y-2.5">
            {compatibleFolders.length > 0 && (
              <div className="flex items-center gap-2">
                <Select
                  className="flex-1"
                  value={folderMode === 'new' ? '__new__' : folderId}
                  onChange={(e) => {
                    if (e.target.value === '__new__') {
                      setFolderMode('new');
                    } else {
                      setFolderMode('existing');
                      setFolderId(e.target.value);
                    }
                  }}
                >
                  {compatibleFolders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                      {f.mailboxId === null ? ' (Global)' : ''}
                    </option>
                  ))}
                  <option value="__new__">+ Create new folder…</option>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant={folderMode === 'new' ? 'primary' : undefined}
                  icon={<FolderPlus className="h-3.5 w-3.5" />}
                  onClick={() => setFolderMode((m) => (m === 'new' ? 'existing' : 'new'))}
                >
                  New
                </Button>
              </div>
            )}

            {folderMode === 'new' && (
              <div className="space-y-2.5 rounded-lg border border-border bg-surface-2/40 p-3">
                <Input
                  autoFocus
                  value={newFolderName}
                  maxLength={50}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="New folder name (e.g. Vendors, Receipts)…"
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  {FOLDER_COLOR_PRESETS.map((preset) => (
                    <button
                      key={preset.hex}
                      type="button"
                      onClick={() => setNewFolderColor(preset.hex)}
                      aria-label={`Color ${preset.name}`}
                      className={cn(
                        'h-5 w-5 rounded-full border-2 transition-transform hover:scale-110',
                        newFolderColor === preset.hex ? 'border-fg ring-2 ring-[var(--ring)]' : 'border-transparent',
                      )}
                      style={{ backgroundColor: preset.hex }}
                    />
                  ))}
                  <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted">
                    <Folder className="h-3.5 w-3.5" style={{ color: newFolderColor }} />
                    <span className="max-w-[120px] truncate text-fg">{newFolderName.trim() || 'Preview'}</span>
                  </span>
                </div>
              </div>
            )}
          </div>
        </Field>

        {/* Immediate Apply + Mark as Read Options */}
        <div className="space-y-2.5 pt-0.5">
          <Checkbox
            checked={moveExisting}
            onChange={setMoveExisting}
            label="Also move existing Inbox emails from this sender"
            hint={`Files this thread and any other unfiled Inbox emails matching ${matchType === 'entire_domain' && domain ? `@${domain}` : cleanEmail}.`}
          />
          <Checkbox
            checked={markAsRead}
            onChange={setMarkAsRead}
            label="Mark as read automatically"
            hint="Marks moved and future matching emails as read."
          />
        </div>
      </form>
    </Dialog>
  );
}
