// Finds the person in a camera's picture, for what is put behind them (backdrop-worker.ts). It runs person.bin, a small
// neural network by Google (MediaPipe's selfie segmenter, Apache License 2.0; scripts/person-model.py made the file; person-LICENSE.txt).
// Google's own runtime for it is 14 MB for the browser to load; the nine kinds of steps this network has are here.

type Step = [kind: string, gives: number, takes: number[], height: number, width: number, stride: number, channelsIn: number, channelsOut: number, weights: number, biases: number];

/** Values by row, column and channel. */
interface Grid {
  height: number;
  width: number;
  channels: number;
  data: Float32Array;
}

export interface PersonFinder {
  height: number;
  width: number;
  /** `rgb`: width × height pixels of three values from 0 to 1. Gives how surely each is the person, 0 to 1, until the next call. */
  find(rgb: Float32Array): Float32Array | Promise<Float32Array>;
  /** It gives how much of each pixel is the person instead, as at hair (fine.ts). */
  fine?: true;
}

export function personFinder(file: ArrayBuffer): PersonFinder {
  const length = new DataView(file).getUint32(0, true);
  const { height, width, steps } = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 4, length))) as { height: number; width: number; steps: Step[] };
  const weights = fromHalf(new Uint16Array(file, 4 + length));
  const picture: Grid = { height, width, channels: 3, data: new Float32Array(0) };
  const grids: Grid[] = [picture];
  // Every step writes into the same place each time.
  const runs = steps.map((step) => prepare(step, grids, weights));
  const last = grids.at(-1)!;
  return {
    height,
    width,
    find(rgb) {
      picture.data = rgb;
      for (const run of runs) run();
      return last.data;
    },
  };
}

function prepare([kind, gives, takes, kh, kw, stride, channelsIn, channelsOut, at, biasAt]: Step, grids: Grid[], weights: Float32Array): () => void {
  const a = grids[takes[0]!]!;
  const b = grids[takes[1] ?? 0]!;
  const make = (height: number, width: number, channels: number): Grid => (grids[gives] = { height, width, channels, data: new Float32Array(height * width * channels) });
  switch (kind) {
    case "conv": {
      const out = make(Math.ceil(a.height / stride), Math.ceil(a.width / stride), channelsOut);
      const kernel = weights.subarray(at, at + kh * kw * channelsIn * channelsOut);
      const bias = weights.subarray(biasAt, biasAt + channelsOut);
      return kh === 1 && kw === 1 && stride === 1 ? () => mix(a, out, kernel, bias) : () => convolve(a, out, kernel, bias, kh, kw, stride);
    }
    case "depthwise": {
      const out = make(Math.ceil(a.height / stride), Math.ceil(a.width / stride), channelsOut);
      const kernel = weights.subarray(at, at + kh * kw * channelsOut);
      const bias = weights.subarray(biasAt, biasAt + channelsOut);
      return () => depthwise(a, out, kernel, bias, kh, kw, stride);
    }
    case "unfold": {
      const out = make(a.height * 2, a.width * 2, 1);
      const kernel = weights.subarray(at, at + 4 * channelsIn);
      return () => unfold(a, out, kernel, weights[biasAt]!);
    }
    case "double": {
      const out = make(a.height * 2, a.width * 2, a.channels);
      return () => double(a, out);
    }
    case "mean": {
      const out = make(1, 1, a.channels);
      return () => mean(a, out);
    }
    case "relu":
    case "hardswish":
    case "sigmoid": {
      const { data } = make(a.height, a.width, a.channels);
      const curve =
        kind === "relu" ? (x: number) => (x > 0 ? x : 0) : kind === "sigmoid" ? (x: number) => 1 / (1 + Math.exp(-x)) : (x: number) => (x <= -3 ? 0 : x >= 3 ? x : (x * (x + 3)) / 6);
      return () => {
        for (let i = 0; i < data.length; i++) data[i] = curve(a.data[i]!);
      };
    }
    case "add": {
      const { data } = make(a.height, a.width, a.channels);
      return () => {
        for (let i = 0; i < data.length; i++) data[i] = a.data[i]! + b.data[i]!;
      };
    }
    case "mul": {
      // By one value for each channel.
      const { data } = make(a.height, a.width, a.channels);
      return () => {
        for (let i = 0; i < data.length; ) for (let c = 0; c < a.channels; c++, i++) data[i] = a.data[i]! * b.data[c]!;
      };
    }
    default:
      throw new Error(`person.bin has a step this page does not know: ${kind}`);
  }
}

/** Where a kernel begins so that the edges get as much as there is (TensorFlow's "SAME"). */
const before = (size: number, kernel: number, stride: number): number => Math.max(0, (Math.ceil(size / stride) - 1) * stride + kernel - size) >> 1;

/** A 1 × 1 convolution, where nearly all the work is: each pixel's channels into new ones. */
function mix(a: Grid, out: Grid, kernel: Float32Array, bias: Float32Array): void {
  const [from, to, n, m] = [a.data, out.data, a.channels, out.channels];
  for (let p = 0, o = 0; p < from.length; p += n) {
    for (let c = 0, k = 0; c < m; c++, o++) {
      let sum = bias[c]!;
      // Every count of channels in this network is a multiple of 8.
      for (let i = p; i < p + n; i += 8, k += 8)
        sum +=
          from[i]! * kernel[k]! + from[i + 1]! * kernel[k + 1]! + from[i + 2]! * kernel[k + 2]! + from[i + 3]! * kernel[k + 3]! +
          from[i + 4]! * kernel[k + 4]! + from[i + 5]! * kernel[k + 5]! + from[i + 6]! * kernel[k + 6]! + from[i + 7]! * kernel[k + 7]!;
      to[o] = sum;
    }
  }
}

function convolve(a: Grid, out: Grid, kernel: Float32Array, bias: Float32Array, kh: number, kw: number, stride: number): void {
  const [top, left, n] = [before(a.height, kh, stride), before(a.width, kw, stride), a.channels];
  for (let y = 0, o = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++)
      for (let c = 0; c < out.channels; c++, o++) {
        let sum = bias[c]!;
        for (let j = 0; j < kh; j++) {
          const row = y * stride - top + j;
          if (row < 0 || row >= a.height) continue;
          for (let i = 0; i < kw; i++) {
            const column = x * stride - left + i;
            if (column < 0 || column >= a.width) continue;
            const [p, k] = [(row * a.width + column) * n, ((c * kh + j) * kw + i) * n];
            for (let d = 0; d < n; d++) sum += a.data[p + d]! * kernel[k + d]!;
          }
        }
        out.data[o] = sum;
      }
}

function depthwise(a: Grid, out: Grid, kernel: Float32Array, bias: Float32Array, kh: number, kw: number, stride: number): void {
  const [top, left, n, from, to] = [before(a.height, kh, stride), before(a.width, kw, stride), a.channels, a.data, out.data];
  for (let y = 0, o = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++, o += n) {
      for (let c = 0; c < n; c++) to[o + c] = bias[c]!;
      for (let j = 0; j < kh; j++) {
        const row = y * stride - top + j;
        if (row < 0 || row >= a.height) continue;
        for (let i = 0; i < kw; i++) {
          const column = x * stride - left + i;
          if (column < 0 || column >= a.width) continue;
          const [p, k] = [(row * a.width + column) * n, (j * kw + i) * n];
          for (let c = 0; c < n; c++) to[o + c]! += from[p + c]! * kernel[k + c]!;
        }
      }
    }
}

/** Each pixel becomes two by two, in one channel. */
function unfold(a: Grid, out: Grid, kernel: Float32Array, bias: number): void {
  const n = a.channels;
  for (let y = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++) {
      const [p, k] = [((y >> 1) * a.width + (x >> 1)) * n, ((y & 1) * 2 + (x & 1)) * n];
      let sum = bias;
      for (let d = 0; d < n; d++) sum += a.data[p + d]! * kernel[k + d]!;
      out.data[y * out.width + x] = sum;
    }
}

/** Twice as large, straight lines between the middles of the pixels. */
function double(a: Grid, out: Grid): void {
  const n = a.channels;
  const place = (i: number, size: number): [number, number, number] => {
    const at = Math.max(0, (i + 0.5) / 2 - 0.5);
    const low = Math.min(Math.floor(at), size - 1);
    return [low, Math.min(low + 1, size - 1), at - low];
  };
  for (let y = 0, o = 0; y < out.height; y++) {
    const [y0, y1, dy] = place(y, a.height);
    for (let x = 0; x < out.width; x++) {
      const [x0, x1, dx] = place(x, a.width);
      const [p, q, r, s] = [(y0 * a.width + x0) * n, (y0 * a.width + x1) * n, (y1 * a.width + x0) * n, (y1 * a.width + x1) * n];
      for (let c = 0; c < n; c++, o++) {
        const upper = a.data[p + c]! * (1 - dx) + a.data[q + c]! * dx;
        out.data[o] = upper * (1 - dy) + (a.data[r + c]! * (1 - dx) + a.data[s + c]! * dx) * dy;
      }
    }
  }
}

function mean(a: Grid, out: Grid): void {
  out.data.fill(0);
  for (let i = 0; i < a.data.length; ) for (let c = 0; c < a.channels; c++, i++) out.data[c]! += a.data[i]!;
  for (let c = 0; c < a.channels; c++) out.data[c]! /= a.height * a.width;
}

/** 16-bit floats, which not every browser reads by itself yet. */
function fromHalf(half: Uint16Array): Float32Array {
  const out = new Float32Array(half.length);
  for (let i = 0; i < half.length; i++) {
    const [bits, exponent] = [half[i]!, (half[i]! >> 10) & 31];
    const size = exponent === 0 ? (bits & 1023) * 2 ** -24 : (1 + (bits & 1023) / 1024) * 2 ** (exponent - 15);
    out[i] = bits & 0x8000 ? -size : size;
  }
  return out;
}
