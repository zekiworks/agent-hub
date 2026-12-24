/** How loud a tone of `hz` is in `sound` (its amplitude, 0 to 1), for tests that tell voices apart by their pitch. */
export function loudness(sound: ArrayLike<number>, hz: number, rate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < sound.length; i++) {
    // A window, so a tone that does not fit the length exactly does not spread over the others.
    const v = sound[i]! * (1 - Math.cos((2 * Math.PI * i) / sound.length));
    re += v * Math.cos((2 * Math.PI * hz * i) / rate);
    im += v * Math.sin((2 * Math.PI * hz * i) / rate);
  }
  return (2 * Math.hypot(re, im)) / Math.max(1, sound.length);
}

/** A mono 16-bit WAV of `seconds` of a tone, as a text-to-speech server answers; `size` as its data chunk states it. */
export function toneWav(seconds: number, hz = 440, rate = 24_000, size?: number): ArrayBuffer {
  const samples = Math.round(rate * seconds);
  const file = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(file);
  const put = (at: number, text: string): void => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  put(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  put(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, size ?? samples * 2, true);
  for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, 6000 * Math.sin((2 * Math.PI * hz * i) / rate), true);
  return file;
}
