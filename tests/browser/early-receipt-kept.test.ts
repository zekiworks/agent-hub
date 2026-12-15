// A delivery receipt that reaches the website before the page holds its message still shows once the message does.
import { afterAll, beforeAll, expect } from "bun:test";
import { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let agent: BusConnection;
/** Opens once; the agent acks each delivery only after that, so the test decides when its receipt is sent. */
const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  const token = `early-receipt-${crypto.randomUUID()}`;
  hub.approveAgent(token);
  const { promise: ready, resolve: joined } = Promise.withResolvers<void>();
  agent = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "test",
    name: "alpha",
    token,
    onDeliver: () => gate,
    onJoined: () => joined(),
  } as never);
  agent.connect();
  await ready;
});
afterAll(async () => {
  openGate();
  agent.close();
  await closeBrowser();
  await hub.stop();
});

browserTest("a first message's receipt that arrives while the page is still loading it is shown_case005", async () => {
  const { page, context, errors } = await openSite(hub, { hash: "#/to/alpha" });

  // The receipt's frame on the page's live socket.
  const { promise: receiptSeen, resolve: sawReceipt } = Promise.withResolvers<void>();
  page.on("websocket", (ws) =>
    ws.on("framereceived", (f) => {
      if (typeof f.payload === "string" && /"type"\s*:\s*"receipt"/.test(f.payload)) sawReceipt();
    }),
  );
  // The live socket opened with the page, before this listener: load the page again to catch it.
  await page.reload();

  // The new conversation's history is answered by the Hub before the agent acks, and reaches the page only after
  // the receipt did: the order a slow network gives.
  await page.route(/\/api\/conversations\/[^/]+\/messages/, async (route) => {
    const response = await route.fetch();
    openGate();
    await receiptSeen;
    await route.fulfill({ response });
  });

  const box = page.getByRole("textbox").last();
  await box.waitFor();
  await box.fill("hello alpha");
  await box.press("Enter");

  await page.getByText("hello alpha").first().waitFor({ timeout: 10_000 });
  // The receipt line under it shows the delivered tick, not the open circle of a message still waiting.
  await page.getByText(/^✓/).first().waitFor({ timeout: 5_000 });
  expect(await page.getByText(/^○/).count()).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);
