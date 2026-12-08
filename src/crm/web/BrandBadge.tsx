// Cross-Business Identity Badge pill & color presets.
// Renders a compact, color-coded business pill ([Acme Corp]) across Inbox, Composer, and Activity Center.
import { cn } from '../../web/lib/utils';

export const BRAND_COLOR_PRESETS = [
  { hex: '#3b82f6', name: 'Blue' },
  { hex: '#6366f1', name: 'Indigo' },
  { hex: '#8b5cf6', name: 'Violet' },
  { hex: '#ec4899', name: 'Pink' },
  { hex: '#ef4444', name: 'Red' },
  { hex: '#f59e0b', name: 'Amber' },
  { hex: '#10b981', name: 'Emerald' },
  { hex: '#14b8a6', name: 'Teal' },
] as const;

export function domainFromEmail(address: string | null | undefined): string {
  if (!address) return '';
  const at = address.lastIndexOf('@');
  return at >= 0 ? address.slice(at + 1).toLowerCase() : address;
}

export function resolveBrandIdentity(input: {
  brandLabel?: string | null;
  brandColor?: string | null;
  address?: string | null;
}): { label: string; color: string } {
  const label = input.brandLabel?.trim() || domainFromEmail(input.address) || 'Mailbox';
  const rawColor = input.brandColor?.trim() || '#3b82f6';
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#3b82f6';
  return { label, color };
}

export function BrandBadge({
  label,
  color,
  size = 'xs',
  className,
}: {
  label: string;
  color?: string | null;
  size?: 'xs' | 'sm';
  className?: string;
}) {
  const safeColor = color && /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#3b82f6';
  return (
    <span
      title={label}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full border font-medium leading-none max-w-[140px]',
        size === 'xs' ? 'h-[18px] px-1.5 text-[10.5px]' : 'h-[22px] px-2 text-[11.5px]',
        className,
      )}
      style={{
        backgroundColor: `${safeColor}1a`,
        borderColor: `${safeColor}4d`,
        color: safeColor,
      }}
    >
      <span
        className={cn('shrink-0 rounded-full', size === 'xs' ? 'h-1.5 w-1.5' : 'h-2 w-2')}
        style={{ backgroundColor: safeColor }}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}
