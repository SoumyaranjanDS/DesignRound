import { describe, expect, it, vi } from 'vitest';
import { createVoicePlayer } from '../src/voice/audioPlayer.js';

describe('audioPlayer caption-only fallback (no speechSynthesis)', () => {
  it('routes captions_only payloads to onCaptionFallback without touching speechSynthesis', () => {
    const onCaptionFallback = vi.fn();
    const player = createVoicePlayer({ onCaptionFallback });

    player.enqueue({
      fallback: 'captions_only',
      retryable: true,
      text: 'Walk me through your read path.',
      seq: 2,
    });

    expect(onCaptionFallback).toHaveBeenCalledTimes(1);
    expect(onCaptionFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        fallback: 'captions_only',
        text: 'Walk me through your read path.',
        seq: 2,
      })
    );
    expect(player.isPlaying()).toBe(false);
    player.destroy();
  });
});
