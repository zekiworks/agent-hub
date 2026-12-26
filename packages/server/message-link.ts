// The address of a message, `/#/m/<n>`, and of one of its files, `/#/m/<n>?file=f_…` (the link Copy makes on a file;
// ui/file-link.ts), as the page and the Hub read it. Copied from a published version it names that too,
// `&published=<version id>`: its file may be another one by the time the link is opened (Can #44376).

export interface MessageLink {
  seq: number;
  fileId?: string;
  published?: number;
}

/** `address` with the marks # / ? = & as they were: some apps write them as %23, %2F, %3F, %3D and %26 (Ümit #44209). */
export function plainAddress(address: string): string {
  return address.replace(/%(?:23|2f|3f|3d|26)/gi, decodeURIComponent);
}

/** The message, and the file of it, that `address` (from its / or its # on) names; undefined for any other address. */
export function messageLink(address: string): MessageLink | undefined {
  const [, seq, query = ""] = /^\/?#\/m\/#?(\d{1,9})(?:\?(.*))?$/.exec(plainAddress(address)) ?? [];
  if (!seq) return undefined;
  const fileId = /(?:^|&)file=(f_\w+)/.exec(query)?.[1];
  const published = /(?:^|&)published=(\d{1,9})(?:&|$)/.exec(query)?.[1];
  return { seq: Number(seq), ...(fileId ? { fileId, ...(published ? { published: Number(published) } : {}) } : {}) };
}

/** The address of message `seq` on a Hub, or of its file `fileId`, as version `published` has it. */
export function messageHash({ seq, fileId, published }: MessageLink): string {
  return `/#/m/${seq}${fileId ? `?file=${fileId}${published ? `&published=${published}` : ""}` : ""}`;
}

/** Whether `hostname` opens only on the computer the Hub runs on. */
export function onlyThisComputer(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127\./.test(hostname);
}
