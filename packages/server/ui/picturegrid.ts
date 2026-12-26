// Where the cameras of a call stand in the place they have (Ümit #44248): side by side in one row where that leaves each
// wide enough, else as large as they fit; on a phone my own small beside them (Ümit #44252).
import { chatClosed, dom, PHONE } from "./dom";

/** Between two pictures; as in styles.css. */
const GAP = 4;
/** With this much width for each, all stand in one row. */
const ONE_ROW_PX = 180;
/** My own on a phone, beside the others: at least so wide, or under them so high; at most this, in the whole screen more. */
const OWN_PX = 56;
const OWN_MOST_PX = 72;
const OWN_FULL_PX = 110;

/** The widest `count` pictures can be in `columns`, all of them whole in `width` × `height`. */
function widest(width: number, height: number, count: number, columns: number, shape: number): number {
  const rows = Math.ceil(count / columns);
  return Math.max(0, Math.min((width - GAP * (columns - 1)) / columns, ((height - GAP * (rows - 1)) / rows) * shape));
}

type Own = "none" | "cell" | "side" | "below" | "corner";

/** Lays out `pictures` for the size its box has now. Shared screens have their own rule (styles.css). */
export function arrange(pictures: HTMLElement): void {
  const width = pictures.parentElement?.clientWidth ?? 0;
  if (width === 0 || pictures.classList.contains("with-screen")) return;
  const style = getComputedStyle(pictures);
  const height = parseFloat(style.maxHeight);
  const mine = pictures.querySelector(":scope > .call-mine") !== null;
  // Alone there it is one low picture (Ümit #42971).
  const apart = mine && PHONE.matches;
  const count = pictures.childElementCount - (apart ? 1 : 0);
  if (count === 0) return;
  const lone = Number(style.getPropertyValue(mine && !apart ? "--mine-shape" : "--lone-shape"));
  const shape = (count === 1 && lone) || 4 / 3;
  const free = chatClosed() || dom.callFeed.classList.contains("full");
  const oneRow = !free && !PHONE.matches && (width - GAP * (count - 1)) / count >= ONE_ROW_PX;

  let best: { columns: number; wide: number; own: Own } = { columns: 1, wide: -1, own: "none" };
  const offer = (columns: number, wide: number, own: Own): void => {
    if (wide > best.wide) best = { columns, wide, own };
  };
  for (let columns = oneRow ? count : 1; columns <= count; columns++) {
    const as = (w: number, h: number): number => widest(w, h, count, columns, shape);
    if (!apart) offer(columns, as(width, height), "none");
    // Over nobody: in a place left empty, else beside or below, whichever leaves the others larger.
    else if (count > 1) {
      if (count % columns > 0) offer(columns, as(width, height), "cell");
      offer(columns, as(width, height - OWN_PX - GAP), "below");
      offer(columns, as(width - OWN_PX - GAP, height), "side");
    } else offer(1, as(width, height), "corner");
  }
  const { columns } = best;
  const wide = Math.floor(best.wide);
  const rows = Math.ceil(count / columns);
  const left = { side: width - columns * (wide + GAP), below: height - rows * (wide / shape + GAP) };
  // One other alone: beside or under their picture if it leaves room there, else small at its edge.
  const own = best.own !== "corner" ? best.own : left.side >= OWN_PX ? "side" : left.below >= OWN_PX ? "below" : "corner";
  const ownShape = Number(style.getPropertyValue("--mine-shape")) || 4 / 3;
  const most = free ? OWN_FULL_PX : OWN_MOST_PX;
  const ownWide =
    own === "side" ? Math.min(left.side, most, height * ownShape)
    : own === "below" ? Math.min(Math.min(left.below, most) * ownShape, width)
    : Math.min(Math.max(OWN_PX, wide * 0.26), OWN_FULL_PX);
  pictures.dataset.own = own;
  for (const [name, value] of [["--columns", columns], ["--rows", rows], ["--shape", shape], ["--wide", `${wide}px`], ["--own-wide", `${Math.floor(ownWide)}px`]] as const) pictures.style.setProperty(name, String(value));
}
