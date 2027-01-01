import { describe, expect, it, vi } from "vitest";

const profile = "loc_00000000-0000-4000-8000-000000000000";
const state = (localProfileId: string | null) => ({ localProfileId, vaultUnlocked: false });

async function load(bridge?: object) {
  vi.resetModules();
  if (bridge) Object.assign(window, { __HUSHH_DESKTOP__: bridge });
  else Reflect.deleteProperty(window, "__HUSHH_DESKTOP__");
  return {
    ...(await import("@/lib/desktop/local-principal")),
    ...(await import("@/lib/services/local-transport")),
  };
}

describe("using One without an account", () => {
  it("never applies on the website or the phones", async () => {
    const local = await load();
    await local.readLocalPrincipal();
    expect(local.getLocalPrincipal().status).toBe("none");
    expect(local.isLocalSession(false)).toBe(false);
  });

  it("starts local once and leaves signed-in people alone until local workspace is active", async () => {
    const network = vi.spyOn(globalThis, "fetch");
    const local = await load({
      getLocalPrincipalState: async () => state(null),
      startLocal: async () => state(profile),
    });
    await local.readLocalPrincipal();
    expect(local.isLocalSession(false)).toBe(false);
    await local.startLocal();
    expect(local.getLocalPrincipal()).toEqual({ status: "local", profileId: profile });
    expect(local.isLocalSession(false)).toBe(true);
    expect(local.isLocalSession(true)).toBe(false);

    local.setLocalWorkspaceActive(true);
    expect(local.isLocalWorkspaceActive()).toBe(true);
    expect(local.isLocalSession(true)).toBe(true);

    const unsupported = await local.answerLocally("/api/agent/cloud-only", { method: "POST" });
    expect(unsupported.status).toBe(501);
    expect(await unsupported.json()).toEqual({ code: "not_available_locally" });
    expect(network).not.toHaveBeenCalled();

    local.setLocalWorkspaceActive(false);
    expect(local.isLocalSession(true)).toBe(false);
    network.mockRestore();
  });

  it("ignores local workspace activation outside the desktop app", async () => {
    const local = await load();
    await local.readLocalPrincipal();
    local.setLocalWorkspaceActive(true);
    expect(local.isLocalWorkspaceActive()).toBe(false);
    expect(local.isLocalSession(true)).toBe(false);
  });

  it("sends nothing out while the profile is unknown or can't be read, and can retry", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("damaged")).mockResolvedValue(state(profile));
    const local = await load({ getLocalPrincipalState: read });
    expect(local.isLocalSession(false)).toBe(true);
    await local.readLocalPrincipal();
    expect(local.getLocalPrincipal().status).toBe("failed");
    expect(local.isLocalSession(false)).toBe(true);
    await local.readLocalPrincipal();
    expect(local.getLocalPrincipal().status).toBe("local");
  });

  it("refuses a request that has no local answer", async () => {
    const network = vi.spyOn(globalThis, "fetch");
    const local = await load({});
    const remove = local.registerLocalRoute("POST", /^\/api\/chat$/, () => new Response("hi"));
    expect(await (await local.answerLocally("/api/chat?a=1", { method: "post" })).text()).toBe("hi");
    expect((await local.answerLocally("/api/chat", {})).status).toBe(501);
    remove();
    expect((await local.answerLocally("/api/chat", { method: "POST" })).status).toBe(501);
    expect(network).not.toHaveBeenCalled();
  });
});
