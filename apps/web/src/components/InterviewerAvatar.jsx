import { BrandMark } from './BrandLogo.jsx';

/**
 * Animated DesignRound AI interviewer avatar used in both the Meet intro call
 * and the bottom-docked presence bar during whiteboard design.
 */
export function InterviewerAvatar({ status = 'listening', size = 'md', cutout = '#FFFFFF' }) {
  const isSpeaking = status === 'speaking';
  const isThinking = status === 'thinking';

  const dimensions = size === 'lg' ? 'h-28 w-28' : 'h-10 w-10';
  const markSize = size === 'lg' ? 'h-14 w-14' : 'h-5 w-5';

  return (
    <div className={`relative inline-flex items-center justify-center ${dimensions} shrink-0`}>
      {(isSpeaking || isThinking) && (
        <span
          className={`absolute inset-0 rounded-full animate-ping opacity-25 ${
            isSpeaking ? 'bg-[#FF5A1F]' : 'bg-[#F59E0B]'
          }`}
        />
      )}
      <span
        className={`relative flex items-center justify-center rounded-full border-2 bg-white ${dimensions} ${
          isSpeaking
            ? 'border-[#FF5A1F] shadow-lg shadow-[#FF5A1F]/20'
            : isThinking
              ? 'border-[#F59E0B] shadow-md shadow-[#F59E0B]/20'
              : 'border-[#E4E3DC]'
        }`}
      >
        <BrandMark className={markSize} cutout={cutout} />
      </span>
    </div>
  );
}
