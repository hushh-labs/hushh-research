import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ models: "missing" as unknown, push: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/lib/desktop/use-local-models", () => ({ useLocalModels: () => mocks.models }));
vi.mock("@/components/local-one/local-start", () => ({
  LocalStart: () => <p>Start</p>,
  LocalStartProblem: ({ onRetry }: { onRetry: () => void }) => <button onClick={onRetry}>Retry</button>,
}));
vi.mock("@/components/local-one/local-model-setup", () => ({
  LocalModelSetup: ({ onSignIn }: { onSignIn?: () => void }) => <p onClick={onSignIn}>Models</p>,
}));
vi.mock("@/components/local-one/local-one-chat", () => ({
  LocalOneChat: ({ onChangeModel }: { onChangeModel: () => void }) => (
    <button onClick={onChangeModel}>Chat</button>
  ),
}));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => <p>Loading</p> }));

const local = { localProfileId: "loc_1", vaultUnlocked: false };

async function open(read: () => Promise<unknown>) {
  vi.resetModules();
  Object.assign(window, { __HUSHH_DESKTOP__: { getLocalPrincipalState: read } });
  const { LocalEntry } = await import("@/components/local-one/local-entry");
  render(<LocalEntry />);
}

describe("the desktop app without an account", () => {
  beforeEach(() => {
    mocks.models = "missing";
  });

  it("asks a new person how to start", async () => {
    await open(async () => ({ localProfileId: null, vaultUnlocked: false }));
    expect(await screen.findByText("Start")).toBeTruthy();
  });

  it("asks for a model before the chat", async () => {
    await open(async () => local);
    fireEvent.click(await screen.findByText("Models"));
    expect(mocks.push).toHaveBeenCalledWith("/login");
  });

  it("opens the chat straight away once a model is ready, and can change it", async () => {
    mocks.models = { models: [{ state: "ready" }] };
    await open(async () => local);
    fireEvent.click(await screen.findByText("Chat"));
    expect(screen.getByText("Models")).toBeTruthy();
  });

  it("never offers a new start when the profile can't be read", async () => {
    await open(vi.fn().mockRejectedValueOnce(new Error("damaged")).mockResolvedValue(local));
    fireEvent.click(await screen.findByText("Retry"));
    expect(await screen.findByText("Models")).toBeTruthy();
    expect(screen.queryByText("Start")).toBeNull();
  });

  it("keeps local chats openable for a signed-in user with placement status and switch control", async () => {
    mocks.models = { models: [{ state: "ready" }] };
    const onOpenCloud = vi.fn();
    const onSetupCloud = vi.fn();
    vi.resetModules();
    Object.assign(window, {
      __HUSHH_DESKTOP__: { getLocalPrincipalState: async () => local },
    });
    const { LocalEntry } = await import("@/components/local-one/local-entry");
    render(
      <LocalEntry
        signedIn
        placement={{
          status: "resolved",
          kind: "unplaced",
          title: "No cloud account yet",
          description:
            "Set up a cloud account when you are ready. Your local chats stay on this computer.",
          canSetUpCloud: true,
          canOpenCloud: false,
        }}
        onOpenCloud={onOpenCloud}
        onSetupCloud={onSetupCloud}
      />,
    );

    expect(await screen.findByText("Chat")).toBeTruthy();
    expect(screen.getByText("No cloud account yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Set up cloud" }));
    expect(onSetupCloud).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Switch to cloud One" }));
    expect(onOpenCloud).toHaveBeenCalledTimes(1);
  });
});
