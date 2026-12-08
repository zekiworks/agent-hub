import { h } from "./html";
import { setIcon } from "./icons";

const notLoaded = new WeakMap<HTMLMediaElement, () => void>();

/** Open an idle video on Play or when a comment jumps to a time in it. Audio is already ready to use. */
export function openVideo(media: HTMLMediaElement): void {
  const open = notLoaded.get(media);
  if (!open) return;
  notLoaded.delete(media);
  open();
}

/** No source or native controls on screen until the viewer chooses this video. */
export function deferredVideo(name: string, url: string, playerClass: string): [HTMLButtonElement, HTMLVideoElement] {
  const play = h("button", "btn video-play");
  play.type = "button";
  // The ▷ alone, as on a player (Ümit #27763: the words "Play video" were not needed).
  setIcon(play, "play");
  play.title = "Play video";
  play.setAttribute("aria-label", `Play video: ${name}`);
  const video = h("video", playerClass);
  video.hidden = true;
  video.controls = true;
  video.playsInline = true;
  video.title = name;
  notLoaded.set(video, () => {
    const focused = document.activeElement === play;
    play.remove();
    video.hidden = false;
    video.src = url;
    if (focused) video.focus({ preventScroll: true });
  });
  play.addEventListener("click", (event) => {
    event.stopPropagation();
    openVideo(video);
    void video.play().catch(() => undefined);
  });
  return [play, video];
}
