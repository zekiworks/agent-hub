// What to click when the browser blocks the Hub's notifications (Ümit #36369): Edge on Windows blocked them without ever
// asking, and a page cannot reopen the question itself, so the hint names the place in this browser. No imports: the
// browser is read from the user agent passed in.

/** One line saying where to allow notifications for this site in the browser `ua` names, ending with what to do next. */
export function unblockHint(ua: string, then: string): string {
  const where =
    /iPhone|iPad|iPod/.test(ua)
      ? "On the iPhone: Settings → Notifications → Agent Hub → Allow Notifications."
      : /Edg\//.test(ua)
        ? "In Edge: click the lock icon left of the address → Permissions for this site → Notifications → Allow."
        : /Firefox\//.test(ua)
          ? "In Firefox: click the icon left of the address and clear Blocked next to Send Notifications."
          : /Android/.test(ua) && /Chrome\//.test(ua)
            ? "In Chrome: tap the icon left of the address → Permissions → Notifications → Allow."
            : /Chrome\//.test(ua)
              ? "In Chrome: click the icon left of the address → Site settings → Notifications → Allow."
              : /Safari\//.test(ua)
                ? "In Safari: Settings → Websites → Notifications → Agent Hub → Allow."
                : "Allow them in this browser's settings for this site.";
  return `Notifications are blocked for this site. ${where} Then ${then}`;
}
