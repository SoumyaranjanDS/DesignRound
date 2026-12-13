import {
  createVadEndpointing,
  encodePcm16ToWav,
  normalizeSpeechChunks,
  uint8ToBase64,
} from './vad.js';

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

/**
 * Manages microphone capture + Whisper audio transport:
 * - Acquires getUserMedia ONCE (in PreCallLobby) with echoCancellation, noiseSuppression,
 *   and autoGainControl enabled, and reuses that exact MediaStream across the entire call.
 * - Uses 16 kHz AudioWorklet PCM capture (with ScriptProcessor fallback) + adaptive VAD.
 * - Optional Push-to-Talk mode (disabled by default; hands-free VAD is the default).
 */
export function createVoiceController({
  socket,
  player,
  getClockNow = () => Date.now(),
  getLastDrawT = () => null,
  getMedia = (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  onBeforeSendAudio = () => {},
  onMicLevel = () => {},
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
  let silentGainNode = null;

  let active = false;
  let transmitEnabled = true;
  let pushToTalkMode = false;
  let pttHeld = false;
  let pttStartT = 0;
  let pttChunks = [];

  const vad = createVadEndpointing();

  function emitWavTurn({ wavBytes, startT, endT }) {
    socket?.emit('speech:status', { speaking: false });
    onBeforeSendAudio();
    onUserSpeechEnd();
    const audioBase64 = uint8ToBase64(wavBytes);
    const turnId = `${startT}-${endT}-${Math.random().toString(36).slice(2, 8)}`;
    socket?.emit('audio:turn', {
      turnId,
      audioBase64,
      mimeType: 'audio/wav',
      startT,
      endT,
      lastDrawT: getLastDrawT() ?? undefined,
    });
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
        emitWavTurn(evt);
      }
    }
  }

  function handleAudioFrame(pcm16, rms) {
    if (!active) return;
    onMicLevel(rms);

    if (!transmitEnabled) return;

    if (pushToTalkMode) {
      if (pttHeld) {
        pttChunks.push(pcm16);
      }
      return;
    }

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

  async function start() {
    // Reuse existing active stream & audio graph between PreCallLobby and Call/Whiteboard
    const liveTrack = stream?.getAudioTracks?.()?.[0];
    if (active && stream && liveTrack?.readyState === 'live') {
      if (audioCtx && audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      return true;
    }

    try {
      player?.unlock?.();
      if (!stream || !liveTrack || liveTrack.readyState !== 'live') {
        stream = await getMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      }

      if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!audioCtx) {
          audioCtx = new Ctx();
        }
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }

        if (!sourceNode) {
          sourceNode = audioCtx.createMediaStreamSource(stream);
        }
        if (!silentGainNode) {
          silentGainNode = audioCtx.createGain();
          silentGainNode.gain.value = 0;
          silentGainNode.connect(audioCtx.destination);
        }

        if (!workletNode && !fallbackNode) {
          if (audioCtx.audioWorklet) {
            try {
              await audioCtx.audioWorklet.addModule('/worklets/pcm-processor.js');
              workletNode = new AudioWorkletNode(audioCtx, 'pcm16-processor');
              workletNode.port.onmessage = (event) => {
                handleAudioFrame(event.data.pcm16, event.data.rms);
              };
              sourceNode.connect(workletNode);
              workletNode.connect(silentGainNode);
              active = true;
              return true;
            } catch {
              // Fall back to ScriptProcessorNode below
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
      }

      active = true;
      return true;
    } catch (err) {
      onError(err?.message || 'Microphone access denied or unavailable.');
      await stop();
      return false;
    }
  }

  function flushTurn() {
    if (!active || !transmitEnabled) return false;
    if (pushToTalkMode) {
      return stopPushToTalk();
    }
    const events = vad.forceFlush(getClockNow(), { bypassMinMs: true });
    if (events.length === 0) return false;
    dispatchVadEvents(events);
    return events.some((e) => e.type === 'speech_end');
  }

  function setTransmitEnabled(enabled) {
    const next = Boolean(enabled);
    if (next !== transmitEnabled) {
      transmitEnabled = next;
      vad.reset();
      pttHeld = false;
      pttChunks = [];
      if (!next) {
        onUserSpeechCancel();
      }
    }
  }

  function setPushToTalkMode(enabled) {
    pushToTalkMode = Boolean(enabled);
    vad.reset();
    pttHeld = false;
    pttChunks = [];
    onUserSpeechCancel();
  }

  function startPushToTalk() {
    if (!active || !transmitEnabled || !pushToTalkMode || pttHeld) return false;
    player?.stopImmediately?.();
    socket?.emit('barge_in', { t: getClockNow() });
    pttHeld = true;
    pttStartT = getClockNow();
    pttChunks = [];
    socket?.emit('speech:status', { speaking: true });
    onUserSpeechStart();
    return true;
  }

  function stopPushToTalk() {
    if (!pttHeld) return false;
    pttHeld = false;
    const chunks = pttChunks;
    pttChunks = [];
    const endT = getClockNow();
    if (chunks.length === 0 || endT - pttStartT < 120) {
      socket?.emit('speech:status', { speaking: false });
      onUserSpeechCancel();
      return false;
    }
    const wavBytes = encodePcm16ToWav(normalizeSpeechChunks(chunks), 16000);
    emitWavTurn({ wavBytes, startT: pttStartT, endT });
    return true;
  }

  async function stop() {
    active = false;
    pttHeld = false;
    pttChunks = [];
    vad.reset();
    onMicLevel(0);
    socket?.emit('speech:status', { speaking: false });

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

  return {
    start,
    stop,
    flushTurn,
    setTransmitEnabled,
    setPushToTalkMode,
    startPushToTalk,
    stopPushToTalk,
    setHeadsetMode: (enabled) => vad.setAllowVoiceBargeIn(enabled),
    isPushToTalkMode: () => pushToTalkMode,
    getStream: () => stream,
    isActive: () => active,
  };
}
