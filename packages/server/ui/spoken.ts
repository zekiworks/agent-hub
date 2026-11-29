// "mention codex" said in a voice message becomes @codex (Can #19276, #19278), so a spoken message can wake and notify
// like a typed one. Only after the word "mention", and only for a name on the Hub: an agent's id or display name, a
// person's id. Speech-to-text writes names loosely ("codexs", "message bus", "Message-Bus."), so up to three words after
// "mention" are tried together, with spaces, hyphens, case, a trailing "s" and punctuation ignored; the longest match
// wins. Anything else after "mention" stays as it was said.

export interface SpokenName {
  id: string;
  displayName?: string;
}

const key = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function spokenMentions(text: string, names: readonly SpokenName[]): string {
  const byKey = new Map<string, string>();
  for (const n of names) {
    for (const k of [n.id, n.displayName ?? ""].map(key)) if (k && !byKey.has(k)) byKey.set(k, n.id);
  }
  const find = (words: string[]): string | undefined => {
    const k = key(words.join(""));
    return byKey.get(k) ?? (k.endsWith("s") ? byKey.get(k.slice(0, -1)) : undefined);
  };
  // "mention" then one to three words; the punctuation after the name is kept.
  return text.replace(/\bmention\s+([\p{L}\p{N}][\p{L}\p{N}'’-]*(?:\s+[\p{L}\p{N}][\p{L}\p{N}'’-]*){0,2})/giu, (whole, said: string) => {
    const words = said.split(/\s+/);
    for (let n = words.length; n >= 1; n--) {
      const id = find(words.slice(0, n));
      if (id) return `@${id}${n < words.length ? ` ${words.slice(n).join(" ")}` : ""}`;
    }
    return whole;
  });
}
