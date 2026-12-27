import clsx from 'clsx';

/** A slice contour, an entry point outside it, and the straight path to the target. */
export function LogoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className={className}>
      <path d="M21.6 5.6A12.4 12.4 0 1 0 27.7 12" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M28.5 3.5 17.6 14.4" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="15.4" cy="16.6" r="3.1" fill="var(--accent)" />
    </svg>
  );
}

export function Logo({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <span className={clsx('inline-flex items-center gap-2 text-text', className)}>
      <LogoMark size={size} />
      <span className="font-semibold tracking-[-0.015em]" style={{ fontSize: size * 0.75 }}>NeurOptra</span>
    </span>
  );
}

/** Mandatory wherever anatomy or measurements are shown. */
export function ResearchNotice({ className }: { className?: string }) {
  return (
    <p className={clsx('text-[13px] text-dim', className)}>
      <span className="font-medium text-warn">Research and education only.</span> NeurOptra is not a medical device, has no regulatory clearance and is not clinically validated.
    </p>
  );
}
