// AudioWorklet host for the pure shout voice (shout_voice.js). Output 0: voice, output 1: room bed
// (detector path only). Control: port.postMessage({gate, f0, db, tone}).
import { ShoutVoice, Bed } from './shout_voice.js';

class SwShoutVoice extends AudioWorkletProcessor {
  constructor() {
    super();
    this.voice = new ShoutVoice(sampleRate);
    this.bed = new Bed();
    this.port.onmessage = (e) => this.voice.set(e.data);
  }
  process(_inputs, outputs) {
    const v = outputs[0][0], b = outputs[1] && outputs[1][0];
    if (v) this.voice.render(v);
    if (b) this.bed.render(b);
    return true;
  }
}
registerProcessor('sw-shout-voice', SwShoutVoice);
