/**
 * Encodes an array of Int16Array mono 16kHz PCM chunks into a standard WAV Uint8Array.
 */
export function encodePcm16ToWav(chunks, sampleRate = 16000) {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  function writeStr(offset, str) {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataByteLength, true);

  const outInt16 = new Int16Array(buffer, 44);
  let offset = 0;
  for (const c of chunks) {
    outInt16.set(c, offset);
    offset += c.length;
  }

  return new Uint8Array(buffer);
}

/**
 * Gently normalizes quiet speech utterances (capped up to 6x) so soft laptop
 * microphones transcribe cleanly in Whisper without clipping loud audio.
 */
export function normalizeSpeechChunks(chunks, targetPeak = 12000, maxGain = 6) {
  let maxAbs = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      const a = Math.abs(chunk[i]);
      if (a > maxAbs) maxAbs = a;
    }
  }
  if (maxAbs === 0 || maxAbs >= targetPeak) return chunks;
  const gain = Math.min(maxGain, targetPeak / maxAbs);
  if (gain <= 1.1) return chunks;

  return chunks.map((chunk) => {
    const out = new Int16Array(chunk.length);
    for (let i = 0; i < chunk.length; i += 1) {
      const scaled = Math.round(chunk[i] * gain);
      out[i] = Math.max(-32768, Math.min(32767, scaled));
    }
    return out;
  });
}

export function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Adaptive VAD + smart endpointing detector:
 * - Adaptive noise floor calibrated for laptop microphones (`speechThreshold = 0.008`).
 * - Requires consecutive frames above threshold to start an utterance (no click triggers).
 * - Default silence endpointing: 1050 ms (+600 ms when drawing occurred in last 700 ms).
 * - Echo-safe mode (`allowVoiceBargeIn = false`) gates mic while AI speaks so speaker audio never loops back.
 */
export function createVadEndpointing({
  silenceMs = 1000,
  drawExtendMs = 600,
  drawWindowMs = 700,
  speechThreshold = 0.006,
  minSpeechMs = 150,
  bargeInConfirmMs = 180,
  speechConfirmFrames = 2,
  preRollFrames = 15,
  allowVoiceBargeIn = false,
} = {}) {
  const preRoll = [];
  let utteranceChunks = [];
  let speaking = false;
  let speechStartT = 0;
  let lastVoiceT = 0;
  let consecutiveSpeechFrames = 0;
  let bargeInStartT = null;
  let bargeInFiredForTurn = false;
  let noiseFloor = 0.0018;
  let voiceBargeInEnabled = allowVoiceBargeIn;

  function getThreshold() {
    return Math.max(speechThreshold, Math.min(0.04, noiseFloor * 2.4));
  }

  function setAllowVoiceBargeIn(enabled) {
    voiceBargeInEnabled = Boolean(enabled);
  }

  function processFrame({ pcm16, rms, t, isAiSpeaking = false, lastDrawT = null }) {
    const events = [];
    const threshold = getThreshold();
    const isSpeech = rms >= threshold;

    // In echo-safe speaker mode, ignore mic input while AI audio plays so speakers don't loop back
    if (isAiSpeaking && !voiceBargeInEnabled) {
      bargeInStartT = null;
      bargeInFiredForTurn = false;
      consecutiveSpeechFrames = 0;
      preRoll.length = 0;
      if (speaking) {
        speaking = false;
        utteranceChunks = [];
        events.push({ type: 'speech_cancelled', t });
      }
      return events;
    }

    if (isAiSpeaking && voiceBargeInEnabled) {
      const bargeThreshold = Math.max(threshold * 1.4, 0.035);
      if (rms >= bargeThreshold) {
        if (bargeInStartT === null) bargeInStartT = t;
        if (!bargeInFiredForTurn && t - bargeInStartT >= bargeInConfirmMs) {
          bargeInFiredForTurn = true;
          events.push({ type: 'barge_in', t });
        }
      } else {
        bargeInStartT = null;
      }
    } else {
      bargeInStartT = null;
      bargeInFiredForTurn = false;
    }

    if (!speaking) {
      preRoll.push(pcm16);
      if (preRoll.length > preRollFrames) preRoll.shift();

      if (isSpeech) {
        consecutiveSpeechFrames += 1;
        if (consecutiveSpeechFrames >= speechConfirmFrames) {
          speaking = true;
          speechStartT = t;
          lastVoiceT = t;
          utteranceChunks = [...preRoll];
          preRoll.length = 0;
          events.push({ type: 'speech_start', t });
        }
      } else {
        consecutiveSpeechFrames = 0;
        // Slowly adapt ambient noise floor during quiet periods
        noiseFloor = noiseFloor * 0.94 + rms * 0.06;
      }
      return events;
    }

    utteranceChunks.push(pcm16);
    if (isSpeech) {
      lastVoiceT = t;
      return events;
    }

    const drawingRecently = lastDrawT !== null && t - lastDrawT <= drawWindowMs;
    const effectiveSilenceMs = drawingRecently ? silenceMs + drawExtendMs : silenceMs;

    if (t - lastVoiceT >= effectiveSilenceMs) {
      const durationMs = lastVoiceT - speechStartT;
      const chunks = utteranceChunks;
      speaking = false;
      consecutiveSpeechFrames = 0;
      utteranceChunks = [];

      if (durationMs >= minSpeechMs) {
        const wavBytes = encodePcm16ToWav(normalizeSpeechChunks(chunks), 16000);
        events.push({
          type: 'speech_end',
          startT: speechStartT,
          endT: lastVoiceT,
          wavBytes,
        });
      } else {
        events.push({ type: 'speech_cancelled', t });
      }
    }

    return events;
  }

  function forceFlush(t = Date.now(), { bypassMinMs = false } = {}) {
    if (!speaking || utteranceChunks.length === 0) {
      reset();
      return [];
    }
    const chunks = utteranceChunks;
    const startT = speechStartT;
    const endT = Math.max(lastVoiceT, t);
    reset();
    if (!bypassMinMs && endT - startT < minSpeechMs) {
      return [{ type: 'speech_cancelled', t }];
    }
    const wavBytes = encodePcm16ToWav(normalizeSpeechChunks(chunks), 16000);
    return [{ type: 'speech_end', startT, endT, wavBytes }];
  }

  function reset() {
    preRoll.length = 0;
    utteranceChunks = [];
    speaking = false;
    consecutiveSpeechFrames = 0;
    bargeInStartT = null;
    bargeInFiredForTurn = false;
  }

  return {
    processFrame,
    forceFlush,
    reset,
    setAllowVoiceBargeIn,
    isSpeaking: () => speaking,
  };
}
