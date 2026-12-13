import { describe, expect, it } from 'vitest';
import { createVadEndpointing, encodePcm16ToWav, normalizeSpeechChunks } from '../src/voice/vad.js';

describe('browser VAD & smart endpointing', () => {
  const quiet = new Int16Array(512);
  const loud = new Int16Array(512).fill(5000);

  it('encodes valid RIFF WAV headers', () => {
    const wav = encodePcm16ToWav([loud], 16000);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE');
    expect(wav.length).toBe(44 + 512 * 2);
  });

  it('requires 3 consecutive frames to start speech, waits 1350ms silence, and extends +600ms after drawing', () => {
    const vad = createVadEndpointing({
      silenceMs: 1350,
      drawExtendMs: 600,
      drawWindowMs: 700,
      minSpeechMs: 400,
      speechConfirmFrames: 3,
    });

    // Single loud click frame does NOT start speech
    expect(vad.processFrame({ pcm16: loud, rms: 0.1, t: 900 })).toEqual([]);
    expect(vad.processFrame({ pcm16: quiet, rms: 0.001, t: 932 })).toEqual([]);

    // 3 consecutive loud frames start speech
    expect(vad.processFrame({ pcm16: loud, rms: 0.1, t: 960 })).toEqual([]);
    expect(vad.processFrame({ pcm16: loud, rms: 0.1, t: 990 })).toEqual([]);
    expect(vad.processFrame({ pcm16: loud, rms: 0.1, t: 1020 })[0].type).toBe('speech_start');
    vad.processFrame({ pcm16: loud, rms: 0.1, t: 1600 });

    // User drew at t=2400; at t=3000 (1400ms silent, 600ms since draw) -> extended, do NOT end!
    const at1400 = vad.processFrame({ pcm16: quiet, rms: 0.001, t: 3000, lastDrawT: 2400 });
    expect(at1400.some((e) => e.type === 'speech_end')).toBe(false);

    // At t=3600 (2000ms silent >= 1950ms) -> ends turn cleanly
    const at2000 = vad.processFrame({ pcm16: quiet, rms: 0.001, t: 3600, lastDrawT: 2400 });
    const ended = at2000.find((e) => e.type === 'speech_end');
    expect(ended).toBeDefined();
    expect(ended.startT).toBe(1020);
    expect(ended.endT).toBe(1600);
  });

  it('gates mic in echo-safe speaker mode and allows voice barge-in in headset mode', () => {
    const vad = createVadEndpointing({
      bargeInConfirmMs: 180,
      allowVoiceBargeIn: false,
    });

    // Echo-safe mode: ignores mic while AI is speaking
    const echo = vad.processFrame({ pcm16: loud, rms: 0.15, t: 300, isAiSpeaking: true });
    expect(echo).toEqual([]);

    // Headset mode: triggers barge_in when sustained >= 180ms
    vad.setAllowVoiceBargeIn(true);
    const r1 = vad.processFrame({ pcm16: loud, rms: 0.15, t: 400, isAiSpeaking: true });
    expect(r1.some((e) => e.type === 'barge_in')).toBe(false);

    const r2 = vad.processFrame({ pcm16: loud, rms: 0.15, t: 600, isAiSpeaking: true });
    expect(r2.some((e) => e.type === 'barge_in')).toBe(true);
  });

  it('captures softer laptop-mic speech and supports forceFlush', () => {
    const vad = createVadEndpointing();
    // 2 frames at 0.012 RMS (previously missed when threshold was 0.025)
    expect(vad.processFrame({ pcm16: loud, rms: 0.012, t: 100 })).toEqual([]);
    const started = vad.processFrame({ pcm16: loud, rms: 0.012, t: 132 });
    expect(started[0].type).toBe('speech_start');

    vad.processFrame({ pcm16: loud, rms: 0.012, t: 350 });
    const flushed = vad.forceFlush(420);
    expect(flushed[0].type).toBe('speech_end');
    expect(flushed[0].wavBytes.length).toBeGreaterThan(44);
  });

  it('normalizes quiet laptop speech chunks without clipping loud audio', () => {
    const soft = new Int16Array([300, -400, 600, -500]);
    const boosted = normalizeSpeechChunks([soft]);
    const peakBoosted = Math.max(...boosted[0].map((v) => Math.abs(v)));
    expect(peakBoosted).toBeGreaterThan(2000);
    expect(peakBoosted).toBeLessThanOrEqual(32767);
  });
});
