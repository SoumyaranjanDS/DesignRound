import { createVadEndpointing, uint8ToBase64 } from './vad.js';

function createResampler(sourceRate, targetRate = 16000, frameSize = 512) {
  const ratio = sourceRate / targetRate;
  let buffer = [];
  let carry = 0;

  return function pushFloat32(input, onFrame) {
    let pos = carry;
    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[idx] || 0;
      const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
      const interp = s0 + (s1 - s0) * frac;
      const clamped = Number.isFinite(interp) ? Math.max(-1, Math.min(1, interp)) : 0;
      buffer.push(clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff));
      pos += ratio;
    }
    carry = pos - input.length;

    while (buffer.length >= frameSize) {
      const frame = new Int16Array(buffer.splice(0, frameSize));
      let sumSq = 0;
      for (let i = 0; i < frame.length; i += 1) {
        const n = frame[i] / 32768;
        sumSq += n * n;
      }
      onFrame(frame, Math.sqrt(sumSq / frame.length));
    }
  };
}

function getSpeechRecognitionCtor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

/**
 * Dual-engine browser voice controller:
 * 1) Primary (`live_speech`): Chrome/Edge SpeechRecognition (`continuous` + `interimResults`)
 *    for instant Google-Assistant-style live transcription on screen + echo-safe speaker guard.
 * 2) Fallback (`whisper_vad`): 16 kHz AudioWorklet + adaptive VAD + Groq Whisper `audio:turn`
 *    when Web Speech API is unavailable or blocked.
 */
export function createVoiceController({
  socket,
  player,
  getClockNow = () => Date.now(),
  getLastDrawT = () => null,
  onBeforeSendAudio = () => {},
  onMicLevel = () => {},
  onInterimTranscript = () => {},
  onSpeechCommit = () => {},
  onEngineModeChange = () => {},
  onUserSpeechStart = () => {},
  onUserSpeechEnd = () => {},
  onUserSpeechCancel = () => {},
  onBargeIn = () => {},
  onError = () => {},
} = {}) {
  let audioCtx = null;
  let stream = null;
  let sourceNode = null;
  let workletNode = null;
  let fallbackNode = null;
  let analyserNode = null;
  let meterRaf = 0;
  let silentGainNode = null;

  let recognition = null;
  let active = false;
  let transmitEnabled = true;
  let headsetMode = false;
  let engineMode = 'live_speech';

  let committedIndex = 0;
  let lastResultsLength = 0;
  let pendingLiveText = '';
  let commitTimer = null;
  let restartTimer = null;
  let speechActive = false;

  const vad = createVadEndpointing();

  function clearCommitTimer() {
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
  }

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function stopMeterLoop() {
    if (meterRaf) {
      cancelAnimationFrame(meterRaf);
      meterRaf = 0;
    }
  }

  async function releaseAudioCapture() {
    stopMeterLoop();
    if (workletNode) {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
      workletNode = null;
    }
    if (fallbackNode) {
      fallbackNode.onaudioprocess = null;
      fallbackNode.disconnect();
      fallbackNode = null;
    }
    if (analyserNode) {
      analyserNode.disconnect();
      analyserNode = null;
    }
    if (silentGainNode) {
      silentGainNode.disconnect();
      silentGainNode = null;
    }
    if (sourceNode) {
      sourceNode.disconnect();
      sourceNode = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    if (audioCtx) {
      await audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  }

  function stopSpeechRecognition() {
    clearCommitTimer();
    clearRestartTimer();
    pendingLiveText = '';
    committedIndex = 0;
    lastResultsLength = 0;
    onInterimTranscript('');
    if (speechActive) {
      speechActive = false;
      onUserSpeechCancel();
    }
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition.onsoundstart = null;
      recognition.onsoundend = null;
      try {
        recognition.abort();
      } catch {
        // already stopped
      }
      recognition = null;
    }
  }

  function commitLiveUtterance() {
    clearCommitTimer();
    const text = pendingLiveText.trim();
    committedIndex = lastResultsLength;
    pendingLiveText = '';
    onInterimTranscript('');

    if (speechActive) {
      speechActive = false;
      socket?.emit('speech:status', { speaking: false });
    }
    onMicLevel(0);

    if (!transmitEnabled || !text) {
      onUserSpeechCancel();
      return false;
    }

    onBeforeSendAudio();
    onUserSpeechEnd();
    onSpeechCommit(text);
    return true;
  }

  function dispatchVadEvents(vadEvents) {
    for (const evt of vadEvents) {
      if (evt.type === 'barge_in') {
        player?.stopImmediately();
        socket?.emit('barge_in', { t: evt.t });
        onBargeIn();
      } else if (evt.type === 'speech_start') {
        socket?.emit('speech:status', { speaking: true });
        onUserSpeechStart();
      } else if (evt.type === 'speech_cancelled') {
        socket?.emit('speech:status', { speaking: false });
        onUserSpeechCancel();
      } else if (evt.type === 'speech_end') {
        socket?.emit('speech:status', { speaking: false });
        onBeforeSendAudio();
        onUserSpeechEnd();
        const audioBase64 = uint8ToBase64(evt.wavBytes);
        socket?.emit('audio:turn', {
          audioBase64,
          mimeType: 'audio/wav',
          startT: evt.startT,
          endT: evt.endT,
          lastDrawT: getLastDrawT() ?? undefined,
        });
      }
    }
  }

  function handleAudioFrame(pcm16, rms) {
    if (!active) return;
    onMicLevel(rms);

    if (engineMode !== 'whisper_vad' || !transmitEnabled) return;

    const now = getClockNow();
    const vadEvents = vad.processFrame({
      pcm16,
      rms,
      t: now,
      isAiSpeaking: player?.isPlaying?.() ?? false,
      lastDrawT: getLastDrawT(),
    });
    dispatchVadEvents(vadEvents);
  }

  async function startWhisperCapture({ meterOnly = false } = {}) {
    await releaseAudioCapture();

    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    sourceNode = audioCtx.createMediaStreamSource(stream);

    if (meterOnly) {
      analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 256;
      sourceNode.connect(analyserNode);
      const data = new Float32Array(analyserNode.fftSize);
      const tick = () => {
        if (!active || !analyserNode) return;
        analyserNode.getFloatTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i += 1) {
          sumSq += data[i] * data[i];
        }
        onMicLevel(Math.sqrt(sumSq / data.length));
        meterRaf = requestAnimationFrame(tick);
      };
      meterRaf = requestAnimationFrame(tick);
      return;
    }

    silentGainNode = audioCtx.createGain();
    silentGainNode.gain.value = 0;
    silentGainNode.connect(audioCtx.destination);

    if (audioCtx.audioWorklet) {
      try {
        await audioCtx.audioWorklet.addModule('/worklets/pcm-processor.js');
        workletNode = new AudioWorkletNode(audioCtx, 'pcm16-processor');
        workletNode.port.onmessage = (event) => {
          handleAudioFrame(event.data.pcm16, event.data.rms);
        };
        sourceNode.connect(workletNode);
        workletNode.connect(silentGainNode);
        return;
      } catch {
        // Fall through to ScriptProcessorNode fallback
      }
    }

    const pushSamples = createResampler(audioCtx.sampleRate, 16000, 512);
    fallbackNode = audioCtx.createScriptProcessor(2048, 1, 1);
    fallbackNode.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      pushSamples(input, (frame, rms) => handleAudioFrame(frame, rms));
    };
    sourceNode.connect(fallbackNode);
    fallbackNode.connect(silentGainNode);
  }

  function startSpeechRecognitionLoop() {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return false;

    stopSpeechRecognition();
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    rec.maxAlternatives = 1;
    recognition = rec;

    rec.onsoundstart = () => {
      if (!active) return;
      onMicLevel(0.035);
    };

    rec.onsoundend = () => {
      if (!active) return;
      if (!pendingLiveText) onMicLevel(0);
    };

    rec.onresult = (event) => {
      if (!active || engineMode !== 'live_speech') return;
      lastResultsLength = event.results.length;

      const aiPlaying = player?.isPlaying?.() ?? false;
      if (aiPlaying && !headsetMode && transmitEnabled) {
        // Ignore laptop-speaker feedback while AI is speaking
        committedIndex = event.results.length;
        pendingLiveText = '';
        onInterimTranscript('');
        clearCommitTimer();
        return;
      }

      const pieces = [];
      for (let i = committedIndex; i < event.results.length; i += 1) {
        const t = event.results[i]?.[0]?.transcript || '';
        if (t) pieces.push(t);
      }

      const combined = pieces.join(' ').replace(/\s+/g, ' ').trim();
      if (!combined) return;

      if (aiPlaying && headsetMode && transmitEnabled && combined.length >= 2) {
        player?.stopImmediately();
        socket?.emit('barge_in', { t: getClockNow() });
        onBargeIn();
      }

      pendingLiveText = combined;
      onInterimTranscript(combined);
      onMicLevel(0.055);

      if (!transmitEnabled) return;

      if (!speechActive) {
        speechActive = true;
        socket?.emit('speech:status', { speaking: true });
        onUserSpeechStart();
      }

      const lastDrawT = getLastDrawT();
      const drawingRecently = lastDrawT !== null && getClockNow() - lastDrawT <= 700;
      const delayMs = drawingRecently ? 1750 : 1150;

      clearCommitTimer();
      commitTimer = setTimeout(() => {
        commitLiveUtterance();
      }, delayMs);
    };

    rec.onerror = async (event) => {
      const code = event?.error || '';
      if (code === 'no-speech' || code === 'aborted') return;

      if (
        code === 'not-allowed' ||
        code === 'service-not-allowed' ||
        code === 'network' ||
        code === 'language-not-supported'
      ) {
        stopSpeechRecognition();
        if (engineMode !== 'whisper_vad' && active) {
          engineMode = 'whisper_vad';
          onEngineModeChange('whisper_vad');
          try {
            await startWhisperCapture({ meterOnly: false });
          } catch (err) {
            onError(err?.message || 'Microphone access denied or unavailable.');
          }
        }
      }
    };

    rec.onend = () => {
      if (!active || engineMode !== 'live_speech') return;
      committedIndex = 0;
      lastResultsLength = 0;
      clearRestartTimer();
      restartTimer = setTimeout(() => {
        if (!active || engineMode !== 'live_speech') return;
        try {
          rec.start();
        } catch {
          // ignore if already running
        }
      }, 120);
    };

    try {
      rec.start();
      return true;
    } catch {
      return false;
    }
  }

  async function start() {
    if (active) {
      if (audioCtx && audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      if (engineMode === 'live_speech' && !recognition) {
        startSpeechRecognitionLoop();
      }
      return true;
    }

    try {
      player?.unlock?.();
      active = true;

      const hasWebSpeech = Boolean(getSpeechRecognitionCtor());
      if (hasWebSpeech) {
        engineMode = 'live_speech';
        onEngineModeChange('live_speech');
        if (!transmitEnabled) {
          // In PreCallLobby: run permission/level meter + live speech test preview
          await startWhisperCapture({ meterOnly: true });
        } else {
          // Release raw MediaStream in call so Chromium SpeechRecognition has exclusive driver access
          await releaseAudioCapture();
        }
        const ok = startSpeechRecognitionLoop();
        if (ok) return true;
      }

      // Fallback when SpeechRecognition is unavailable
      engineMode = 'whisper_vad';
      onEngineModeChange('whisper_vad');
      await startWhisperCapture({ meterOnly: false });
      return true;
    } catch (err) {
      onError(err?.message || 'Microphone access denied or unavailable.');
      await stop();
      return false;
    }
  }

  function flushTurn() {
    if (!active || !transmitEnabled) return false;
    if (engineMode === 'live_speech') {
      return commitLiveUtterance();
    }
    const events = vad.forceFlush(getClockNow());
    if (events.length === 0) return false;
    dispatchVadEvents(events);
    return events.some((e) => e.type === 'speech_end');
  }

  function setTransmitEnabled(enabled) {
    const next = Boolean(enabled);
    if (next !== transmitEnabled) {
      transmitEnabled = next;
      vad.reset();
      clearCommitTimer();
      pendingLiveText = '';
      committedIndex = lastResultsLength;
      onInterimTranscript('');
      if (speechActive) {
        speechActive = false;
        onUserSpeechCancel();
      }
      // Once call starts in live_speech mode, release the preview MediaStream meter
      // so Windows audio drivers never contend with SpeechRecognition
      if (next && active && engineMode === 'live_speech') {
        releaseAudioCapture().catch(() => {});
      }
    }
  }

  async function stop() {
    active = false;
    stopSpeechRecognition();
    vad.reset();
    await releaseAudioCapture();
    onMicLevel(0);
    socket?.emit('speech:status', { speaking: false });
  }

  return {
    start,
    stop,
    flushTurn,
    setTransmitEnabled,
    setHeadsetMode: (enabled) => {
      headsetMode = Boolean(enabled);
      vad.setAllowVoiceBargeIn(headsetMode);
    },
    getEngineMode: () => engineMode,
    isActive: () => active,
  };
}
