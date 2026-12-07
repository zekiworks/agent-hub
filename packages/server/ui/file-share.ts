import type { FileRef } from "@agent-bus/protocol";
import { PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";

/** Share the file, never its private URL. Some phones require a second tap after the download finishes. */
export function shareFileButton(file: FileRef, url: string, surface: "row" | "viewer"): HTMLButtonElement | undefined {
  const viewer = surface === "viewer";
  const canShare = () => typeof navigator.share === "function" && navigator.canShare?.({ files: [new File([], file.name, { type: file.mimeType })] });
  if ((viewer || !PHONE.matches) && !canShare()) return undefined;
  const button = h("button", viewer ? "msg-action-btn doc-tool" : "file-send-btn");
  button.type = "button";
  const title = `Share ${file.name} with another app`;
  let ready: File | undefined;
  function draw(state: "idle" | "loading" | "ready"): void {
    const label = state === "loading" ? "Getting the file…" : state === "ready" ? "Ready — tap Share again" : "Share to another app";
    setIcon(button, "share", viewer ? label : undefined);
    button.title = state === "idle" ? title : label;
    button.setAttribute("aria-label", state === "idle" && !viewer ? title : label);
    button.classList.toggle("file-share-ready", state === "ready");
  }
  draw("idle");
  button.addEventListener("click", async (event) => {
    // Keep the viewer's menu open for the second tap on iPhone.
    event.stopPropagation();
    if (button.disabled) return;
    if (!ready && !canShare()) {
      const download = h("a");
      download.href = url;
      download.download = file.name;
      if (!viewer) {
        download.target = "_blank";
        download.rel = "noopener";
      }
      download.click();
      return;
    }
    button.disabled = true;
    try {
      if (!ready) {
        draw("loading");
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (!button.isConnected) return;
        ready = new File([blob], file.name, { type: file.mimeType });
      }
      await navigator.share({ files: [ready], title: file.name });
      ready = undefined;
    } catch (error) {
      if (!(ready && error instanceof DOMException && error.name === "NotAllowedError")) {
        ready = undefined;
        if (!(error instanceof DOMException && error.name === "AbortError")) alert(`Could not share ${file.name}: ${errorText(error)}`);
      }
    } finally {
      draw(ready ? "ready" : "idle");
      button.disabled = false;
    }
  });
  return button;
}
