// Web pages the bus serves (`serve --ext NAME=URL[,launcher=LABEL|,agents=LABEL]`) in the Workspace, each in a
// sandboxed frame. Three kinds (Can, #10206; #10211; #14261): without an option a page belongs to NAME, a tab of the
// project @@NAME and the DM with agent NAME (compactor's board); with a launcher it is a global item opened from
// Tools (gpudash's dashboard as "GPUs"), or with icon= from the Workspace's rail (Can #31868), no agent needed; with agents= a tab on every agent's page (the status
// extension's "Home"). The frame gets scripts but not the website's origin, so the page cannot read the session;
// clipboard writes are allowed for click-to-copy.
import { extensionUrl, watchPageKey } from "./api";
import { setReplyTo, showError } from "./composer";
import { dom, paneCovers } from "./dom";
import { h } from "./html";
import { hooks } from "./hooks";
import { isIconName } from "./icons";
import { closePane, registerExtension, toggleGlobal } from "./pane";
import { directAgentOf, state, type View } from "./state";
import { fetchMessage } from "./text";

const registered = new Set<string>();

/** Pages with a launcher (Demos, GPUs): items of Tools, and of a room's ⋯ on a phone, where Tools is not shown. */
const launcherPages: { label: string; open: () => void }[] = [];
export const launcherItems = (): readonly { label: string; open: () => void }[] => launcherPages;

/** `view` is the project @@name (or a draft of it) or the DM with agent `name`. */
function belongsTo(view: View, name: string): boolean {
  if (view.kind === "draft") return view.project === name || (view.to.length === 1 && view.to[0] === name);
  const conv = state.conversations.get(view.id);
  return conv?.kind === "project" ? conv.name === name : directAgentOf(view) === name;
}

/** The agent whose page `view` is: the agent of a DM, or the one a project @@<id> (not a room) is named after. */
function pageAgent(view: View): string | undefined {
  const isAgent = (id: string | undefined) => !!id && state.participants.some((p) => p.id === id && p.kind === "agent");
  if (view.kind === "draft") {
    const id = view.project ?? (view.to.length === 1 ? view.to[0] : undefined);
    return isAgent(id) ? id : undefined;
  }
  const conv = state.conversations.get(view.id);
  if (conv?.kind === "dm") return conv.members.find(isAgent);
  return conv?.kind === "project" && !conv.room && isAgent(conv.name) ? conv.name : undefined;
}

/**
 * Registers each page the bus serves (from /api/state); pages already registered keep their frame. A third kind
 * (Can #14261): `agentTabs` pages are a tab on every agent's page, told which agent by ?agent=<id>.
 */
export function registerAgentPages(
  names: readonly string[],
  launchers: Readonly<Record<string, string>>,
  agentTabs: Readonly<Record<string, string>>,
  railIcons: Readonly<Record<string, string>>
): void {
  for (const name of names) {
    if (registered.has(name)) continue;
    registered.add(name);
    const id = `ext-${name}`;
    const launcher = launchers[name];
    const agentTab = agentTabs[name];
    // A launcher may declare an icon for the rail (Can #31868): one of the website's, or an SVG its page serves.
    const railIcon = launcher ? railIcons[name] : undefined;
    let frame: HTMLIFrameElement | undefined;
    let frameAgent: string | undefined;
    registerExtension({
      id,
      // An agent tab stands first, where the Home tab used to (Can #14261); a rail button after the Hub's own.
      order: agentTab ? -1 : railIcon ? 50 : 30,
      ...(launcher ? { scope: "global" as const } : {}),
      ...(launcher && railIcon
        ? { rail: { icon: isIconName(railIcon) ? railIcon : `${extensionUrl(name)}${railIcon}`, label: () => launcher, title: () => `${launcher} in the Workspace` } }
        : {}),
      title: () => launcher ?? agentTab ?? name,
      applies: (view) => (launcher ? !!state.me : agentTab ? pageAgent(view) !== undefined : belongsTo(view, name)),
      render: (body, view) => {
        const agent = agentTab ? pageAgent(view) : undefined;
        // Drawn once (per agent): switching conversations must not reload a live dashboard.
        if (frame && frame.parentElement === body && frameAgent === agent) return;
        frameAgent = agent;
        frame = h("iframe", "agent-page");
        frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
        frame.setAttribute("allow", "clipboard-write");
        frame.title = launcher ?? agentTab ?? name;
        frame.src = agent ? `${extensionUrl(name)}?agent=${encodeURIComponent(agent)}` : extensionUrl(name);
        // Who is looking (#10194), so the page offers Release / +2 h / Shared-Private only on that person's holds. The
        // page can also request renewal of its own admin page key, never the signer or another page's key.
        const page = frame;
        page.addEventListener("load", () => page.contentWindow?.postMessage({ type: "agent-bus:viewer", id: state.me }, "*"));
        body.replaceChildren(frame);
      },
    });
    if (!launcher || railIcon) continue;
    // In Tools, ahead of its own items, not in the top bar beside the logo (Ümit #24402: Demos and GPUs had nothing
    // to do there).
    const open = () => toggleGlobal(id);
    launcherPages.push({ label: launcher, open });
    const item = h("button", "entry-menu-item", launcher);
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.title = `${launcher} in the Workspace`;
    item.addEventListener("click", open);
    dom.toolsMenu.insertBefore(item, dom.toolsMenu.querySelector("#goto-btn"));
  }
}

/**
 * A page in the Workspace may point at a bus message. The page has no session and cannot read messages itself:
 * the website validates that the request came from one of its frames, then opens it or sets the real reply state.
 */
window.addEventListener("message", (event) => {
  const sourceFrame = [...document.querySelectorAll<HTMLIFrameElement>("iframe.agent-page")].find((f) => f.contentWindow === event.source);
  const data = event.data as { type?: unknown; seq?: unknown; path?: unknown } | null;
  if (sourceFrame && data?.type === "agent-bus:renew-page" && typeof data.path === "string" && event.ports[0]) {
    watchPageKey(sourceFrame, data.path, event.ports[0]);
    return;
  }
  if (!sourceFrame || (data?.type !== "agent-bus:show-message" && data?.type !== "agent-bus:reply-message")) return;
  const seq = data.seq;
  if (!Number.isSafeInteger(seq) || (seq as number) <= 0) return;
  // Immediate: fetching an old message may take longer, but Home only needs to know this outer page has the bridge.
  sourceFrame.contentWindow?.postMessage({ type: "agent-bus:message-action-accepted", seq }, "*");
  const open = async () => {
    if (paneCovers()) closePane();
    if (data.type === "agent-bus:show-message") return hooks.showMessage(seq as number);
    try {
      const { message } = await fetchMessage(seq as number);
      await hooks.showMessage(seq as number);
      setReplyTo(message);
    } catch (error) {
      showError(`Message #${seq}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  void open();
});

/** At most one pointerleave notice per frame this often (ms). */
const POINTERLEAVE_EVERY_MS = 250;
let lastPointerleave = 0;

// A pointer jumping straight out of a frame onto the website leaves the page inside with a stuck hover: it gets no
// mouseleave, and the frame element's own pointer events are unreliable. The page's pointermove is not, so while the
// pointer moves over the website, shown pages hear {type: "agent-bus:pointerleave"} (gpudash, 15 Nov).
document.addEventListener(
  "pointermove",
  () => {
    const now = Date.now();
    if (now - lastPointerleave < POINTERLEAVE_EVERY_MS) return;
    lastPointerleave = now;
    for (const frame of document.querySelectorAll<HTMLIFrameElement>("iframe.agent-page")) {
      if (frame.offsetParent !== null) frame.contentWindow?.postMessage({ type: "agent-bus:pointerleave" }, "*");
    }
  },
  { passive: true }
);
