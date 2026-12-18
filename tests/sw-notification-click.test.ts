// sw.js on a notification's tap (Ümit #33337, Codex #33413, #33418): Approve… and Deny… only add the choice to the
// address of the conversations page they open; the body opens it as it is; nothing is ever sent to the Hub.
import { expect, test } from "bun:test";
import path from "node:path";

type Handler = (event: unknown) => void;
type Win = { url: string; focus: () => Promise<void>; postMessage: (data: unknown) => void };

/** sw.js run against a stand-in `self`, with the windows `windows` open. */
async function serviceWorker(windows: Win[]) {
  const handlers: Record<string, Handler> = {};
  const opened: string[] = [];
  const fetched: string[] = [];
  const self = {
    location: { origin: "https://hub.test" },
    addEventListener: (type: string, handler: Handler) => (handlers[type] = handler),
    skipWaiting: () => undefined,
    registration: { showNotification: async () => undefined },
    clients: { claim: async () => undefined, matchAll: async () => windows, openWindow: async (url: string) => void opened.push(url) },
  };
  const source = await Bun.file(path.join(import.meta.dir, "../packages/server/ui/sw.js")).text();
  new Function("self", "fetch", source)(self, (url: string) => {
    fetched.push(url);
    return Promise.reject(new Error("no fetch from a tap"));
  });
  const click = async (action: string) => {
    const waits: Promise<unknown>[] = [];
    handlers.notificationclick!({
      action,
      notification: { data: { url: "/?n=7&task=1&for=maya#/c/g_ops" }, close: () => undefined },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    await Promise.all(waits);
  };
  return { click, opened, fetched };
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
