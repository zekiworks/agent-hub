// Threads as lists show them, each sub-thread under its thread; no page state, so tests use it as the lists do.
/**
 * Threads as a list shows them (Threads…, Forward's "Existing thread", a message's Move…; Ümit #23979, #25702, #36115):
 * in the list's order, each sub-thread right under its thread (`sub`: indented, ↳); one whose thread is not listed
 * stands on its own, still marked.
 */
export function nestedThreads<T extends { seq: number; parent?: number }>(threads: readonly T[]): { thread: T; sub: boolean }[] {
  const listed = new Set(threads.map((t) => t.seq));
  const under = new Map<number, T[]>();
  for (const t of threads) {
    if (t.parent !== undefined && listed.has(t.parent)) (under.get(t.parent) ?? under.set(t.parent, []).get(t.parent)!).push(t);
  }
  return threads.flatMap((t) => {
    if (t.parent !== undefined) return listed.has(t.parent) ? [] : [{ thread: t, sub: true }];
    return [{ thread: t, sub: false }, ...(under.get(t.seq) ?? []).map((s) => ({ thread: s, sub: true }))];
  });
}
