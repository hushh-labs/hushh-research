import { describe, expect, it } from "vitest";

import {
  resolveBottomNavActiveKey,
  resolveBottomNavContextKey,
  resolveBottomNavigationScope,
  resolveBottomNavHref,
  resolveBottomNavOptionKeys,
  resolveBottomNavSpecialistOptionKeys,
  resolveInvestorActiveNav,
  resolveInvestorNavSlot,
  resolveOneActiveNav,
  resolveRiaActiveNav,
  resolveRiaNavSlot,
} from "@/lib/navigation/app-bottom-nav";
import { ROUTES } from "@/lib/navigation/routes";

describe("app bottom navigation", () => {
  it("uses One navigation for root and shared agent routes", () => {
    expect(resolveBottomNavigationScope("/", "investor")).toBe("one");
    expect(resolveBottomNavigationScope("/one/location", "investor")).toBe(
      "one",
    );
    expect(
      resolveBottomNavigationScope("/one/connected-systems", "investor"),
    ).toBe("one");
    expect(resolveBottomNavigationScope(ROUTES.CONSENTS, "ria")).toBe("one");
    expect(resolveBottomNavigationScope("/agent", "ria")).toBe("one");
    expect(resolveBottomNavigationScope(ROUTES.MARKETPLACE, "investor")).toBe(
      "one",
    );
    expect(resolveBottomNavigationScope(ROUTES.PROFILE, "investor")).toBe(
      "one",
    );
    expect(resolveBottomNavigationScope("/kaizen", "investor")).toBe("one");
    expect(resolveBottomNavigationScope("/marketplace-old", "ria")).toBe("one");
  });

  it("keeps investor and RIA route families scoped to their workspace routes", () => {
    expect(resolveBottomNavigationScope(ROUTES.KAI_HOME, "investor")).toBe(
      "investor",
    );
    expect(resolveBottomNavigationScope(ROUTES.RIA_HOME, "ria")).toBe("ria");
  });

  it("preserves the last agent-family scope on common Connect and Profile routes", () => {
    expect(
      resolveBottomNavigationScope(ROUTES.PROFILE, "investor", {
        lastAgentNavScope: "investor",
      }),
    ).toBe("investor");
    expect(
      resolveBottomNavigationScope(ROUTES.MARKETPLACE, "investor", {
        lastAgentNavScope: "investor",
      }),
    ).toBe("investor");
    expect(
      resolveBottomNavigationScope(ROUTES.PROFILE, "ria", {
        lastAgentNavScope: "ria",
      }),
    ).toBe("ria");
  });

  it("uses the active One agent app as the first tab on One subroutes", () => {
    expect(resolveOneActiveNav("/")).toBe("chat");
    expect(resolveOneActiveNav(ROUTES.ONE_MESSAGES)).toBe("dashboard");
    expect(resolveOneActiveNav(ROUTES.ONE_HOME)).toBe("dashboard");
    expect(resolveOneActiveNav(ROUTES.GMAIL)).toBe("gmail");
    expect(resolveOneActiveNav(ROUTES.ONE_KYC)).toBe("email");
    expect(resolveOneActiveNav(ROUTES.ONE_LOCATION)).toBe("location");
    expect(resolveOneActiveNav(`${ROUTES.CONSENTS}?tab=active`)).toBe(
      "guardian",
    );
    expect(resolveOneActiveNav(ROUTES.PKM)).toBe("pkm");
    expect(resolveOneActiveNav(ROUTES.PKM_LOCATION)).toBe("pkm");
    expect(resolveOneActiveNav(`${ROUTES.PKM_LOCATION_DETAIL}?memory=0123456789abcdef`)).toBe("pkm");
    expect(resolveOneActiveNav(ROUTES.ONE_MARKETPLACE)).toBe("marketplace");
    expect(resolveOneActiveNav(ROUTES.CONNECTED_SYSTEMS)).toBe("connected");
    expect(resolveOneActiveNav(ROUTES.ONE_FEED)).toBe("feed");
    // Global destinations keep their own fixed tab; Profile belongs to One
    // because Profile is not a persistent bottom-bar option.
    expect(resolveOneActiveNav(ROUTES.HOME)).toBe("chat");
    expect(resolveOneActiveNav(ROUTES.PROFILE)).toBe("profile");
    expect(resolveOneActiveNav(ROUTES.PROFILE_RECEIPTS)).toBe("profile");
    expect(resolveOneActiveNav(ROUTES.MARKETPLACE)).toBe("connect");
  });

  it("keeps global destinations out of contextual route-family slots", () => {
    expect(resolveBottomNavHref("dashboard", "one")).toBe(ROUTES.ONE_HOME);
    expect(resolveBottomNavHref("dashboard", "investor")).toBe(ROUTES.ONE_HOME);
    expect(resolveBottomNavHref("dashboard", "ria")).toBe(ROUTES.ONE_HOME);
    expect(resolveBottomNavHref("chat", "one")).toBe(ROUTES.HOME);
    expect(resolveBottomNavHref("chat", "investor")).toBe(ROUTES.HOME);
    expect(resolveBottomNavHref("chat", "ria")).toBe(ROUTES.HOME);
    // General Profile is shared across scopes; advisor management keeps its own RIA route.
    expect(resolveBottomNavHref("profile", "ria")).toBe(ROUTES.PROFILE);
    expect(resolveBottomNavHref("profile", "one")).toBe(ROUTES.PROFILE);
    expect(resolveBottomNavHref("profile", "investor")).toBe(ROUTES.PROFILE);
  });

  it("highlights the Profile tab on general Profile routes in RIA scope", () => {
    expect(resolveRiaActiveNav(ROUTES.PROFILE)).toBe("profile");
    // RIA home stays on its own tab.
    expect(resolveRiaActiveNav(ROUTES.RIA_HOME)).toBe("ria-home");
  });

  it("keeps the primary navigation stable across route families", () => {
    for (const [pathname, scope] of [
      [ROUTES.CONNECTED_SYSTEMS, "one"],
      [ROUTES.KAI_ANALYSIS, "investor"],
      [ROUTES.RIA_PICKS, "ria"],
    ] as const) {
      expect(resolveBottomNavOptionKeys(pathname, scope)).toEqual([
        "chat",
        "dashboard",
        "connect",
        "feed",
      ]);
    }
  });

  it("keeps specialist workspace groups out of the bottom navigation", () => {
    expect(resolveBottomNavSpecialistOptionKeys("one")).toEqual([]);
    expect(resolveBottomNavSpecialistOptionKeys("investor")).toEqual([]);
    expect(resolveBottomNavSpecialistOptionKeys("ria")).toEqual([]);
  });

  it("maps One context nav actions to the intended routes", () => {
    expect(resolveBottomNavHref("finance", "one")).toBe(ROUTES.KAI_HOME);
    expect(resolveBottomNavHref("connect", "one")).toBe(ROUTES.CONNECT);
    expect(resolveBottomNavHref("gmail", "one")).toBe(ROUTES.GMAIL);
    expect(resolveBottomNavHref("email", "one")).toBe(ROUTES.ONE_KYC);
    expect(resolveBottomNavHref("location", "one")).toBe(ROUTES.ONE_LOCATION);
    expect(resolveBottomNavHref("guardian", "one")).toBe(
      "/one/consent?tab=pending",
    );
    expect(resolveBottomNavHref("guardian", "ria")).toBe(
      "/one/consent?tab=pending&actor=ria&view=outgoing",
    );
    expect(resolveBottomNavHref("pkm", "one")).toBe(ROUTES.PKM);
    expect(resolveBottomNavHref("marketplace", "one")).toBe(
      ROUTES.ONE_MARKETPLACE,
    );
    expect(resolveBottomNavHref("connected", "one")).toBe(
      ROUTES.CONNECTED_SYSTEMS,
    );
    expect(resolveBottomNavHref("feed", "one")).toBe(ROUTES.ONE_FEED);
  });

  it("keeps legacy workspace-slot resolution separate from primary navigation", () => {
    expect(resolveInvestorActiveNav(ROUTES.KAI_HOME)).toBe("finance");
    expect(resolveInvestorNavSlot(ROUTES.KAI_HOME)).toBe("finance");

    expect(resolveRiaActiveNav(ROUTES.RIA_HOME)).toBe("ria-home");
    expect(resolveRiaNavSlot(ROUTES.RIA_HOME)).toBe("ria-home");
    expect(resolveRiaNavSlot(ROUTES.RIA_PROFILE)).toBe("ria-home");
  });

  it("selects the active workspace destination", () => {
    expect(resolveBottomNavActiveKey(ROUTES.HOME, "one")).toBe("chat");
    expect(resolveBottomNavActiveKey(ROUTES.ONE_MESSAGES, "one")).toBe(
      "dashboard",
    );
    expect(resolveBottomNavActiveKey(ROUTES.ONE_HOME, "one")).toBe("dashboard");
    expect(resolveInvestorActiveNav(ROUTES.HOME)).toBe("chat");
    expect(resolveRiaActiveNav(ROUTES.HOME)).toBe("chat");
    expect(resolveBottomNavActiveKey(ROUTES.KAI_ANALYSIS, "investor")).toBe(
      "dashboard",
    );
    expect(resolveBottomNavActiveKey(ROUTES.RIA_CLIENTS, "ria")).toBe(
      "dashboard",
    );
    expect(resolveBottomNavActiveKey(ROUTES.PROFILE, "ria")).toBe("dashboard");
    expect(resolveBottomNavActiveKey(ROUTES.GMAIL, "one")).toBe("gmail");
    expect(resolveBottomNavActiveKey(ROUTES.ONE_KYC, "one")).toBe("dashboard");
    expect(resolveBottomNavContextKey(ROUTES.CONNECTED_SYSTEMS, "one")).toBe(
      "connected",
    );
    expect(resolveBottomNavContextKey(ROUTES.KAI_HOME, "investor")).toBe(
      "finance",
    );
    expect(resolveBottomNavContextKey(ROUTES.RIA_HOME, "ria")).toBe("ria-home");
    expect(resolveBottomNavActiveKey(ROUTES.ONE_FEED, "one")).toBe("feed");
    expect(resolveBottomNavActiveKey("/people/person-123", "one")).toBe(
      "connect",
    );
    expect(resolveBottomNavActiveKey("/people/person-123", "investor")).toBe(
      "connect",
    );
    expect(resolveOneActiveNav("/people/person-123")).toBe("connect");
  });
});
