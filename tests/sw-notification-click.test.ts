// sw.js on a notification's tap (Ümit #33337, Codex #33413, #33418): Approve… and Deny… only add the choice to the
// address of the conversations page they open; the body opens it as it is; nothing is ever sent to the Hub. Where the
// system does not let a button bring the approval up (Android with no Agent Hub window), it comes back as a notification.
import { expect, test } from "bun:test";
import path from "node:path";

type Handler = (event: unknown) => void;
type Win = { url: string; focus: () => Promise<void>; postMessage: (data: unknown) => void };

/** sw.js run against a stand-in `self`, with the windows `windows` open. */
async function serviceWorker(windows: Win[], openWindow?: (url: string) => Promise<unknown>) {
  const handlers: Record<string, Handler> = {};
  const opened: string[] = [];
  const fetched: string[] = [];
  const shown: Array<{ title: string; options: { body: string; tag: string; data: { url: string; tapAgain?: boolean } }; closed: boolean }> = [];
  const self = {
    location: { origin: "https://hub.test" },
    addEventListener: (type: string, handler: Handler) => (handlers[type] = handler),
    skipWaiting: () => undefined,
    registration: {
      showNotification: async (title: string, options: { body: string; tag: string; data: { url: string; tapAgain?: boolean } }) =>
        void shown.push({ title, options, closed: false }),
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows,
      openWindow: async (url: string) => {
        opened.push(url);
        return openWindow ? openWindow(url) : { url };
      },
    },
  };
  const source = await Bun.file(path.join(import.meta.dir, "../packages/server/ui/sw.js")).text();
  new Function("self", "fetch", source)(self, (url: string) => {
    fetched.push(url);
    return Promise.reject(new Error("no fetch from a tap"));
  });
  const click = async (action: string, url = "/?n=7&task=1&for=maya#/c/g_ops") => {
    const waits: Promise<unknown>[] = [];
    handlers.notificationclick!({
      action,
      notification: { title: "@ink · @@ops", tag: "g_ops", data: { url }, close: () => undefined },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    await Promise.all(waits);
  };
  return { click, opened, fetched, shown };
}

test("Approve… and Deny… open the task with the choice in its address, the body without; no request is made", async () => {
  const none = await serviceWorker([]);
  await none.click("approve");
  await none.click("deny");
  await none.click("");
  expect(none.opened).toEqual([
    "https://hub.test/?n=7&task=1&for=maya&decide=approve#/c/g_ops",
    "https://hub.test/?n=7&task=1&for=maya&decide=deny#/c/g_ops",
    "https://hub.test/?n=7&task=1&for=maya#/c/g_ops",
  ]);
  expect(none.fetched).toEqual([]);
});

test("an open conversations page gets the tap; the sign-in page or a file does not, and a new window opens", async () => {
  const posted: unknown[] = [];
  const app: Win = { url: "https://hub.test/#/c/g_other", focus: async () => undefined, postMessage: (data) => void posted.push(data) };
  const signIn: Win = { url: "https://hub.test/auth", focus: async () => undefined, postMessage: () => posted.push("to sign-in") };
  const withApp = await serviceWorker([signIn, app]);
  await withApp.click("approve");
  expect(posted).toEqual([{ type: "open", url: "https://hub.test/?n=7&task=1&for=maya&decide=approve#/c/g_ops" }]);
  expect(withApp.opened).toEqual([]);

  const onlySignIn = await serviceWorker([signIn]);
  await onlySignIn.click("deny");
  expect(onlySignIn.opened).toEqual(["https://hub.test/?n=7&task=1&for=maya&decide=deny#/c/g_ops"]);
  expect(posted).toHaveLength(1);
  expect([...withApp.fetched, ...onlySignIn.fetched]).toEqual([]);
});

test("a window that may not come to the front still goes to the message", async () => {
  const posted: unknown[] = [];
  const refused = await serviceWorker([
    { url: "https://hub.test/#/c/g_other", focus: () => Promise.reject(new Error("not allowed")), postMessage: (data) => void posted.push(data) },
  ]);
  await refused.click("", "/?n=9#/c/g_ops");
  expect(posted).toEqual([{ type: "open", url: "https://hub.test/?n=9#/c/g_ops" }]);
});

const never = () => new Promise<never>(() => {});

test("a button whose approval does not come up (no answer in time, refused, or no window) brings it back as a notification", async () => {
  for (const [how, openWindow] of [
    ["never settles", never],
    ["rejected", async () => Promise.reject(new Error("blocked"))],
    ["resolved null", async () => null],
  ] as const) {
    const sw = await serviceWorker([], openWindow);
    await sw.click("approve");
    expect([how, sw.shown]).toEqual([
      how,
      [
        {
          title: "@ink · @@ops",
          options: expect.objectContaining({
            body: "Tap to open approval #7 with ✓ Approve ready.",
            tag: "g_ops",
            data: { url: "https://hub.test/?n=7&task=1&for=maya&decide=approve#/c/g_ops", tapAgain: true },
          }),
          closed: false,
        },
      ],
    ]);
    expect(sw.fetched).toEqual([]);
  }
}, 15_000);

test("a page whose focus fails also brings it back; Deny…'s notification, tapped, opens it with Deny ready and sends nothing", async () => {
  const gone: Win = { url: "https://hub.test/#/c/g_other", focus: async () => Promise.reject(new Error("gone")), postMessage: () => undefined };
  const sw = await serviceWorker([gone]);
  await sw.click("deny");
  expect(sw.shown.map((n) => [n.options.body, n.options.data])).toEqual([
    ["Tap to open approval #7 with ✕ Deny ready.", { url: "https://hub.test/?n=7&task=1&for=maya&decide=deny#/c/g_ops", tapAgain: true }],
  ]);
  // Its tap, with no window open: opened as it says, nothing sent.
  const tapped = await serviceWorker([]);
  await tapped.click("", sw.shown[0]!.options.data.url);
  expect(tapped.opened).toEqual(["https://hub.test/?n=7&task=1&for=maya&decide=deny#/c/g_ops"]);
  expect([...sw.fetched, ...tapped.fetched]).toEqual([]);
});

test("a tap on a notification itself is tried once: nothing comes back however it ends; a button in time gets nothing", async () => {
  for (const openWindow of [never, async () => Promise.reject(new Error("blocked")), async () => null]) {
    const sw = await serviceWorker([], openWindow);
    const clicked = sw.click("");
    await Promise.race([clicked, Bun.sleep(3500)]);
    expect(sw.shown).toEqual([]);
  }
  const quick = await serviceWorker([]);
  await quick.click("approve");
  expect(quick.shown).toEqual([]);
}, 20_000);
