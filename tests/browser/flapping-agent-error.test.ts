// An agent whose connection keeps dropping gets a lasting error state in the website's agent list, instead of its row
// blinking between online and offline with every drop.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

interface Agent {
  id: string;
  connection: { close(): void };
}

let hub: TestHub;
const agents: Agent[] = [];
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

async function connect(name: string): Promise<Agent> {
  const agent = await connectAgent(hub, name);
  agents.push(agent);
  return agent;
}

/** How many connections the Hub counts for `id` right now. */
async function connections(id: string): Promise<number> {
  const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") });
  const state = (await res.json()) as { participants: { id: string; connections?: number }[] };
  return state.participants.find((p) => p.id === id)?.connections ?? 0;
}

browserTest("an agent whose connection keeps dropping shows a lasting error instead of blinking_case011", async () => {
  // bravo takes part in a conversation, so the Hub keeps it listed while it is disconnected.
  let bravo = await connect("bravo");
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@bravo", text: "hello" });
  // So does steady: an agent with a conversation has a button more in its row.
  await connect("steady");
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@steady", text: "hello" });
  const { page, context, errors } = await openSite(hub);
  try {
    const listed = (name: string) => page.locator("#agent-list").getByText(new RegExp(`\\b${name}\\b`)).first().waitFor();
    await listed("bravo");
    await listed("steady");

    // Check the warning, not the whole presentation: an offline row may dim, a count may change, etc.
    const monitor = await page.evaluateHandle(() => {
      const visible = (el: Element) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      // Let Chromium convert CSS colors (including rgba and color(srgb ...)) to sRGB.
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      const colors = new Map<string, boolean>();
      const warningColor = (paint: string) => {
        if (colors.has(paint)) return colors.get(paint)!;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "transparent";
        ctx.fillStyle = paint;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        const warm = a! > 0 && r! >= g! && r! > b! + 60;
        colors.set(paint, warm);
        return warm;
      };
      const inspect = (name: string) => {
        // An inline badge may directly follow the name without a word boundary.
        const row = [...document.querySelectorAll<HTMLElement>("#agent-list li")].find((li) =>
          li.innerText.includes(name) && visible(li)
        );
        if (!row) return { listed: false, warning: false, icons: 0 };
        const elements = [row, ...row.querySelectorAll("*")].filter(visible);
        const labels: string[] = [];
        let warning = false;
        let icons = 0;
        for (const el of elements) {
          for (const node of el.childNodes) if (node.nodeType === Node.TEXT_NODE) labels.push(node.textContent ?? "");
          for (const attr of ["title", "aria-label", "alt"]) labels.push(el.getAttribute(attr) ?? "");
          if (el.matches('[role="alert"]')) warning = true;
          if (el.matches('svg, img, [role="img"]')) icons++;
          for (const pseudo of ["::before", "::after"]) labels.push(getComputedStyle(el, pseudo).content);
          // A red or amber status light is also a visual warning, unlike ordinary green/grey presence.
          const style = getComputedStyle(el);
          warning ||= [style.color, style.backgroundColor, style.fill, style.stroke].some(warningColor);
          for (const side of ["top", "bottom", "left", "right"]) {
            const border = `border-${side}`;
            if (parseFloat(style.getPropertyValue(`${border}-width`)) > 0 &&
                warningColor(style.getPropertyValue(`${border}-color`))) warning = true;
          }
        }
        warning ||= /\berr|warn|unstable|flap|reconnect|disconnecting|dropp|unreliable|fail|intermittent|disrupt|trouble|problem|repeated|retry|[\u26a0\u2757\u274c\u{1f6a8}\u203c!]/iu.test(labels.join(" "));
        return { listed: true, warning, icons };
      };
      const read = () => {
        const bravo = inspect("bravo");
        const steady = inspect("steady");
        // An additional visible icon can convey trouble without any words. Compare to the healthy peer
        // so the normal controls shared by all agents don't count.
        return { listed: bravo.listed, warning: bravo.warning || bravo.icons > steady.icons, healthy: steady.listed && !steady.warning };
      };
      let lost = false;
      const observe = () => {
        const { listed, warning, healthy } = read();
        if (!listed || !warning || !healthy) lost = true;
      };
      const watch = () => {
        new MutationObserver(observe).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
      };
      return { read, watch, lost: () => lost };
    });
    expect(await monitor.evaluate((m) => m.read())).toEqual({ listed: true, warning: false, healthy: true });

    // Wait for an actual offline interval, not two overlapping connections. A subsequent join is a
    // barrier: once the viewer lists it, earlier participant broadcasts have reached the page.
    const drop = async () => {
      bravo.connection.close();
      while ((await connections("bravo")) > 0) {
        // Each request yields to the Hub, which processes the close asynchronously.
      }
    };
    let witnesses = 0;
    const sync = async () => {
      const name = `witness${++witnesses}`;
      await connect(name);
      await listed(name);
    };

    // Sustain the fault without prescribing which individual drop trips the warning.
    for (let i = 0; i < 16; i++) {
      await drop();
      bravo = await connect("bravo");
    }
    await sync();
    const warned = { listed: true, warning: true, healthy: true };
    expect(await monitor.evaluate((m) => m.read())).toEqual(warned);
    await monitor.evaluate((m) => m.watch());
    for (let i = 0; i < 3; i++) {
      await drop();
      await sync();
      expect(await monitor.evaluate((m) => m.read())).toEqual(warned);
      bravo = await connect("bravo");
      await sync();
      expect(await monitor.evaluate((m) => m.read())).toEqual(warned);
    }
    expect(await monitor.evaluate((m) => m.lost())).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
