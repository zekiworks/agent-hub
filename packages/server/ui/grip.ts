// A line one drags up and down: over the message box (composer.ts), under a call (callfeed.ts), and under the bar (bar.ts).
import { dom, nearBottom, scrollToBottom } from "./dom";

/** One drag. `by`: how far under the place it was pressed at the pointer is now, in px. */
export interface Drag {
  /** Draws it there: once a frame, so it only writes, and reads nothing of the page's layout. */
  to(by: number): void;
  /** Let go there. */
  end(by: number): void;
}

/**
 * Lets `grip` be dragged by mouse and finger; `begin` reads the sizes, once at the press. A tap, or a slip of a few pixels
 * while reaching for something beside it, changes nothing (Ümit #11235: the message box was not stable enough).
 */
export function dragLine(grip: HTMLElement, begin: () => Drag): void {
  let drag: (Drag & { startY: number; threshold: number; stick: boolean; by: number; frame: number; moving: boolean }) | undefined;
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      grip.setPointerCapture(event.pointerId);
    } catch {
      // The pointer is already gone (released before this ran): the drag still follows moves over the grip.
    }
    drag = { ...begin(), startY: event.clientY, threshold: event.pointerType === "touch" ? 14 : 6, stick: nearBottom(), by: 0, frame: 0, moving: false };
  });
  grip.addEventListener("pointermove", (event) => {
    const d = drag;
    if (!d) return;
    const by = event.clientY - d.startY;
    if (!d.moving) {
      if (Math.abs(by) < d.threshold) return;
      d.moving = true;
      grip.classList.add("dragging");
    }
    d.by = by;
    d.frame ||= requestAnimationFrame(() => {
      d.frame = 0;
      d.to(d.by);
      // Writing (not reading) the scroll position keeps the newest message in view while the messages' height changes.
      if (d.stick) dom.messageScroll.scrollTop = 1e9;
    });
  });
  const end = (): void => {
    const d = drag;
    if (!d) return;
    drag = undefined;
    cancelAnimationFrame(d.frame);
    grip.classList.remove("dragging");
    if (!d.moving) return;
    d.end(d.by);
    if (d.stick) scrollToBottom();
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  // Safari on the iPhone scrolls the page with a finger on the grip despite touch-action: pulling down took the page
  // along, and the scroll took the pointer (pointercancel), so pulling up did nothing (Ümit #13147). The grip's touches
  // are its own.
  grip.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false });
  grip.addEventListener("touchmove", (event) => event.preventDefault(), { passive: false });
}
