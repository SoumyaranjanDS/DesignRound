export function BrandMark({ className = 'h-9 w-9', cutout = 'var(--dr-cutout, #FBFBF9)' }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 100 100"
      className={className}
      role="img"
      aria-label="DesignRound mark"
    >
      <path d="M8 24 L24 8 H50 A42 42 0 0 1 50 92 H8 Z" fill="#FF5A1F" />
      <rect x="24" y="30" width="14" height="14" rx="3" fill={cutout} />
      <rect x="24" y="56" width="14" height="14" rx="3" fill={cutout} />
      <line x1="38" y1="37" x2="58" y2="47" stroke={cutout} strokeWidth="4" strokeLinecap="round" />
      <line x1="38" y1="63" x2="58" y2="53" stroke={cutout} strokeWidth="4" strokeLinecap="round" />
      <circle cx="68" cy="50" r="10" fill="#FFD23F" />
    </svg>
  );
}

export function BrandLogo({
  showTagline = false,
  size = 'md',
  cutout = 'var(--dr-cutout, #FBFBF9)',
}) {
  const sizes = {
    sm: { mark: 'h-8 w-8', title: 'text-lg', tagline: 'text-[9px]' },
    md: { mark: 'h-10 w-10', title: 'text-2xl', tagline: 'text-[10px]' },
    lg: { mark: 'h-12 w-12', title: 'text-3xl', tagline: 'text-[11px]' },
  };
  const s = sizes[size] || sizes.md;

  return (
    <div className="inline-flex items-center gap-3 select-none">
      <BrandMark className={`${s.mark} shrink-0`} cutout={cutout} />
      <div className="flex flex-col leading-none">
        <div className={`font-display tracking-tight ${s.title}`}>
          <span className="font-medium text-[var(--dr-ink)]">Design</span>
          <span className="font-extrabold text-[#FF5A1F]">Round</span>
        </div>
        {showTagline && (
          <span
            className={`mt-1 font-display font-medium uppercase tracking-[0.22em] text-[var(--dr-muted)] ${s.tagline}`}
          >
            AI SYSTEM DESIGN INTERVIEWS
          </span>
        )}
      </div>
    </div>
  );
}
