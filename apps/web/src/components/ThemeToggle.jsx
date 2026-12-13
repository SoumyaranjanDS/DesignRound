import { useTheme } from '../util/themeContext.js';

export function ThemeToggle({ className = '' }) {
  const { isDark, toggleTheme } = useTheme();

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] font-mono transition cursor-pointer ${
        isDark
          ? 'bg-[#1A1F2B] border-[#2C3344] text-[#F3F4F6] hover:border-[#FF5A1F]/70'
          : 'bg-white border-[#E4E3DC] text-[#0F1115] hover:border-[#0F1115]/40'
      } ${className}`}
    >
      {isDark ? (
        <>
          <svg
            className="h-3.5 w-3.5 text-[#FFD23F]"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </svg>
          <span>Light</span>
        </>
      ) : (
        <>
          <svg
            className="h-3.5 w-3.5 text-[#5A606D]"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
          <span>Dark</span>
        </>
      )}
    </button>
  );
}
