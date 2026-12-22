/** How much of a message a notification's text is made from: it shows far less, and a message may be 100,000 long. */
const READ = 4000;

/**
 * A message as a system notification shows it, which takes plain text only: on one line, without its Markdown marks
 * (`**`, `#`, `>`, a link's address, a table's frame). A list's items keep a "•" before them, a table's cells a "·"
 * between them. Code stays as it is written.
 */
export function plainText(markdown: string): string {
  const out: string[] = [];
  let fence = "";
  for (const line of markdown.slice(0, READ).split("\n")) {
    const text = line.trim();
    if (fence) {
      if (text.startsWith(fence)) fence = "";
      else out.push(text);
    } else if (text.startsWith("```") || text.startsWith("~~~")) {
      fence = text.slice(0, 3);
    } else if (/^[|:\s-]+$/.test(text) && text.includes("-") && text.includes("|")) {
      continue; // the line under a table's header
    } else if (/^[-\s]{3,}$|^[*\s]{3,}$|^[_\s]{3,}$/.test(text)) {
      continue; // a rule
    } else if (text.length > 1 && text.startsWith("|") && text.endsWith("|")) {
      // A "|" in code, or written "\|", is in its cell.
      const cells = text.slice(1, -1).match(/(?:`[^`]*`|\\\||[^|])+/g) ?? [];
      out.push(cells.map((cell) => unmarked(cell.trim().replaceAll("\\|", "|"))).join(" · "));
    } else {
      out.push(unmarked(text.replace(/^(?:> ?)+/, "").replace(/^#{1,6}\s+/, "").replace(/^[-*+]\s+/, "• ")));
    }
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

/** A line without the marks in it: code as it is, a link as its words. */
function unmarked(line: string): string {
  let out = "";
  let last = 0;
  // Whichever starts first: a link's words may hold code, and code may hold what looks like a link.
  for (const m of line.matchAll(/(`+)([^`]+)\1(?!`)|!?\[([^[\]]+)\]\([^()\s]*\)/g)) {
    out += plain(line.slice(last, m.index)) + (m[2] ?? unmarked(m[3]!));
    last = m.index + m[0].length;
  }
  return out + plain(line.slice(last));
}

/** Bold, struck and italic words without their marks; `my_file_name`, `2 * 3` and `2 ** 3` have none. */
const plain = (text: string): string =>
  text
    .replace(/\*\*(?=\S)|(?<=\S)\*\*|~~(?=\S)|(?<=\S)~~/g, "")
    .replace(/(?<!\w)__(?=\S)|(?<=\S)__(?!\w)/g, "")
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\w*])/g, "$1")
    .replace(/(?<!\w)_(?=[^\s_])([^_]*[^\s_])_(?!\w)/g, "$1");
