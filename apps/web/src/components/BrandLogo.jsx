export function BrandLogo({ showTagline = true, size = 'md' }) {
  const sizes = {
    sm: { mark: 'h-8 w-8', title: 'text-xl', tagline: 'text-[9px]' },
    md: { mark: 'h-11 w-11', title: 'text-3xl', tagline: 'text-[11px]' },
    lg: { mark: 'h-14 w-14', title: 'text-4xl', tagline: 'text-xs' },
  };
  const s = sizes[size] || sizes.md;

  return (
    <div className="inline-flex items-center gap-3.5 select-none">
      <img
        src="/logos/designround-mark.svg"
        alt="DesignRound mark"
        className={`${s.mark} shrink-0`}
      />
      <div className="flex flex-col leading-none">
        <div className={`font-display tracking-tight ${s.title}`}>
          <span className="font-medium text-[#F6F1E7]">Design</span>
          <span className="font-extrabold text-[#FF6B2C]">Round</span>
        </div>
        {showTagline && (
          <span
            className={`mt-1.5 font-display font-medium uppercase tracking-[0.22em] text-[#8FB5B2] ${s.tagline}`}
          >
            AI SYSTEM DESIGN INTERVIEWS
          </span>
        )}
      </div>
    </div>
  );
}
