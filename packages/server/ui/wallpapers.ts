// What stands behind people in calls instead of their room (backdrop.ts): a plain dark ground with a small leaf in the top
// corner, which hides the room and draws no eye (Ümit #44152, after three busier ones).

type Pen = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/** The leaf of icons.ts, 24 by 24. */
const LEAF = ["M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z", "M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"];

export function drawLeaf(pen: Pen, width: number, height: number): void {
  const shade = pen.createLinearGradient(0, 0, 0, height);
  shade.addColorStop(0, "#22302b");
  shade.addColorStop(1, "#18211e");
  pen.save();
  pen.fillStyle = shade;
  pen.fillRect(0, 0, width, height);
  const side = Math.min(width, height);
  pen.translate(side * 0.06, side * 0.06);
  pen.scale(side / 200, side / 200);
  pen.strokeStyle = "#c98a5e";
  pen.lineWidth = 1.7;
  pen.lineCap = pen.lineJoin = "round";
  for (const line of LEAF) pen.stroke(new Path2D(line));
  pen.restore();
}
