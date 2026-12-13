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
 * Plays streaming interviewer WAV chunks gaplessly through Web Audio API,
 * falling back to window.speechSynthesis only if Groq Orpheus is unavailable.
 */
export function createVoicePlayer({ onPlaybackChange = () => {} } = {}) {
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

  function playWavBase64(audioBase64) {
    const myStopToken = stoppedToken;
    queue = queue
      .then(async () => {
        if (myStopToken !== stoppedToken) return;
        const ctx = ensureContext();
        if (!ctx) return;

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

        source.onended = () => {
          activeSources.delete(source);
          playingCount = Math.max(0, playingCount - 1);
          if (playingCount === 0) {
            nextStartTime = 0;
            notify(false);
          }
        };

        source.start(startAt);
      })
      .catch(() => {
        playingCount = 0;
        nextStartTime = 0;
        notify(false);
      });
  }

  function playBrowserTts(text) {
    if (typeof window === 'undefined' || !window.speechSynthesis || !text) return;
    const myStopToken = stoppedToken;
    queue = queue.then(
      () =>
        new Promise((resolve) => {
          if (myStopToken !== stoppedToken) {
            resolve();
            return;
          }
          const utter = new SpeechSynthesisUtterance(text);
          utter.rate = 1.0;
          playingCount += 1;
          if (playingCount === 1) notify(true);

          const done = () => {
            playingCount = Math.max(0, playingCount - 1);
            if (playingCount === 0) notify(false);
            resolve();
          };
          utter.onend = done;
          utter.onerror = done;
          window.speechSynthesis.speak(utter);
        })
    );
  }

  function enqueue(payload) {
    if (!payload) return;
    if (payload.audioBase64) {
      playWavBase64(payload.audioBase64);
    } else if (payload.fallback === 'browser_tts' && payload.text) {
      playBrowserTts(payload.text);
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
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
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
