import { describe, expect, it } from "vitest";
import { browserSignInLinks, detectInAppBrowser, referralFromFragment } from "@/lib/auth/in-app-browser";

const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A.240505.004; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/125.0.6422.147 Mobile Safari/537.36";

describe("embedded mobile sign-in", () => {
  it.each([
    [iphone, "Instagram 332.0.0.11.90 (iPhone15,3; iOS 17_5; en_US)", "ios"],
    [android, "Instagram 319.0.0.43.110 Android (34/14; 420dpi; 1080x2400)", "android"],
    [iphone, "[FBAN/FBIOS;FBAV/464.0.0.43.87;FBDV/iPhone15,3]", "ios"],
    [android, "[FB_IAB/FB4A;FBAV/465.0.0.45.83;]", "android"],
    [android, "[FBAV/450.0.0.1]", "android"],
    [iphone, "TikTok 34.3.0", "ios"],
    [android, "BytedanceWebview/d8a21ab JsSdk/1.0", "android"],
    [iphone, "musical_ly_35.1.0", "ios"],
    [android, "LinkedInApp/4.1.950", "android"],
    [iphone, "Line/14.6.1", "ios"],
    [iphone, "Twitter for iPhone", "ios"],
    [android, "X/10.40.0-release.0", "android"],
    [iphone, "Snapchat/12.88.0.40", "ios"],
  ])("handles %s %s only on web", (base, host, platform) => {
    const ua = base + " " + host;
    expect(detectInAppBrowser(ua, false)).toBe(platform);
    expect(detectInAppBrowser(ua, true)).toBeNull();
  });

  it.each([
    iphone,
    android,
    iphone + " Safari/604.1",
    iphone + " CriOS/127.0.6533.56 Mobile/15E148 Safari/604.1",
    android.replace("; wv", "").replace("Version/4.0 ", ""),
    iphone + " Capacitor/7.0 Instagram 332",
    android + " Capacitor TikTok",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    "Mozilla/5.0 (compatible; Twitterbot/1.0)",
  ])("leaves standalone browsers and generic webviews alone: %s", (ua) => {
    expect(detectInAppBrowser(ua, false)).toBeNull();
  });
});

describe("browser handoff", () => {
  const origin = "https://one.example";
  const id = "896515a9-4daf-4355-87c7-b3c1a4d15689";

  it("preserves the referral landing in the browser and clipboard links", () => {
    const { url, external } = browserSignInLinks("android", origin, "/one", id);
    expect(url).toBe(origin + "/login?redirect=%2Fone#referral=" + id);
    expect(referralFromFragment(new URL(url).hash)).toBe(id);
    expect(external).toBe("intent://one.example/login?redirect=%2Fone#referral=" + id +
      "#Intent;scheme=https;package=com.android.chrome;end");
    expect(browserSignInLinks("ios", origin, "/one", id).external).toBe("x-safari-" + url);
  });

  it("keeps nested routes intact without letting them set intent fields or carry unrelated referrals", () => {
    const target = "/one/files?tab=shared&from=%2Fone#Intent;package=other;end";
    const links = browserSignInLinks("android", origin, target, id);
    expect(new URL(links.url).searchParams.get("redirect")).toBe(target);
    expect(links.external.match(/#Intent;/g)).toHaveLength(1);
    expect(links.url).not.toContain(id);
  });

  it("drops unsafe redirects and malformed attribution", () => {
    expect(browserSignInLinks("ios", origin, "//other.example", id).url).toBe(origin + "/login");
    expect(browserSignInLinks("ios", origin, "/one", "bad").url).toBe(origin + "/login?redirect=%2Fone");
    expect(referralFromFragment("#referral=" + id + "&more")).toBeNull();
  });
});
