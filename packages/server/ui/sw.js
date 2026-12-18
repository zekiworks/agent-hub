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
  // Always shown: iPhones stop delivering to a site whose pushes show nothing.
  event.waitUntil(
    self.registration.showNotification(data.title || "Agent Hub", {
      body: data.body || "",
      tag: data.tag || "agent-hub",
      renotify: true,
      icon: "/logo-180.png?v=2",
      badge: "/logo-64.png?v=2",
      data: { url: data.url || "/" },
      // An open approval's Approve… and Deny… (Ümit #33337): each only opens it with that choice ready (below).
      ...(Array.isArray(data.actions) ? { actions: data.actions } : {}),
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin);
  // Approve… or Deny…: the approval opens with that choice ready, to confirm there (Codex #33413: the notification
  // alone decides nothing).
  if (event.action === "approve" || event.action === "deny") target.searchParams.set("decide", event.action);
  const url = target.href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // The conversations page, which acts on "open"; not the sign-in page or a file (Codex #33403): else a new one.
      const open = windows.find((w) => {
        const at = new URL(w.url);
        return at.origin === self.location.origin && at.pathname === "/";
      });
      if (open) {
        await open.focus();
        open.postMessage({ type: "open", url });
        return;
      }
      await self.clients.openWindow(url);
    })()
  );
});
