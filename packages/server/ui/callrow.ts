// The call I am in, while what is open is not its own room: one thin light row at the very top of the page (Can #43609,
// #47837). It says where the call is and how long it runs, and leads back there. Nothing else of the call comes along, so
// the microphone and hanging up are here, and a camera or screen that is on: the others go on seeing it.
import { dom } from "./dom";
import { h } from "./html";
import { icon } from "./icons";

export interface RowParts {
  /** "In a call: #launch", "In a call with @umit". */
  words: string;
  /** That the others do not hear me, whatever I chose: the call's own view, which says why, is not here (Ümit #48314). */
  deaf?: string;
  time: HTMLElement;
  back: () => void;
  buttons: HTMLElement[];
}

const button = h("button", "call-away-back");
button.type = "button";
let back: (() => void) | undefined;
button.addEventListener("click", () => back?.());
const buttons = h("div", "call-away-buttons");
dom.callAway.append(button, buttons);

/** Without `parts` there is no row. */
export function drawCallRow(parts: RowParts | undefined): void {
  dom.callAway.hidden = !parts;
  dom.app.classList.toggle("call-is-away", !!parts);
  back = parts?.back;
  button.replaceChildren(...(parts ? [icon("phone"), ...(parts.deaf ? [h("span", "call-away-deaf", parts.deaf)] : []), h("span", "call-away-words", parts.words), parts.time] : []));
  button.title = parts ? "Back to the call" : "";
  buttons.replaceChildren(...(parts?.buttons ?? []));
}
