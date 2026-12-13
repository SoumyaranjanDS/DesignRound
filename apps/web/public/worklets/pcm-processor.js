/* global AudioWorkletProcessor, registerProcessor, sampleRate */
class Pcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._targetRate = 16000;
    this._buffer = [];
    this._frameSize = 512; // 32 ms at 16 kHz
    this._resampleCarry = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    const ratio = sampleRate / this._targetRate;
    let pos = this._resampleCarry;

    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[idx] || 0;
      const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
      const interp = s0 + (s1 - s0) * frac;
      const sample = Number.isFinite(interp) ? Math.max(-1, Math.min(1, interp)) : 0;
      const int16 = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
      this._buffer.push(int16);
      pos += ratio;
    }

    this._resampleCarry = pos - input.length;

    while (this._buffer.length >= this._frameSize) {
      const frame = new Int16Array(this._buffer.splice(0, this._frameSize));
      let sumSq = 0;
      for (let i = 0; i < frame.length; i += 1) {
        const norm = frame[i] / 32768;
        sumSq += norm * norm;
      }
      const rms = Math.sqrt(sumSq / frame.length);
      this.port.postMessage({ pcm16: frame, rms }, [frame.buffer]);
    }

    return true;
  }
}

registerProcessor('pcm16-processor', Pcm16Processor);
