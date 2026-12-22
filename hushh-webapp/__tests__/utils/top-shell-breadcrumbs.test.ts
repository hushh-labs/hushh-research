import { describe, expect, it } from "vitest";
import { ROUTES } from "@/lib/navigation/routes";

import {
  resolveTopShellBreadcrumb,
  resolveTopShellTitleSlot,
  showsTopShellBackArrow,
  visibleTopShellBreadcrumbItems,
} from "@/lib/navigation/top-shell-breadcrumbs";

describe("top shell breadcrumbs", () => {
  it.each(["market", "portfolio", "analysis"])("shows the compact Finance title on the %s tab", (tab) => {
    const config = resolveTopShellBreadcrumb("/one/finance", new URLSearchParams({ tab }));
    expect(config?.suppressFallbackTitle).toBe(true);
    expect(visibleTopShellBreadcrumbItems(config?.items ?? [])).toEqual([{ label: "Finance" }]);
  });

  it.each(["/one/setup/finance", "/one/setup/kai"])("keeps re-entry chrome stable through %s", (path) => {
    for (const setupDismissed of [false, true]) {
      const config = resolveTopShellBreadcrumb(path, new URLSearchParams("from=/one"), { setupDismissed });
      expect(config?.backHref).toBe("/one");
      expect(config?.suppressFallbackTitle).toBe(true);
      expect(config?.items).toEqual([]);
    }
  });

  it("shows only the immediate parent and current page in deep trails", () => {
    expect(
      visibleTopShellBreadcrumbItems([
        { label: "Profile", href: "/one/profile" },
        { label: "Security", href: "/one/profile/security" },
        { label: "Vault methods" },
      ]),
    ).toEqual([
      { label: "Security", href: "/one/profile/security" },
      { label: "Vault methods" },
    ]);

    expect(
      visibleTopShellBreadcrumbItems([
        { label: "Dashboard", href: "/one" },
        { label: "Location", href: "/one/location" },
        { label: "Settings" },
      ]),
    ).toEqual([
      { label: "Location", href: "/one/location" },
      { label: "Settings" },
    ]);
  });

  it("returns a query-selected saved analysis to its Stocks workspace", () => {
    expect(
      resolveTopShellBreadcrumb(
        "/one/finance",
        new URLSearchParams(
          "tab=analysis&analysis_id=run%3Adebate_123&ticker=NVDA",
        ),
      ),
    ).toEqual({
      backHref: "/one/finance?tab=analysis",
      width: "content",
      align: "center",
      items: [
        { label: "Finance", href: "/one/finance?tab=market" },
        { label: "Stocks", href: "/one/finance?tab=analysis" },
        { label: "NVDA analysis" },
      ],
    });
  });

  it("returns every welcome workspace tab to the public root", () => {
    const research = new URLSearchParams("tab=research");
    const blog = new URLSearchParams("tab=blog");
    const developers = new URLSearchParams("tab=developers");

    expect(resolveTopShellBreadcrumb("/welcome", research)).toMatchObject({
      hideBack: false,
      backHref: "/",
    });
    expect(resolveTopShellBreadcrumb("/welcome", blog)).toMatchObject({
      hideBack: false,
      backHref: "/",
    });
    expect(resolveTopShellBreadcrumb("/welcome", developers)).toMatchObject({
      hideBack: false,
      backHref: "/",
    });
  });

  it("titles the Connect root in the top bar, the same way Feed is", () => {
    const expected = {
      backHref: "/one",
      width: "agent",
      align: "center",
      hideBack: false,
      items: [{ label: "Dashboard", href: "/one" }, { label: "Connect" }],
    };
    expect(resolveTopShellBreadcrumb("/one/connect")).toEqual(expected);
    expect(
      visibleTopShellBreadcrumbItems(expected.items).map((item) => item.label),
    ).toEqual(["Connect"]);
  });

  it("uses focused Connect Circle titles with a back label to Circles", () => {
    expect(
      resolveTopShellBreadcrumb(
        "/one/connect",
        new URLSearchParams("tab=circles&action=create-circle"),
      ),
    ).toEqual({
      backHref: "/one/connect?tab=circles",
      backLabel: "Back to Circles",
      width: "agent",
      align: "center",
      hideBack: false,
      items: [{ label: "Create a Circle" }],
    });

    expect(
      resolveTopShellBreadcrumb(
        "/one/connect",
        new URLSearchParams("tab=circles&action=join-circle"),
      ),
    ).toEqual({
      backHref: "/one/connect?tab=circles",
      backLabel: "Back to Circles",
      width: "agent",
      align: "center",
      hideBack: false,
      items: [{ label: "Join a Circle" }],
    });
  });

  it("uses the shared top-left back affordance for Calendar", () => {
    expect(resolveTopShellBreadcrumb("/one/calendar")).toEqual({
      backHref: "/one",
      width: "agent",
      align: "center",
      items: [{ label: "Dashboard", href: "/one" }, { label: "Calendar" }],
    });
  });

  it("returns a query-selected CRM detail to the static connected-systems workspace", () => {
    expect(
      resolveTopShellBreadcrumb(
        "/one/connected-systems",
        new URLSearchParams("system=customer-crm"),
      ),
    ).toEqual({
      backHref: "/one/connected-systems",
      width: "profile",
      align: "center",
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Connected Systems", href: "/one/connected-systems" },
        { label: "CRM" },
      ],
    });
  });

  it("uses a loaded CRM registry label for a connected-system detail", () => {
    expect(
      resolveTopShellBreadcrumb("/one/connected-systems/crm_002", undefined, {
        connectedSystemLabel: "Chase",
      }),
    ).toMatchObject({
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Connected Systems", href: "/one/connected-systems" },
        { label: "Chase" },
      ],
    });
  });

  it("returns the One-owned consent workspace to One by default", () => {
    expect(resolveTopShellBreadcrumb("/one/consent")).toEqual({
      backHref: "/one",
      width: "agent",
      align: "center",
      items: [{ label: "Dashboard", href: "/one" }, { label: "Consent Center" }],
    });
  });

  it("preserves a safe internal from param for consent back navigation", () => {
    const params = new URLSearchParams();
    params.set("from", "/one/finance/analysis?tab=history");

    expect(resolveTopShellBreadcrumb("/one/consent", params)).toEqual({
      backHref: "/one/finance/analysis?tab=history",
      width: "agent",
      align: "center",
      items: [{ label: "Dashboard", href: "/one" }, { label: "Consent Center" }],
    });
  });

  it("gives Wallet a single current crumb beside the shared Back control", () => {
    expect(resolveTopShellBreadcrumb("/one/wallet")).toEqual({
      backHref: "/one",
      width: "agent",
      align: "center",
      suppressFallbackTitle: true,
      items: [{ label: "Dashboard", href: "/one" }, { label: "Wallet" }],
    });
  });

  it("uses sanitized from params for Kai setup wizard back navigation", () => {
    const params = new URLSearchParams();
    params.set("from", "/one?mode=finance");

    expect(resolveTopShellBreadcrumb("/one/setup/kai", params)).toEqual({
      backHref: "/one?mode=finance",
      width: "content",
      align: "center",
      // Back is now always available on the wizard so the user is never trapped
      // on the questionnaire; re-entry honors the `from` origin.
      hideBack: false,
      suppressFallbackTitle: true,
      items: [],
    });

    // Bare entry (no `from`) still shows back, falling to the setup hub rather
    // than bypassing the gate to /one.
    expect(resolveTopShellBreadcrumb("/one/setup/kai")).toEqual({
      backHref: "/one/setup",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Setup", href: "/one/setup" },
      ],
    });

    const unsafeParams = new URLSearchParams();
    unsafeParams.set("from", "//evil.example/path");

    expect(
      resolveTopShellBreadcrumb("/one/setup/kai", unsafeParams)?.backHref,
    ).toBe("/one/setup");
  });

  it("retraces the Kai finance workspace back to the setup hub (?from=/one/setup)", () => {
    // Finishing finance setup can land the user in the Kai dashboard. When the
    // origin is the setup hub, back must return there so they can continue
    // onboarding the other capabilities instead of being dropped at One home.
    const fromSetup = new URLSearchParams();
    fromSetup.set("from", "/one/setup");
    expect(resolveTopShellBreadcrumb("/one/finance", fromSetup)).toEqual({
      backHref: "/one/setup",
      width: "agent",
      align: "center",
      suppressFallbackTitle: true,
      items: [{ label: "Finance" }],
    });

    // No origin → Kai home still falls back to One home (unchanged behavior).
    expect(resolveTopShellBreadcrumb("/one/finance")).toEqual({
      backHref: "/one",
      width: "agent",
      align: "center",
      suppressFallbackTitle: true,
      items: [{ label: "Finance" }],
    });

    // Unsafe origins are rejected → One home fallback.
    const unsafe = new URLSearchParams();
    unsafe.set("from", "//evil.example/path");
    expect(resolveTopShellBreadcrumb("/one/finance", unsafe)?.backHref).toBe(
      "/one",
    );
  });

  it("routes agent back-nav to One home once onboarding is dismissed", () => {
    const fromSetup = new URLSearchParams();
    fromSetup.set("from", "/one/setup");

    // First onboarding (not dismissed): retrace into the hub is preserved.
    expect(resolveTopShellBreadcrumb("/one/finance", fromSetup)?.backHref).toBe(
      "/one/setup",
    );

    // Dismissed: an agent surface never retraces into setup, even with a stale
    // ?from=/one/setup marker — this is the "back from every sub-agent → setup"
    // regression.
    expect(
      resolveTopShellBreadcrumb("/one/finance", fromSetup, { setupDismissed: true })
        ?.backHref,
    ).toBe("/one");

    // Setup-internal pages keep their retrace to the hub (deliberate entries
    // like Connections stay reachable and go back to the hub).
    expect(
      resolveTopShellBreadcrumb("/one/setup/connections", undefined, {
        setupDismissed: true,
      })?.backHref,
    ).toBe("/one/setup");

    // A non-setup ?from origin is unaffected by the dismissal rewrite.
    const fromGmail = new URLSearchParams();
    fromGmail.set("from", "/one/gmail");
    expect(
      resolveTopShellBreadcrumb("/one/finance", fromGmail, { setupDismissed: true })
        ?.backHref,
    ).toBe("/one/gmail");
  });

  it("returns every base Finance tab to One", () => {
    for (const tab of ["market", "portfolio", "analysis"]) {
      const params = new URLSearchParams();
      params.set("tab", tab);
      expect(resolveTopShellBreadcrumb("/one/finance", params)?.backHref).toBe(
        "/one",
      );
    }
  });

  it("keeps the setup hub forward-only after phone verification", () => {
    expect(resolveTopShellBreadcrumb("/one/setup")).toEqual({
      backHref: "/",
      width: "agent",
      align: "center",
      hideBack: true,
      items: [],
    });

    expect(resolveTopShellBreadcrumb("/one/setup/")).toEqual({
      backHref: "/",
      width: "agent",
      align: "center",
      hideBack: true,
      items: [],
    });

    const fromDashboard = new URLSearchParams();
    fromDashboard.set("return_to", "/one");
    expect(
      resolveTopShellBreadcrumb("/one/setup", fromDashboard)?.backHref,
    ).toBe("/one");
  });

  it("shows shared top-left back navigation for the RIA claim flow", () => {
    expect(resolveTopShellBreadcrumb("/ria/claim")).toEqual({
      backHref: "/ria/onboarding",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Advisor", href: "/ria/onboarding" },
        { label: "Claim profile" },
      ],
    });

    const returnToSetup = new URLSearchParams();
    returnToSetup.set("return_to", "/one/setup");

    expect(resolveTopShellBreadcrumb("/ria/claim", returnToSetup)).toEqual({
      backHref: "/one/setup",
      width: "content",
      align: "center",
      hideBack: false,
      items: [{ label: "Advisor", href: "/one/setup" }, { label: "Claim profile" }],
    });
  });

  it("keeps the first-run setup hub as the Finance parent", () => {
    expect(resolveTopShellBreadcrumb("/one/setup/finance")?.backHref).toBe("/one/setup");

    expect(resolveTopShellBreadcrumb("/one/setup/connected-systems")).toEqual({
      backHref: "/one/setup",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Setup", href: "/one/setup" },
        {
          label:
            process.env.NEXT_PUBLIC_HUSHH_LOCAL_CRM_ENABLED === "true"
              ? "CRM"
              : "Connected Systems",
        },
      ],
    });

    expect(resolveTopShellBreadcrumb("/one/setup/finance/")?.backHref).toBe("/one/setup");
  });

  it("returns completed Finance re-entry to One, not the obsolete setup hub", () => {
    const completed = { setupDismissed: true };
    expect(resolveTopShellBreadcrumb("/one/setup/finance", undefined, completed)).toMatchObject({
      backHref: "/one",
      suppressFallbackTitle: true,
      items: [],
    });
    expect(resolveTopShellBreadcrumb(
      "/one/setup/finance", new URLSearchParams("from=/one/setup"), completed,
    )?.backHref).toBe("/one");
    expect(resolveTopShellBreadcrumb(
      "/one/setup/finance", new URLSearchParams("from=/profile"), completed,
    )?.backHref).toBe("/profile");
    // One's tile carries an explicit origin, so no cached completion hint is required.
    expect(resolveTopShellBreadcrumb(
      "/one/setup/finance", new URLSearchParams("from=/one"),
    )?.backHref).toBe("/one");
  });

  it("retraces a capability setup step to the internal origin that opened it", () => {
    const fromDashboard = new URLSearchParams();
    fromDashboard.set("from", "/one");

    expect(
      resolveTopShellBreadcrumb("/one/setup/gmail", fromDashboard),
    ).toEqual({
      backHref: "/one",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Setup", href: "/one" },
        { label: "Mail" },
      ],
    });
  });

  it("hides the back arrow on the mandatory AI-choice step, matching the hub it now bypasses", () => {
    expect(resolveTopShellBreadcrumb("/one/setup/connections")).toEqual({
      backHref: "/one/setup",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Set up", href: "/one/setup" },
        { label: "Choose your AI" },
      ],
    });
  });

  it("keeps bare RIA re-entry independent from the completed One setup hub", () => {
    expect(resolveTopShellBreadcrumb("/ria/onboarding")).toEqual({
      backHref: "/one",
      width: "content",
      align: "center",
      items: [{ label: "Dashboard", href: "/one" }, { label: "Setup" }],
    });

    const fromSetup = new URLSearchParams("from=/one/setup");
    expect(
      resolveTopShellBreadcrumb("/ria/onboarding", fromSetup)?.backHref,
    ).toBe("/one/setup");
  });

  it("gives the portfolio import setup continuation a back affordance", () => {
    const params = new URLSearchParams();
    params.set("from", "/one/setup/kai?from=/one/setup");

    expect(resolveTopShellBreadcrumb("/one/finance/import", params)).toEqual({
      backHref: "/one/setup/kai?from=/one/setup",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Setup", href: "/one/setup" },
        { label: "Portfolio" },
      ],
    });

    expect(resolveTopShellBreadcrumb("/one/finance/import")).toEqual({
      backHref: "/one/setup",
      width: "content",
      align: "center",
      hideBack: false,
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Setup", href: "/one/setup" },
        { label: "Portfolio" },
      ],
    });

    const unsafeParams = new URLSearchParams();
    unsafeParams.set("from", "https://evil.example/path");

    expect(
      resolveTopShellBreadcrumb("/one/finance/import", unsafeParams)?.backHref,
    ).toBe("/one/setup");
  });

  it("treats the PKM agent lab as a Memory surface", () => {
    expect(resolveTopShellBreadcrumb("/one/profile/pkm-agent-lab")).toEqual({
      backHref: "/one/profile/my-data",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile/my-data" },
        { label: "Memory", href: "/one/profile/my-data" },
        { label: "PKM Agent" },
      ],
    });
  });

  it("returns the profile root to its origin (origin-aware, avoids the dashboard glitch)", () => {
    // The reported bug: opening Profile from Location and pressing Back always
    // jumped to the One dashboard. Profile is opened from every screen (the
    // avatar), so — like the other One capabilities — its back target is now
    // origin-aware via a validated `?from`.
    const fromLocation = new URLSearchParams();
    fromLocation.set("from", "/one/location");
    expect(resolveTopShellBreadcrumb("/one/profile", fromLocation)).toEqual({
      backHref: "/one/location",
      width: "profile",
      align: "center",
      items: [{ label: "Location", href: "/one/location" }],
    });

    const fromGmail = new URLSearchParams();
    fromGmail.set("from", "/one/gmail");
    expect(resolveTopShellBreadcrumb("/one/profile", fromGmail)).toEqual({
      backHref: "/one/gmail",
      width: "profile",
      align: "center",
      items: [{ label: "Mail", href: "/one/gmail" }],
    });

    // No origin → the historic default (back to the One dashboard) is preserved.
    expect(resolveTopShellBreadcrumb("/one/profile")).toEqual({
      backHref: "/one",
      width: "profile",
      align: "center",
      items: [{ label: "Dashboard", href: "/one" }],
    });

    // Unsafe / protocol-relative origins are rejected → One dashboard fallback.
    const unsafe = new URLSearchParams();
    unsafe.set("from", "//evil.example/path");
    expect(resolveTopShellBreadcrumb("/one/profile", unsafe)?.backHref).toBe(
      "/one",
    );
  });

  it("keeps the profile origin while drilling into a panel and stepping back", () => {
    // The `from` origin survives on the internal Profile crumb/back targets so
    // Profile → panel → back all the way out still returns to the real origin
    // (not the dashboard).
    const fromLocation = new URLSearchParams();
    fromLocation.set("from", "/one/location");
    fromLocation.set("panel", "security");
    const config = resolveTopShellBreadcrumb("/one/profile", fromLocation);
    // Back from the panel returns to the profile ROOT, and the root itself keeps
    // the origin marker so the next Back leaves to Location.
    expect(config?.backHref).toBe("/one/profile?from=%2Fone%2Flocation");
    expect(config?.items?.[0]).toEqual({
      label: "Profile",
      href: "/one/profile?from=%2Fone%2Flocation",
    });
  });

  it("keeps Connect as the origin for a person profile opened from Connect", () => {
    const fromConnect = new URLSearchParams();
    fromConnect.set("from", "/one/connect");

    expect(
      resolveTopShellBreadcrumb("/people/person-ref-scoped", fromConnect),
    ).toEqual({
      backHref: "/one/connect",
      width: "profile",
      align: "center",
      items: [
        { label: "Connect", href: "/one/connect" },
        { label: "Profile" },
      ],
    });

    const unsafeOrigin = new URLSearchParams();
    unsafeOrigin.set("from", "//evil.example/one/connect");
    expect(
      resolveTopShellBreadcrumb("/people/person-ref-scoped", unsafeOrigin),
    ).toBeNull();
  });

  it("nests the connection detail under Memory → Sharing", () => {
    const connectionParams = new URLSearchParams();
    connectionParams.set("id", "c-scoped");

    expect(
      resolveTopShellBreadcrumb(
        "/one/profile/access/connection",
        connectionParams,
      ),
    ).toEqual({
      backHref: "/one/profile/access",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Memory", href: "/one/profile/my-data" },
        { label: "Sharing", href: "/one/profile/access" },
        { label: "Connection detail" },
      ],
    });
  });

  it("returns the Memory → Sharing sub-view to the Memory panel", () => {
    expect(resolveTopShellBreadcrumb("/one/profile/access")).toEqual({
      backHref: "/one/profile/my-data",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Memory", href: "/one/profile/my-data" },
        { label: "Sharing" },
      ],
    });
  });

  it("owns profile nested and legacy panels from the shared top bar", () => {
    const panelParams = new URLSearchParams();

    panelParams.set("panel", "my-data");

    expect(resolveTopShellBreadcrumb("/one/profile", panelParams)).toEqual({
      backHref: "/one/profile",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Memory", href: undefined },
      ],
    });

    const accountParams = new URLSearchParams();
    accountParams.set("panel", "account");

    expect(resolveTopShellBreadcrumb("/one/profile", accountParams)).toEqual({
      backHref: "/one/profile",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Account", href: undefined },
      ],
    });

    const detailParams = new URLSearchParams();
    detailParams.set("panel", "security");
    detailParams.set("detail", "vault");

    expect(resolveTopShellBreadcrumb("/one/profile", detailParams)).toEqual({
      backHref: "/one/profile/security",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Security", href: "/one/profile/security" },
        { label: "Vault methods" },
      ],
    });

    const legacyTabParams = new URLSearchParams();
    legacyTabParams.set("tab", "preferences");

    expect(resolveTopShellBreadcrumb("/one/profile", legacyTabParams)).toEqual({
      backHref: "/one/profile",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Preferences", href: undefined },
      ],
    });

    // Regulatory profile lives in the RIA workspace. The legacy Profile route
    // deliberately has no breadcrumb or visible Profile panel for it.
    expect(resolveTopShellBreadcrumb("/one/profile/regulatory")).toBeNull();

    const regulatoryParams = new URLSearchParams();
    regulatoryParams.set("panel", "regulatory");

    expect(
      resolveTopShellBreadcrumb("/one/profile", regulatoryParams)?.items,
    ).not.toContainEqual({ label: "Regulatory profile", href: undefined });
  });

  it("routes legacy receipts back to canonical Gmail", () => {
    expect(resolveTopShellBreadcrumb("/one/profile/receipts")).toEqual({
      backHref: "/one/gmail",
      width: "profile",
      align: "center",
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Mail", href: "/one/gmail" },
        { label: "Legacy receipts" },
      ],
    });
  });

  it("routes dashboard-opened capability surfaces back to /one (origin-aware)", () => {
    // Email / Location / Marketplace were reachable from BOTH the Profile panels
    // and the /one dashboard tiles. Direct/cold One capability entry now falls
    // back to the Agents dashboard, while explicit safe origins still retrace.
    const surfaces: Array<{ path: string; label: string }> = [
      { path: "/one/location", label: "Location" },
      { path: "/one/marketplace", label: "Marketplace" },
    ];

    for (const { path, label } of surfaces) {
      const expectedItems = path === "/one/location"
        ? [{ label: "Location" }]
        : [{ label: "Dashboard", href: "/one" }, { label }];
      // No origin → Agents dashboard.
      expect(resolveTopShellBreadcrumb(path)).toEqual({
        backHref: "/one",
        width: "agent",
        align: "center",
        items: expectedItems,
      });

      // Location keeps its compact title while safe origins still retrace.
      // Other capability surfaces retain their existing origin handling.
      for (const origin of path === "/one/location" ? ["/one", "/one/profile"] : ["/one"]) {
        const fromOne = new URLSearchParams({ from: origin });
        expect(resolveTopShellBreadcrumb(path, fromOne)).toEqual({
          backHref: origin,
          width: "agent",
          align: "center",
          items: expectedItems,
        });
      }

      // Unsafe / protocol-relative origins are rejected → Agents fallback.
      const unsafe = new URLSearchParams();
      unsafe.set("from", "//evil.example/path");
      expect(resolveTopShellBreadcrumb(path, unsafe)?.backHref).toBe("/one");
    }

    // Consent center already honored `?from`; confirm the dashboard origin flows
    // through so its back returns to /one too.
    const consentFromOne = new URLSearchParams();
    consentFromOne.set("from", "/one");
    expect(
      resolveTopShellBreadcrumb("/one/consent", consentFromOne)?.backHref,
    ).toBe("/one");
  });

  it("returns the single top-bar back button to the Location hub while a focused flow is open", () => {
    // Location focused screens (Check-In, Alert, Share, Ask, Invite, Settings,
    // Temp link, and share details) are tracked
    // via /one/location?action=<slug>. The one top-left back button must return
    // to the Location hub (strip the action param) rather than leaving to /one —
    // this is the fix for the "two back buttons" UX. The in-content back arrows
    // were removed so this is the ONLY back affordance on those screens.
    const cases: Array<[string, string]> = [
      ["check-in", "Check-In"],
      // Must equal the flow's own TaskFlowHeader title. A crumb that reads
      // differently from the screen it names is how a trail stops describing
      // where you are.
      ["places-visited", "Places you've been"],
      ["private-check-in", "Private Check-In"],
      // The implementation action id stays sos; the visible product name is SMS.
      ["sos", "SMS"],
      // NOTE: sms-contacts is deliberately absent from this table — it is the
      // one flow whose back target is not the hub (it retraces to whoever
      // opened it), so its label and back href are asserted separately below.
      ["share", "Share location"],
      ["ask", "Ask for location"],
      ["invite", "Invite to Circle"],
      ["temp-link", "Public link"],
      ["settings", "Settings"],
      // Legacy bookmarks are labelled correctly while the hub canonicalizes
      // `action=privacy` to `action=settings`.
      ["privacy", "Settings"],
      // Voice-first Location area flows.
      ["create-circle", "New circle"],
      ["join-circle", "Join circle"],
      ["circle-detail", "Circle"],
      ["invite-circle", "Invite to circle"],
      ["ratings", "Ratings"],
      ["active-shares", "Active shares"],
      ["shared-with-me", "Shared with me"],
      ["needs-review", "Needs review"],
    ];

    for (const [action, label] of cases) {
      const params = new URLSearchParams();
      params.set("action", action);
      expect(resolveTopShellBreadcrumb("/one/location", params)).toEqual({
        backHref: "/one/location?view=now",
        width: "agent",
        align: "center",
        items: [
          { label: "Dashboard", href: "/one" },
          { label: "Location", href: "/one/location?view=now" },
          { label },
        ],
      });
    }

    // Back from a private check-in returns to check-in's own route. It must
    // never name Your Map: that screen withholds the check-in sheet, so
    // pointing back at it made the one control whose job is to retrace a step
    // land on a screen the flow is not on, which then redirected away again.
    const fromNearbyCheckIn = new URLSearchParams();
    fromNearbyCheckIn.set("action", "private-check-in");
    fromNearbyCheckIn.set("source", "nearby");
    expect(
      resolveTopShellBreadcrumb("/one/location", fromNearbyCheckIn),
    ).toEqual({
      backHref: "/one/location/check-in",
      width: "agent",
      align: "center",
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Location", href: "/one/location?view=now" },
        { label: "Private Check-In" },
      ],
    });
    fromNearbyCheckIn.set(
      "returnToken",
      "123e4567-e89b-12d3-a456-426614174000",
    );
    expect(
      resolveTopShellBreadcrumb("/one/location", fromNearbyCheckIn)?.backHref,
    ).toBe(
      "/one/location/check-in?resume=123e4567-e89b-12d3-a456-426614174000",
    );

    // Opened from Profile: the leading crumb reflects the real origin, but back
    // still returns to the Location hub (not Profile) while the flow is open.
    const fromProfile = new URLSearchParams();
    fromProfile.set("from", "/one/profile");
    fromProfile.set("action", "check-in");
    expect(resolveTopShellBreadcrumb("/one/location", fromProfile)).toEqual({
      backHref: "/one/location?view=now",
      width: "agent",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Location", href: "/one/location?view=now" },
        { label: "Check-In" },
      ],
    });

    // No action param → unchanged hub behavior (back leaves to /one).
    expect(resolveTopShellBreadcrumb("/one/location")?.backHref).toBe("/one");
  });

  it("returns a focused flow to the hub TAB it was opened from (Links/People/Settings)", () => {
    // Regression: opening "Create a new link" from Links, "Invite trusted
    // person" from People, or "SMS contacts" from Settings must return Back to
    // that ORIGINATING tab — not the default "Now" tab. `openFlow` keeps the
    // current `?view=` tab in the URL alongside `?action=`, so the breadcrumb
    // resolver retraces to it.

    // Links → Create a new link (temp-link) → back to Links.
    const fromLinks = new URLSearchParams();
    fromLinks.set("view", "links");
    fromLinks.set("action", "temp-link");
    expect(
      resolveTopShellBreadcrumb("/one/location", fromLinks)?.backHref,
    ).toBe("/one/location?view=links");

    // People → Invite trusted person (invite) → back to People.
    const fromPeople = new URLSearchParams();
    fromPeople.set("view", "people");
    fromPeople.set("action", "invite");
    expect(
      resolveTopShellBreadcrumb("/one/location", fromPeople)?.backHref,
    ).toBe("/one/location?view=people");

    // Settings → SMS contacts → back to the Settings flow (not "Now").
    const fromSettings = new URLSearchParams();
    fromSettings.set("action", "sms-contacts");
    const settingsTrail = resolveTopShellBreadcrumb(
      "/one/location",
      fromSettings,
    );
    expect(settingsTrail?.backHref).toBe("/one/location?action=settings");
    expect(settingsTrail?.items.map((item) => item.label)).toEqual([
      "Dashboard",
      "Location",
      "Emergency contacts",
    ]);

    // SOS → SMS contacts → back to SOS. Contacts is reachable mid-emergency,
    // and returning that person to Settings drops them out of the flow they
    // were in the middle of, at the worst possible moment.
    const fromSos = new URLSearchParams();
    fromSos.set("action", "sms-contacts");
    fromSos.set("source", "sos");
    const sosTrail = resolveTopShellBreadcrumb("/one/location", fromSos);
    expect(sosTrail?.backHref).toBe("/one/location?action=sos");
    expect(sosTrail?.items.map((item) => item.label)).toEqual([
      "Dashboard",
      "Location",
      "SMS",
      "Emergency contacts",
    ]);

    // An unrecognised source is not an emergency; Settings stays the default.
    const fromUnknown = new URLSearchParams();
    fromUnknown.set("action", "sms-contacts");
    fromUnknown.set("source", "nearby");
    const unknownTrail = resolveTopShellBreadcrumb(
      "/one/location",
      fromUnknown,
    );
    expect(unknownTrail?.backHref).toBe("/one/location?action=settings");
    expect(unknownTrail?.items.map((item) => item.label)).toEqual([
      "Dashboard",
      "Location",
      "Emergency contacts",
    ]);

    // SOS → SMS contacts → the hub immediately redirects `?action=sms-contacts`
    // to `?action=circle-detail` (contacts now live in Circles), carrying
    // `source=sos` along. This is the URL the person is actually looking at,
    // so it -- not the transient `sms-contacts` one above -- is what the back
    // button must resolve against, or it falls through to the generic
    // circle-detail case and strands them on the People tab mid-emergency.
    const fromSosRedirected = new URLSearchParams();
    fromSosRedirected.set("action", "circle-detail");
    fromSosRedirected.set("circleId", "sms-circle-1");
    fromSosRedirected.set("view", "people");
    fromSosRedirected.set("source", "sos");
    const sosRedirectedTrail = resolveTopShellBreadcrumb(
      "/one/location",
      fromSosRedirected,
    );
    expect(sosRedirectedTrail?.backHref).toBe("/one/location?action=sos");
    expect(sosRedirectedTrail?.items.map((item) => item.label)).toEqual([
      "Dashboard",
      "Location",
      "SMS",
      "Emergency contacts",
    ]);

    // A circle opened from People (no SOS source) keeps its ordinary back
    // target -- this check must not swallow every circle-detail view.
    const fromPeopleCircle = new URLSearchParams();
    fromPeopleCircle.set("action", "circle-detail");
    fromPeopleCircle.set("circleId", "some-other-circle");
    fromPeopleCircle.set("view", "people");
    expect(
      resolveTopShellBreadcrumb("/one/location", fromPeopleCircle)?.backHref,
    ).toBe("/one/location?view=people");

    // Unknown or stale ?action= slugs must never leak humanized placeholder
    // labels like "Nonexistent Retired Slug" into the top-bar breadcrumb.
    const unknownAction = new URLSearchParams();
    unknownAction.set("action", "nonexistent-retired-slug");
    expect(resolveTopShellBreadcrumb("/one/location", unknownAction)).toEqual({
      backHref: "/one",
      width: "agent",
      align: "center",
      items: [{ label: "Location" }],
    });
  });
  it("retraces setup-hub-opened capabilities through their terminal acknowledgement", () => {
    // From the Set up One hub, capability handoffs carry ?from=/one/setup so the
    // top-bar back returns to the hub (not Profile/dashboard) — "jaise aaya waise
    // wapas". Covers the six-item onboarding catalog's app-shell surfaces.
    const fromHub = new URLSearchParams();
    fromHub.set("from", "/one/setup");

    const expected = new Map([
      ["/one/location", "/one/setup"],
      ["/one/gmail", "/one/setup"],
      ["/one/connected-systems", "/one/setup"],
    ]);
    for (const [path, backHref] of expected) {
      expect(resolveTopShellBreadcrumb(path, fromHub)?.backHref).toBe(backHref);
    }
  });

  it("retraces capability surfaces opened from the agent / other origins (?from=<route>)", () => {
    // Non-dashboard, non-Profile entry points (agent chat, consent inbox,
    // permission gate, kai command) tag the capability href with the CURRENT
    // route as origin so the top-bar back retraces there instead of falling to
    // Profile. The resolver honors any safe internal `from`.
    const origins = ["/one", "/one/finance", "/one/finance/analysis?tab=history"];

    for (const origin of origins) {
      const params = new URLSearchParams();
      params.set("from", origin);

      for (const path of [
        "/one/location",
        "/one/marketplace",
        "/one/pkm",
        "/one/consent",
      ]) {
        expect(resolveTopShellBreadcrumb(path, params)?.backHref).toBe(origin);
      }
    }

    // Unsafe origins are still rejected → the route's own default fallback.
    const unsafe = new URLSearchParams();
    unsafe.set("from", "https://evil.example/path");
    expect(resolveTopShellBreadcrumb("/one/pkm", unsafe)?.backHref).toBe(
      "/one",
    );
  });

  it("returns Portfolio details to the tab-level Portfolio index", () => {
    const expectedLabels = new Map([
      ["/one/finance/portfolio/holdings", "Holdings"],
      ["/one/finance/portfolio/allocation", "Allocation"],
      ["/one/finance/portfolio/performance", "Performance"],
      ["/one/finance/portfolio/sources", "Portfolio source"],
    ]);

    for (const [route, label] of expectedLabels) {
      expect(resolveTopShellBreadcrumb(route)).toEqual({
        backHref: "/one/finance?tab=portfolio",
        width: "agent",
        align: "center",
        items: [
          { label: "Dashboard", href: "/one" },
          { label: "Portfolio", href: "/one/finance?tab=portfolio" },
          { label },
        ],
      });
    }
  });

  it("owns ria client workspace back navigation from the shared top bar", () => {
    expect(resolveTopShellBreadcrumb("/ria/clients/user_123")).toEqual({
      backHref: "/ria/clients",
      width: "profile",
      align: "center",
      items: [
        { label: "Advisor", href: "/ria/profile" },
        { label: "Clients", href: "/ria/clients" },
        { label: "Workspace" },
      ],
    });

    expect(
      resolveTopShellBreadcrumb("/ria/clients/user_123/accounts/account_456"),
    ).toEqual({
      backHref: "/ria/clients/user_123",
      width: "profile",
      align: "center",
      items: [
        { label: "Advisor", href: "/ria/profile" },
        { label: "Clients", href: "/ria/clients" },
        { label: "Workspace", href: "/ria/clients/user_123" },
        { label: "Account detail" },
      ],
    });

    expect(
      resolveTopShellBreadcrumb("/ria/clients/user_123/requests/request_789"),
    ).toEqual({
      backHref: "/ria/clients/user_123",
      width: "profile",
      align: "center",
      items: [
        { label: "Advisor", href: "/ria/profile" },
        { label: "Clients", href: "/ria/clients" },
        { label: "Workspace", href: "/ria/clients/user_123" },
        { label: "Request detail" },
      ],
    });
  });

  it("keeps primary RIA pages on back-arrow-only top chrome", () => {
    expect(resolveTopShellBreadcrumb("/ria/profile")).toEqual({
      backHref: "/one",
      width: "agent",
      align: "center",
      items: [],
    });

    expect(resolveTopShellBreadcrumb("/ria/clients")).toEqual({
      backHref: "/ria/profile",
      width: "profile",
      align: "center",
      items: [],
    });

    expect(resolveTopShellBreadcrumb("/ria/picks")).toEqual({
      backHref: "/ria/profile",
      width: "agent",
      align: "center",
      items: [],
    });
  });

  it("keeps bare Picks regardless of any ?view= value", () => {
    // Picks has no sub-view left to deepen into (the Debate config view was
    // removed as a duplicate of Screening), so every ?view= value -- known,
    // unknown, or absent -- resolves to the same plain three-crumb Picks.
    const barePicks = {
      backHref: "/ria/profile",
      width: "agent" as const,
      align: "center" as const,
      items: [],
    };

    expect(resolveTopShellBreadcrumb("/ria/picks")).toEqual(barePicks);
    expect(
      resolveTopShellBreadcrumb("/ria/picks", new URLSearchParams("view=debate")),
    ).toEqual(barePicks);
    expect(
      resolveTopShellBreadcrumb(
        "/ria/picks",
        new URLSearchParams("view=garbage"),
      ),
    ).toEqual(barePicks);
  });

  it("gives the wallet card a way back to the row that opened it", () => {
    // It had no entry at all, so the resolver returned null and the top shell
    // rendered no breadcrumb -- leaving the screen with no way out. The Back
    // control inside the workspace is a stage control between steps of the
    // pass flow, present in only one stage, so it never served as the exit.
    expect(resolveTopShellBreadcrumb("/one/wallet-card")).toEqual({
      backHref: "/one/profile/account",
      width: "profile",
      align: "center",
      items: [
        { label: "Profile", href: "/one/profile" },
        { label: "Account", href: "/one/profile/account" },
        { label: "Apple Wallet" },
      ],
    });
  });

  it("sends the wallet card back to Account, the panel it is reached from", () => {
    // profile-workspace-page.tsx pushes this route from the Apple Wallet row
    // inside the Account panel. Backing out to bare /one/profile would land
    // somebody a level above the row they tapped.
    const config = resolveTopShellBreadcrumb("/one/wallet-card");
    expect(config?.backHref).toBe("/one/profile/account");
    expect(config?.backHref).not.toBe("/one/profile");
  });
});

describe("top shell title slot", () => {
  // A scroll chip must not replace an authored breadcrumb trail.
  const scrolledChip = { label: "Memory", icon: "folder", interactive: false };

  function slotLabels(pathname: string, search: string) {
    const slot = resolveTopShellTitleSlot(
      resolveTopShellBreadcrumb(pathname, new URLSearchParams(search)),
      scrolledChip,
    );
    return slot.kind === "trail"
      ? slot.items.map((item) => item.label)
      : slot.kind;
  }

  it.each([
    // Memory now places its one visible title beside the shared Back.
    ["/one/pkm", "", ["Memory"]],
    ["/one/gmail", "", ["Mail"]],
    ["/one/feed", "", ["Feed"]],
    ["/one/connect", "", ["Connect"]],
    ["/one/connect/settings", "", ["Connect", "AI connection"]],
    ["/one/profile/preferences/gemini", "", ["Preferences", "AI connection"]],
    // Profile > Memory swapped its trail for a "Profile" chip.
    ["/one/profile/my-data", "", ["Profile", "Memory"]],
    ["/one/pkm/recent", "", ["Memory", "Recently learned"]],
    ["/one/pkm/location", "", ["Memory", "Location"]],
    ["/one/pkm/location/detail", "memory=0123456789abcdef", ["Location", "Detail"]],
    // Every other nested route that used to carry a scroll chip.
    ["/one/connected-systems", "", ["Connected Systems"]],
    ["/one/consent", "", ["Consent Center"]],
    ["/consents", "", ["Consent Center"]],
    ["/one/gmail", "from=/one/setup", ["Mail"]],
  ])(
    "keeps %s (%s) titled beside its back arrow, even scrolled",
    (pathname, search, expected) => {
      expect(slotLabels(pathname, search)).toEqual(expected);
    },
  );

  it("still lets the chip title a bar that has no trail of its own", () => {
    expect(resolveTopShellTitleSlot(null, scrolledChip)).toEqual({
      kind: "title",
      title: scrolledChip,
    });
    // A generic level-one surface with only the implicit root still keeps its
    // chip unless the route explicitly delegates the visible title to its body.
    expect(
      resolveTopShellTitleSlot({ items: [{ label: "One" }] }, scrolledChip),
    ).toEqual({ kind: "title", title: scrolledChip });
  });

  it("leaves the slot empty when there is neither a trail nor a chip", () => {
    expect(resolveTopShellTitleSlot({ items: [] }, null)).toEqual({
      kind: "none",
    });
  });

  it("keeps Memory's authored title when a scroll chip is offered", () => {
    const breadcrumb = resolveTopShellBreadcrumb("/one/pkm");
    expect(resolveTopShellTitleSlot(breadcrumb, scrolledChip)).toEqual({
      kind: "trail",
      items: [{ label: "Memory" }],
    });
  });
});

// KYC is its own screen, not the Mail entry: the two no longer share a URL.
it("labels the KYC screen KYC, with One (or where it was opened from) as its parent", () => {
  expect(ROUTES.ONE_KYC).toBe("/one/kyc");
  expect(ROUTES.ONE_KYC).not.toBe(ROUTES.EMAIL_AGENT);
  const crumb = resolveTopShellBreadcrumb(ROUTES.ONE_KYC, new URLSearchParams());
  expect(crumb?.items?.map(item => item.label)).toEqual(["Dashboard", "KYC"]);
  expect(crumb?.backHref).toBe(ROUTES.ONE_HOME);
  const profile = resolveTopShellBreadcrumb(ROUTES.ONE_KYC, new URLSearchParams({ from: ROUTES.PROFILE }));
  expect(profile?.items?.map(item => item.label)).toEqual(["Profile", "KYC"]);
  expect(profile?.backHref).toBe(ROUTES.PROFILE);
});

it("labels the Mail entry by its rendered purpose and preserves its authored parent", () => {
  const crumb = resolveTopShellBreadcrumb(ROUTES.EMAIL_AGENT, new URLSearchParams());
  expect(crumb?.items?.at(-1)?.label).toBe("Mail Agent");
  expect(crumb?.backHref).toBe(ROUTES.ONE_HOME);
  const profile = resolveTopShellBreadcrumb(ROUTES.EMAIL_AGENT, new URLSearchParams({ from: ROUTES.PROFILE }));
  expect(profile?.items?.map(item => item.label)).toEqual(["Profile", "Mail Agent"]);
});

// Tab roots have no back arrow: Chat, Dashboard, Connect and Feed are peers in
// the bottom tab bar, not children of one another. The title and the
// declared parent (used by system Back) stay; only the visible arrow goes.
// A nested state inside a tab (a Circle, mutuals, a Feed record) keeps it.
describe("visible back arrow on tab roots", () => {
  function arrow(href: string): boolean {
    const url = new URL(href, "https://one.test");
    return showsTopShellBackArrow(
      url.pathname,
      resolveTopShellBreadcrumb(url.pathname, url.searchParams, { setupDismissed: true }),
    );
  }

  it.each(["/one", "/"])("hides the arrow on the home tab %s", (href) => {
    expect(arrow(href)).toBe(false);
  });

  it.each([
    "/one/connect",
    "/one/connect?tab=all",
    "/one/connect?tab=all&view=connections",
    "/one/connect?tab=circles",
    "/one/feed",
  ])("shows the arrow at the top of %s", (href) => {
    expect(arrow(href)).toBe(true);
  });

  it.each([
    "/one/connect?tab=circles&action=circle-detail&circleId=sample",
    "/one/connect?tab=circles&action=create-circle",
    "/one/connect?tab=all&q=Kushal&mutuals=sample",
    "/one/feed?analysis_id=sample",
    "/one/feed?from=/one/profile",
    "/one/calendar",
    "/one/pkm",
  ])("keeps the arrow on the nested screen %s", (href) => {
    expect(arrow(href)).toBe(true);
  });

  it("keeps the declared parent for system Back on a tab root", () => {
    expect(resolveTopShellBreadcrumb("/one/connect")?.backHref).toBe("/one");
  });
});
