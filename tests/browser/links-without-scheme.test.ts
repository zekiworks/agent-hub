// A web address written without https:// is a link, as in chat apps (Can #33321: an amazon.de address stayed plain
// text); file paths, file names and email addresses are not.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const AMAZON =
  "amazon.de/-/en/Braun-74S-replacement-manufacturer-compatible/dp/B0FBX8Z6R9/?_encoding=UTF8&pd_rd_w=CkruU&content-id=amzn1.sym.927dd9d1-281a-49fb-b406-90c5fd15494e&pf_rd_r=D7NFG73S1KEDEWW1J0PY&ref_=pd_hp_d_r_atf_dealz_wd_cs";
let hub: TestHub;
let room = "";

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  const text = [
    AMAZON,
    "See www.example.org. And github.com/zekiworks/agent-hub, please.",
    "Not links: packages/server/ui/markdown.ts, Node.js/Bun, notes.md/draft, carol@example.com/x, v1.2.0/notes, e.g. this.",
  ].join("\n");
  room = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#shop", text })).conversation.id;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("addresses without https:// are links to https; paths, file names and emails are not_case33321", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  try {
    await page.getByText("Not links:").waitFor({ timeout: 10_000 });
    const links = await page.locator(".md-link").evaluateAll((as) => as.map((a) => [a.textContent, a.getAttribute("href")]));
    expect(links).toEqual([
      [AMAZON, `https://${AMAZON}`],
      ["www.example.org", "https://www.example.org"],
      ["github.com/zekiworks/agent-hub", "https://github.com/zekiworks/agent-hub"],
    ]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
