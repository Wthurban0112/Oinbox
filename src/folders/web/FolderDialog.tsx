// Modal dialog for creating a new Custom Email Folder (Name + optional Color).
import { useEffect, useState } from 'react';
import { Folder } from 'lucide-react';
import { errorText } from '../../web/lib/api';
import { cn } from '../../web/lib/utils';
import { Button } from '../../web/components/ui/button';
import { Field, Input } from '../../web/components/ui/form';
import { Dialog, useToast } from '../../web/components/ui/overlay';
import type { CustomFolder } from '../types';
import { useCreateFolder } from './useFolders';

export const FOLDER_COLOR_PRESETS = [
  { hex: '#64748b', name: 'Slate' },
  { hex: '#3b82f6', name: 'Blue' },
  { hex: '#6366f1', name: 'Indigo' },
  { hex: '#8b5cf6', name: 'Violet' },
  { hex: '#10b981', name: 'Emerald' },
  { hex: '#f59e0b', name: 'Amber' },
  { hex: '#ef4444', name: 'Red' },
  { hex: '#ec4899', name: 'Pink' },
] as const;

export function FolderDialog({
  open,
  onClose,
  mailboxId,
  mailboxLabel,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  mailboxId: number | null;
  mailboxLabel?: string;
  onCreated?: (folder: CustomFolder) => void;
}) {
  const [name, setName] = useState('');
  const [color, setColor] = useState('#64748b');
  const create = useCreateFolder();
  const toast = useToast();

  useEffect(() => {
    if (open) {
      setName('');
      setColor('#64748b');
    }
  }, [open]);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const folder = await create.mutateAsync({ name: trimmed, color, mailboxId });
      toast.success(`Folder "${folder.name}" created`);
      onCreated?.(folder);
      onClose();
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New folder"
      description={
        mailboxLabel
          ? `Organize conversations in ${mailboxLabel} separately from Labels.`
          : 'Create a folder available across all of your business mailboxes.'
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!name.trim()} onClick={() => void submit()}>
            Create folder
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Folder name" hint="e.g. Clients, Invoices, Vendors, Legal">
          <Input
            autoFocus
            value={name}
            maxLength={50}
            onChange={(e) => setName(e.target.value)}
            placeholder="Clients"
          />
        </Field>
        <Field label="Color (optional)">
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {FOLDER_COLOR_PRESETS.map((preset) => {
              const selected = color.toLowerCase() === preset.hex;
              return (
                <button
                  key={preset.hex}
                  type="button"
                  onClick={() => setColor(preset.hex)}
                  aria-label={`Set folder color to ${preset.name}`}
                  title={preset.name}
                  className={cn(
                    'h-6 w-6 rounded-full border-2 transition-transform hover:scale-110',
                    selected ? 'border-fg ring-2 ring-[var(--ring)]' : 'border-transparent',
                  )}
                  style={{ backgroundColor: preset.hex }}
                />
              );
            })}
            <label className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-muted">
              <input
                type="color"
                value={color}
                onChange={(e) => setColor(e.target.value)}
                aria-label="Custom folder color"
                className="h-4 w-4 cursor-pointer border-0 bg-transparent p-0"
              />
              <span className="font-mono text-[11px]">{color}</span>
            </label>
          </div>
        </Field>
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2/50 px-3 py-2 text-xs text-muted">
          <Folder className="h-4 w-4 shrink-0" style={{ color }} />
          <span className="font-medium text-fg">{name.trim() || 'Folder preview'}</span>
        </div>
      </form>
    </Dialog>
  );
}
