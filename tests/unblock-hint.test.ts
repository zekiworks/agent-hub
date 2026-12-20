// The blocked-notifications hint names the right browser's steps (Ümit #36369). Edge, Android Chrome and Safari user
// agents all contain "Chrome/" or "Safari/" of another browser, so the order of the checks is what this pins.
import { expect, test } from "bun:test";
import { unblockHint } from "../packages/server/ui/unblock";

const UA = {
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.4402.72",
  chrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  android: "Mozilla/5.0 (Linux; Android 15; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
  edgeIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/159.0 Mobile/15E148 Safari/605.1.15",
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
};

test("each browser gets its own place to allow notifications", () => {
  const where = (ua: string) => unblockHint(ua, "come back.");
  expect(where(UA.edge)).toContain("In Edge: click the lock icon");
  expect(where(UA.chrome)).toContain("In Chrome: click the icon left of the address → Site settings");
  expect(where(UA.android)).toContain("In Chrome: tap the icon left of the address → Permissions");
  expect(where(UA.iphone)).toContain("On the iPhone: Settings → Notifications → Agent Hub");
  expect(where(UA.edgeIphone)).toContain("On the iPhone:");
  expect(where(UA.safari)).toContain("In Safari: Settings → Websites → Notifications");
  expect(where(UA.firefox)).toContain("In Firefox:");
  expect(where("curl/8.5")).toContain("Allow them in this browser's settings for this site.");
  expect(where(UA.edge)).toEndWith("Then come back.");
});
