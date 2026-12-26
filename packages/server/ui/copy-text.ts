import { h } from "./html";

/**
 * Copies `value`: the Clipboard API, else a selected hidden text box (plain http, older browsers), put in `host`: the open
 * window when copying from one, as nothing outside it can be selected. Whether it worked.
 */
export async function copyText(value: string, host: HTMLElement = document.body): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const box = h("textarea");
    box.value = value;
    box.style.position = "fixed";
    box.style.opacity = "0";
    host.append(box);
    box.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    box.remove();
    return copied;
  }
}
