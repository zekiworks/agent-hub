// What stands behind people in calls instead of their room (backdrop.ts): a plain dark ground with a small leaf in the top
// corner, which hides the room and draws no eye (Ümit #44152, after three busier ones), or another room (Can #46852).

type Pen = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/** What draws a wallpaper over all of a picture. */
export type Draw = (pen: Pen, width: number, height: number) => void;
export type Wallpaper = "leaf" | "cabin" | "ivy" | "city" | "candles" | "mars" | "books" | "whiteboard";

/** The photos that were loaded, or are loading: `ui/<name>.jpg`, 1280 by 960. */
const photos = new Map<Wallpaper, Promise<Draw>>();

/** `name`'s, once it is there. The leaf's where a photo cannot be loaded: the room stays hidden. */
export function wallpaper(name: Wallpaper): Promise<Draw> {
  if (name === "leaf") return Promise.resolve(drawLeaf);
  const known = photos.get(name);
  if (known) return known;
  const photo = new Image();
  photo.src = `/${name}.jpg`;
  const draw = photo.decode().then(
    () => (pen: Pen, width: number, height: number) => drawPhoto(pen, photo, width, height),
    () => {
      photos.delete(name);
      return drawLeaf;
    }
  );
  photos.set(name, draw);
  return draw;
}

/** Its middle, as large as fits: an upright picture shows none of what is at the sides. */
function drawPhoto(pen: Pen, photo: HTMLImageElement, width: number, height: number): void {
  const scale = Math.min(photo.naturalWidth / width, photo.naturalHeight / height);
  const [w, h] = [width * scale, height * scale];
  pen.save();
  pen.imageSmoothingQuality = "high";
  pen.drawImage(photo, (photo.naturalWidth - w) / 2, (photo.naturalHeight - h) / 2, w, h, 0, 0, width, height);
  pen.restore();
}

/** The leaf of icons.ts, 24 by 24. */
const LEAF = ["M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z", "M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"];

function drawLeaf(pen: Pen, width: number, height: number): void {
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
