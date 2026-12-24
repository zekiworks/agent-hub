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
