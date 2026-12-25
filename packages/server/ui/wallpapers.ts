// The wallpapers for behind people in calls (backdrop.ts; Ümit #42764), drawn at the size of the picture, which is 320
// pixels at most: large shapes, few words, and nothing that matters in the middle, where the person is.

export type Wallpaper = "vectors" | "genes" | "sayings";

type Pen = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

const SAYINGS: readonly [words: string, by: string][] = [
  ["Whereof one cannot speak, thereof one must be silent.", "Wittgenstein"],
  ["Without music, life would be a mistake.", "Nietzsche"],
  ["The limits of my language mean the limits of my world.", "Wittgenstein"],
  ["What does not kill me makes me stronger.", "Nietzsche"],
  ["The world is everything that is the case.", "Wittgenstein"],
  ["The unexamined life is not worth living.", "Socrates"],
];

/** `turn`: which of the sayings, another each time the wallpaper is put up. */
export function drawWallpaper(pen: Pen, wallpaper: Wallpaper, width: number, height: number, turn: number): void {
  pen.save();
  if (wallpaper === "vectors") vectors(pen, width, height);
  else if (wallpaper === "genes") genes(pen, width, height);
  else sayings(pen, width, height, turn);
  pen.restore();
}

function ground(pen: Pen, width: number, height: number, from: string, to: string): void {
  const shade = pen.createLinearGradient(0, 0, width, height);
  shade.addColorStop(0, from);
  shade.addColorStop(1, to);
  pen.fillStyle = shade;
  pen.fillRect(0, 0, width, height);
}

function vectors(pen: Pen, width: number, height: number): void {
  ground(pen, width, height, "#101a44", "#2b1550");
  pen.strokeStyle = "rgb(140 160 255 / 16%)";
  pen.lineWidth = 1;
  pen.beginPath();
  for (let x = 0.5; x < width; x += 20) pen.moveTo(x, 0), pen.lineTo(x, height);
  for (let y = 0.5; y < height; y += 20) pen.moveTo(0, y), pen.lineTo(width, y);
  pen.stroke();
  // Vectors from one point at each side.
  const arrow = (x: number, y: number, dx: number, dy: number, colour: string): void => {
    const [turn, length] = [Math.atan2(dy, dx), Math.hypot(dx, dy)];
    pen.save();
    pen.translate(x, y);
    pen.rotate(turn);
    pen.strokeStyle = pen.fillStyle = colour;
    pen.lineWidth = 2.5;
    pen.beginPath();
    pen.moveTo(0, 0);
    pen.lineTo(length - 7, 0);
    pen.stroke();
    pen.beginPath();
    pen.moveTo(length, 0);
    pen.lineTo(length - 10, -5);
    pen.lineTo(length - 10, 5);
    pen.fill();
    pen.restore();
  };
  const reach = Math.min(width, height) * 0.3;
  for (const [x, side] of [[8, 1], [width - 8, -1]] as const) {
    const y = height * 0.78;
    arrow(x, y, side * reach * 0.25, -reach, "#ffb454");
    arrow(x, y, side * reach * 0.72, -reach * 0.62, "#5fd7ff");
    arrow(x, y, side * reach * 0.85, -reach * 0.08, "#ff6ea9");
  }
  matrix(pen, 10, 12, [["0.9", "−0.2"], ["0.1", "0.7"], ["−0.4", "1.3"]], "#9fe8b0");
  matrix(pen, width - 90, 12, [["1", "0", "0"], ["0", "1", "0"], ["0", "0", "1"]], "#c9b6ff");
}

function matrix(pen: Pen, x: number, y: number, rows: string[][], colour: string): void {
  const [cell, line] = [rows[0]!.length > 2 ? 24 : 36, 18];
  const [w, h] = [cell * rows[0]!.length + 8, line * rows.length + 4];
  pen.strokeStyle = pen.fillStyle = colour;
  pen.lineWidth = 2;
  pen.beginPath();
  for (const [at, to] of [[x, 6], [x + w, -6]] as const) {
    pen.moveTo(at + to, y);
    pen.lineTo(at, y);
    pen.lineTo(at, y + h);
    pen.lineTo(at + to, y + h);
  }
  pen.stroke();
  pen.font = "bold 13px ui-monospace, Menlo, Consolas, monospace";
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  rows.forEach((row, r) => row.forEach((value, c) => pen.fillText(value, x + 4 + cell * (c + 0.5), y + 3 + line * (r + 0.5))));
}

const BASES = { A: "#5fe08a", C: "#5fb4ff", G: "#ffc24d", T: "#ff6f7d" } as const;
type Base = keyof typeof BASES;
const PAIR: Record<Base, Base> = { A: "T", T: "A", C: "G", G: "C" };
const SEQUENCE = [..."ATGGCCATTGTAATGGGCCGCTGAAAGGGTGCCCGATAG"] as Base[];

function genes(pen: Pen, width: number, height: number): void {
  ground(pen, width, height, "#04252b", "#0b3a3a");
  // A sequencer's reading: one colour's peak for each base, the bases above it.
  const step = 16;
  pen.font = "bold 15px ui-monospace, Menlo, Consolas, monospace";
  pen.textAlign = "center";
  pen.textBaseline = "top";
  const count = Math.ceil(width / step);
  for (const [line, top] of [0, height * 0.36, height * 0.72].entries()) {
    const foot = top + height * 0.29;
    for (let i = 0; i < count; i++) {
      const base = SEQUENCE[(i + line * 11) % SEQUENCE.length]!;
      const x = (i + 0.5) * step;
      pen.fillStyle = BASES[base];
      pen.fillText(base, x, top + 5);
      const tall = height * (0.1 + 0.05 * Math.sin(i * 2.4 + line));
      pen.strokeStyle = BASES[base];
      pen.lineWidth = 1.5;
      pen.beginPath();
      for (let dx = -step; dx <= step; dx += 2) pen.lineTo(x + dx, foot - tall * Math.exp(-((dx / 5.5) ** 2)));
      pen.stroke();
    }
  }
  // The double helix down both sides.
  for (const x of [26, width - 26]) {
    pen.fillStyle = "rgb(4 37 43 / 82%)";
    pen.fillRect(x - 24, 0, 48, height);
    for (let y = 4, i = 0; y < height; y += 11, i++) {
      const base = SEQUENCE[i % SEQUENCE.length]!;
      const swing = 19 * Math.sin(y / 21);
      pen.lineWidth = 3;
      for (const [from, colour] of [[x - swing, BASES[base]], [x + swing, BASES[PAIR[base]]]] as const) {
        pen.strokeStyle = colour;
        pen.beginPath();
        pen.moveTo(from, y);
        pen.lineTo(x, y);
        pen.stroke();
      }
    }
    for (const side of [-1, 1]) {
      pen.strokeStyle = "#d8fff4";
      pen.lineWidth = 3;
      pen.beginPath();
      for (let y = 0; y <= height; y += 3) pen.lineTo(x + side * 19 * Math.sin(y / 21), y);
      pen.stroke();
    }
  }
}

function sayings(pen: Pen, width: number, height: number, turn: number): void {
  ground(pen, width, height, "#3a2a1c", "#1d1a24");
  const first = SAYINGS[turn % SAYINGS.length]!;
  const second = SAYINGS[(turn + 1) % SAYINGS.length]!;
  pen.textBaseline = "top";
  if (width < height) {
    // An upright picture has its free room above the head.
    pen.textAlign = "center";
    say(pen, first, width / 2, 8, width - 16, 16);
    return;
  }
  // One at each side of the person.
  const room = width * 0.31;
  pen.textAlign = "left";
  say(pen, first, 8, 10, room, 15);
  pen.textAlign = "right";
  say(pen, second, width - 8, 10, room, 15);
}

function say(pen: Pen, [words, by]: readonly [string, string], x: number, y: number, room: number, size: number): void {
  const font = `${size}px Georgia, "Times New Roman", serif`;
  pen.font = `bold ${font}`;
  pen.fillStyle = "#f6e7c8";
  let line = "";
  let at = y;
  const put = (): void => {
    pen.fillText(line, x, at);
    at += size * 1.2;
  };
  for (const word of words.split(" ")) {
    const longer = line ? `${line} ${word}` : word;
    if (line && pen.measureText(longer).width > room) {
      put();
      line = word;
    } else line = longer;
  }
  put();
  pen.font = `italic ${font}`;
  pen.fillStyle = "#e0a458";
  line = by;
  at += 3;
  put();
}
