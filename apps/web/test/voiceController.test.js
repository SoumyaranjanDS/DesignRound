import { describe, expect, it, vi } from 'vitest';
import { createVoiceController } from '../src/voice/voiceController.js';

describe('voiceController stream reuse & optional push-to-talk', () => {
  it('acquires getUserMedia once in lobby with AEC/NS/AGC and reuses the same stream in call', async () => {
    const fakeTrack = { readyState: 'live', stop: vi.fn() };
    const fakeStream = { getAudioTracks: () => [fakeTrack], getTracks: () => [fakeTrack] };
    const getMedia = vi.fn().mockResolvedValue(fakeStream);

    const controller = createVoiceController({
      socket: { emit: vi.fn() },
      player: { unlock: vi.fn(), isPlaying: () => false },
      getMedia,
    });

    // Lobby mic check (transmit disabled)
    controller.setTransmitEnabled(false);
    const okLobby = await controller.start();
    expect(okLobby).toBe(true);
    expect(getMedia).toHaveBeenCalledTimes(1);
    expect(getMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const lobbyStream = controller.getStream();

    // Enter call (transmit enabled) -> must reuse exact same stream
    controller.setTransmitEnabled(true);
    const okCall = await controller.start();
    expect(okCall).toBe(true);
    expect(getMedia).toHaveBeenCalledTimes(1);
    expect(controller.getStream()).toBe(lobbyStream);

    // Push-to-talk defaults to false, optional toggle works
    expect(controller.isPushToTalkMode()).toBe(false);
    controller.setPushToTalkMode(true);
    expect(controller.isPushToTalkMode()).toBe(true);

    await controller.stop();
    expect(fakeTrack.stop).toHaveBeenCalledTimes(1);
  });
});
