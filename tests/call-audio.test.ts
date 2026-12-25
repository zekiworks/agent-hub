// The sound code of voice calls: a changed sample rate keeps the voice and lets nothing fold back, and the buffer plays
// evenly through late and bunched arrivals without growing a delay.
import { expect, test } from "bun:test";
import { CALL_FRAME, CALL_RATE, JitterBuffer, Resampler } from "../packages/server/src/call-audio";
import { Utterances } from "../packages/server/src/call-text";
import { loudness } from "./support/tone";

/** `seconds` of a tone, in the pieces of 128 a browser's audio thread gives. */
function* tone(hz: number, rate: number, seconds = 1): Generator<Float32Array> {
  const total = rate * seconds;
  for (let at = 0; at < total; at += 128) yield Float32Array.from({ length: 128 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * (at + i)) / rate));
}
function through(resampler: Resampler, pieces: Iterable<Float32Array>): number[] {
  const out: number[] = [];
  for (const piece of pieces) out.push(...resampler.process(piece));
  return out;
}

for (const [from, to] of [
  [48_000, CALL_RATE],
  [44_100, CALL_RATE],
  [CALL_RATE, 48_000],
  [CALL_RATE, 44_100],
  [16_000, 16_000],
] as const) {
  test(`a tone goes from ${from} to ${to} Hz as loud as it was, and as long`, () => {
    const out = through(new Resampler(from, to), tone(1000, from));
    expect(Math.abs(out.length - to)).toBeLessThan(200);
    expect(loudness(out.slice(1000), 1000, to)).toBeCloseTo(0.5, 1);
    expect(loudness(out.slice(1000), 1700, to)).toBeLessThan(0.01);
  });
}

test("sound too high for a call is left out, not folded into the voice", () => {
  // 11 kHz at 16 kHz would come out as 5 kHz.
  const out = through(new Resampler(48_000, CALL_RATE), tone(11_000, 48_000));
  expect(loudness(out.slice(1000), 5000, CALL_RATE)).toBeLessThan(0.01);
});

const frame = (): Int16Array => new Int16Array(CALL_FRAME).fill(1000);

test("frames a little late or early play without a gap", () => {
  const buffer = new JitterBuffer();
  const out = new Float32Array(CALL_FRAME);
  let silent = 0;
  // Two frames at every second turn, none between: 20 ms of unevenness.
  for (let turn = 0; turn < 500; turn++) {
    if (turn % 2 === 0) {
      buffer.write(frame());
      buffer.write(frame());
    }
    buffer.read(out);
    if (turn > 20 && out.some((v) => v === 0)) silent++;
  }
  expect(silent).toBe(0);
});

test("a second of sound that comes at once does not stay as a second of delay", () => {
  const buffer = new JitterBuffer();
  const out = new Float32Array(CALL_FRAME);
  for (let i = 0; i < 10; i++) {
    buffer.write(frame());
    buffer.read(out);
  }
  for (let i = 0; i < 50; i++) buffer.write(frame());
  // At once at most 0.4 s, and within a few seconds no more than the usual wait.
  expect(buffer.waiting).toBeLessThan(CALL_RATE * 0.4);
  for (let i = 0; i < 250; i++) {
    buffer.write(frame());
    buffer.read(out);
  }
  expect(buffer.waiting).toBeLessThan(CALL_RATE * 0.12);
});

/** Pieces cut from `parts`: [seconds, amplitude] of a tone in syllables, over a room's noise. */
function cut(parts: [number, number][], noise = 0.003): number[] {
  const pieces: number[] = [];
  const said = new Utterances((sound) => pieces.push(sound.length / CALL_RATE));
  let at = 0;
  for (const [seconds, amplitude] of parts) {
    for (let i = 0; i < Math.round((seconds * CALL_RATE) / CALL_FRAME); i++) {
      said.hear(Int16Array.from({ length: CALL_FRAME }, () => {
        const syllable = Math.min(1, 2 * Math.abs(Math.sin((2 * Math.PI * 2 * at) / CALL_RATE)));
        return 32767 * (amplitude * syllable * Math.sin((2 * Math.PI * 300 * at++) / CALL_RATE) + noise * Math.sin(at * at));
      }));
    }
  }
  said.end();
  return pieces;
}
test("speech is cut where someone pauses, not at a breath, and a click is nothing", () => {
  const two = cut([[1, 0], [2, 0.1], [0.4, 0], [1, 0.1], [1.5, 0], [1, 0.1], [1, 0]]);
  expect(two.length).toBe(2);
  expect(two[0]).toBeGreaterThan(3.4);
  expect(two[1]).toBeLessThan(2.5);
  expect(cut([[1, 0], [0.06, 0.5], [2, 0]])).toEqual([]);
  // Someone who never pauses is written down in pieces, all of it.
  const long = cut([[70, 0.1]]);
  expect(Math.max(...long)).toBeLessThanOrEqual(28.1);
  expect(long.reduce((a, b) => a + b)).toBeGreaterThan(69);
});

test("quiet speech is speech, however long it goes on, and a fan is not (Ümit #42207)", () => {
  const total = (pieces: number[]) => pieces.reduce((a, b) => a + b, 0);
  // Under the loudness that once counted, from the first word on, for a minute.
  const quiet: [number, number][] = Array.from({ length: 20 }, (_, i) => (i % 2 ? [1.2, 0] : [5, 0.01]));
  expect(total(cut(quiet, 0.0005))).toBeGreaterThan(45);
  // As even as a phone's own loudness control makes it, never under half its loudness, and a breath now and then.
  const even: number[] = [];
  const said = new Utterances((sound) => even.push(sound.length / CALL_RATE));
  for (let i = 0; i < 40 * 50; i++) {
    const breath = i % 450 >= 435;
    const loud = breath ? 0.002 : 0.1 * (0.75 + 0.25 * Math.sin(i / 7));
    said.hear(Int16Array.from({ length: CALL_FRAME }, (_, k) => 32767 * loud * Math.sin(((200 + 40 * Math.sin(i / 31)) * 2 * Math.PI * (i * CALL_FRAME + k)) / CALL_RATE)));
  }
  said.end();
  expect(total(even)).toBeGreaterThan(38);
  // A fan switched on is at most one piece, and speech over it is heard.
  expect(cut([[30, 0]], 0.03).length).toBeLessThanOrEqual(1);
  expect(total(cut([[8, 0], [3, 0.2], [2, 0]], 0.02))).toBeGreaterThan(2.5);
});
