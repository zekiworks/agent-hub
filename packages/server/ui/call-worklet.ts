// The page's side of a call's sound (Can #40083), on the browser's audio thread, so a busy page does not make it
// stutter: the microphone cut into frames, and the frames that come played evenly (call-audio.ts).
import { CALL_FRAME, CALL_RATE, JitterBuffer, Resampler, toSamples } from "../src/call-audio";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

class CallMicrophone extends AudioWorkletProcessor {
  private readonly down = new Resampler(sampleRate, CALL_RATE);
  private readonly frame = new Float32Array(CALL_FRAME);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const sound = inputs[0]?.[0];
    if (!sound) return true;
    for (const v of this.down.process(sound)) {
      this.frame[this.filled++] = v;
      if (this.filled < CALL_FRAME) continue;
      const samples = toSamples(this.frame);
      this.port.postMessage(samples.buffer, [samples.buffer]);
      this.filled = 0;
    }
    return true;
  }
}

class CallSpeaker extends AudioWorkletProcessor {
  private readonly heard = new JitterBuffer();
  private readonly up = new Resampler(CALL_RATE, sampleRate);
  private readonly piece = new Float32Array(CALL_FRAME / 4);
  private ready: Float32Array = new Float32Array(0);

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<ArrayBuffer>) => this.heard.write(new Int16Array(event.data));
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const channels = outputs[0] ?? [];
    const need = channels[0]?.length ?? 0;
    while (this.ready.length < need) {
      this.heard.read(this.piece);
      const more = this.up.process(this.piece);
      const joined = new Float32Array(this.ready.length + more.length);
      joined.set(this.ready);
      joined.set(more, this.ready.length);
      this.ready = joined;
    }
    for (const channel of channels) channel.set(this.ready.subarray(0, need));
    this.ready = this.ready.slice(need);
    return true;
  }
}

registerProcessor("call-microphone", CallMicrophone);
registerProcessor("call-speaker", CallSpeaker);
