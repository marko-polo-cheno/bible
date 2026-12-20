// Process mono 50 ms blocks off the UI thread. No audio is played back.
class Microphone extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.samples = new Float32Array(Math.round(sampleRate / 20));
    this.used = 0;
    this.sensitive = processorOptions.sensitive;
    this.gain = 4;
    this.port.onmessage = (e) => {
      this.sensitive = e.data;
    };
  }
  process(inputs) {
    const mono = inputs[0][0];
    if (!mono) return true;
    for (const sample of mono) {
      this.samples[this.used++] = sample;
      if (this.used !== this.samples.length) continue;
      this.used = 0;
      let peak = 0;
      let energy = 0;
      for (const x of this.samples) {
        peak = Math.max(peak, Math.abs(x));
        energy += x * x;
      }
      const rms = Math.sqrt(energy / this.samples.length);
      this.gain = this.sensitive ? Math.max(1, Math.min(4, this.gain + 0.15, 0.92 / peak)) : 1;
      const pcm = new Int16Array(this.samples.length);
      for (let i = 0; i < pcm.length; i++) {
        pcm[i] = Math.round(Math.max(-1, Math.min(1, this.samples[i] * this.gain)) * 32767);
      }
      this.port.postMessage({ pcm, peak: peak * this.gain, rms }, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('microphone', Microphone);
