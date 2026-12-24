// Agent Hub's service worker (Ümit #13927, #13934): shows the bus's Web Push notifications while the website is closed,
// as a banner on the iPhone (Home Screen app) or a desktop notification, and opens the conversation on a tap.
// Plain JavaScript, served as is from the site's root so its scope is the whole site.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  /** @type {{title?: string, body?: string, url?: string, tag?: string, actions?: Array<{action: string, title: string}>}} */
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  // "… is calling you" from before this one: that call no longer rings, or this is its next word (Can #40093).
  event.waitUntil(
    self.registration.getNotifications().then((shown) => {
      for (const old of shown) if (old.tag.startsWith("call-") && old.tag !== data.tag) old.close();
    })
  );
  const show = () =>
    self.registration.showNotification(data.title || "Agent Hub", {
      body: data.body || "",
      tag: data.tag || "agent-hub",
      renotify: true,
      icon: "/logo-180.png?v=2",
      badge: "/logo-64.png?v=2",
      data: { url: data.url || "/" },
      // An open approval's Approve… and Deny… (Ümit #33337): each only opens it with that choice ready (below).
      ...(Array.isArray(data.actions) ? { actions: data.actions } : {}),
    });
  // Always shown: iPhones stop delivering to a site whose pushes show nothing. But for a call the page in front of this
  // very device already asks about, in Chrome, which allows it.
  const asked = data.tag?.startsWith("call-") && self.navigator.userAgent.includes("Chrome/");
  event.waitUntil(
    asked ? self.clients.matchAll({ type: "window" }).then((pages) => (pages.some((page) => page.focused) ? undefined : show())) : show()
  );
});

/**
 * How long Approve… or Deny… may take to bring up the approval before it comes back as a notification to tap. Android
 * blocks a browser with no window open from opening one for a notification's button (a background activity launch:
 * Android 15 with Chrome 124 logs "Background activity launch blocked!" and openWindow never settles), while a tap on
 * a notification itself is let through.
 */
const OPEN_WAIT_MS = 3000;

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin);
  // Approve… or Deny…: the approval opens with that choice ready, to confirm there (Codex #33413: the notification
  // alone decides nothing).
  const choice = event.action === "approve" || event.action === "deny" ? event.action : undefined;
  if (choice) target.searchParams.set("decide", choice);
  const url = target.href;
  /** Brings up the approval: the open conversations page gets it, else a new window. Resolves whether it did. */
  const bringUp = async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // The conversations page, which acts on "open"; not the sign-in page or a file (Codex #33403): else a new one.
    const open = windows.find((w) => {
      const at = new URL(w.url);
      return at.origin === self.location.origin && at.pathname === "/";
    });
    if (open) {
      await open.focus();
      open.postMessage({ type: "open", url });
      return true;
    }
    return (await self.clients.openWindow(url)) !== null;
  };
  event.waitUntil(
    (async () => {
      // A tap on a notification itself: once, whatever comes of it (no notification answers it).
      if (!choice) return void (await bringUp().catch(() => false));
      const late = new Promise((resolve) => setTimeout(() => resolve(false), OPEN_WAIT_MS));
      if (await Promise.race([bringUp().catch(() => false), late])) return;
      // Nothing came up (refused, or no answer in time): the same approval as a notification, whose tap opens it with
      // the choice kept (Codex #33506). The page closes it when that approval opens after all (push.ts).
      const seq = target.searchParams.get("n");
      await self.registration.showNotification(event.notification.title || "Agent Hub", {
        body: `Tap to open approval #${seq} with ${choice === "approve" ? "✓ Approve" : "✕ Deny"} ready.`,
        tag: event.notification.tag || "agent-hub",
        renotify: true,
        icon: "/logo-180.png?v=2",
        badge: "/logo-64.png?v=2",
        data: { url, tapAgain: true },
      });
    })()
  );
});
