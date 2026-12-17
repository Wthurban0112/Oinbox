import { useId } from 'react';
import { brandMonogram, DEFAULT_BRAND_NAME, resolveBrandName } from '../lib/brand';

export function LogoMark({ size = 28, name }: { size?: number; name?: string }) {
  const gradientId = useId();
  const letter = brandMonogram(name);
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6366f1" />
          <stop offset="1" stopColor="#4338ca" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#${gradientId})`} />
      <rect x=".5" y=".5" width="63" height="63" rx="14.5" fill="none" stroke="#fff" strokeOpacity=".2" />
      <text
        x="32"
        y="34"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#fff"
        fontFamily="system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        fontSize="36"
        fontWeight="700"
      >
        {letter}
      </text>
    </svg>
  );
}

export function Logo({ name = DEFAULT_BRAND_NAME }: { name?: string }) {
  const label = resolveBrandName(name);
  return (
    <div className="flex items-center gap-2">
      <LogoMark name={label} />
      <span className="text-[15px] font-semibold tracking-tight text-fg">{label}</span>
    </div>
  );
}
