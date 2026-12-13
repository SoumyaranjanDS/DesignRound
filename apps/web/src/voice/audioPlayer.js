function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Plays streaming interviewer WAV chunks gaplessly through Web Audio API.
 * Never switches to window.speechSynthesis mid-session; if audio is unavailable,
 * surfaces caption-only fallback notifications so the UI shows text and retries the same voice.
 */
export function createVoicePlayer({
  onPlaybackChange = () => {},
  onCaptionFallback = () => {},
  onAudioStart = () => {},
} = {}) {
  let audioCtx = null;
  let playingCount = 0;
  let nextStartTime = 0;
  let queue = Promise.resolve();
  const activeSources = new Set();
  let stoppedToken = 0;

  function ensureContext() {
    if (!audioCtx && typeof window !== 'undefined') {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function notify(active) {
    onPlaybackChange(active);
  }

  function playWavBase64(audioBase64, meta = {}) {
    const myStopToken = stoppedToken;
    queue = queue
      .then(async () => {
        if (myStopToken !== stoppedToken) return;
        const ctx = ensureContext();
        if (!ctx) return;
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        if (myStopToken !== stoppedToken) return;

        const decoded = await ctx.decodeAudioData(base64ToArrayBuffer(audioBase64));
        if (myStopToken !== stoppedToken) return;

        const source = ctx.createBufferSource();
        source.buffer = decoded;
        source.connect(ctx.destination);
        activeSources.add(source);

        playingCount += 1;
        if (playingCount === 1) notify(true);

        const startAt = Math.max(ctx.currentTime + 0.015, nextStartTime);
        nextStartTime = startAt + decoded.duration;

        let settled = false;
        const finishSource = () => {
          if (settled) return;
          settled = true;
          clearTimeout(safetyTimer);
          activeSources.delete(source);
          if (myStopToken !== stoppedToken) return;
          playingCount = Math.max(0, playingCount - 1);
          if (playingCount === 0) {
            nextStartTime = 0;
            notify(false);
          }
        };

        const waitMs = Math.max(500, (nextStartTime - ctx.currentTime + 1.0) * 1000);
        const safetyTimer = setTimeout(finishSource, waitMs);
        source.onended = finishSource;

        source.start(startAt);
        onAudioStart({ ...meta, playedAt: Date.now() });
      })
      .catch(() => {
        playingCount = 0;
        nextStartTime = 0;
        notify(false);
        if (meta?.text) {
          onCaptionFallback({
            fallback: 'captions_only',
            retryable: true,
            reason: 'audio_decode_error',
            text: meta.text,
            seq: meta.seq,
          });
        }
      });
  }

  function enqueue(payload) {
    if (!payload) return;
    if (payload.audioBase64) {
      playWavBase64(payload.audioBase64, payload);
    } else if (payload.fallback === 'captions_only' && payload.text) {
      onCaptionFallback(payload);
    }
  }

  function stopImmediately() {
    stoppedToken += 1;
    nextStartTime = 0;
    for (const src of activeSources) {
      try {
        src.stop(0);
      } catch {
        // already ended
      }
    }
    activeSources.clear();
    playingCount = 0;
    notify(false);
  }

  function destroy() {
    stopImmediately();
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  }

  return {
    enqueue,
    stopImmediately,
    destroy,
    unlock: ensureContext,
    isPlaying: () => playingCount > 0,
  };
}
