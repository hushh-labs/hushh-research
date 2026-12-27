import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import LegacyPkmRecentPage from "@/app/one/pkm/recent/page";
import { PkmNaturalPanel } from "@/components/profile/pkm-natural-panel";

const route = vi.hoisted(() => ({ pathname: "/one/pkm/", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useRouter: () => ({ replace: route.replace }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/profile/native-memory-workspace", () => ({
  NativeMemoryWorkspace: () => <div data-testid="memory-workspace" />,
}));
vi.mock("@/components/profile/use-pkm-natural-model", () => ({
  MEMORY_WORKSPACE_TABS: [], cardImpactKey: vi.fn(),
  usePkmNaturalModel: () => ({ authLoading: true }),
}));

describe("Memory route admission", () => {
  it("mounts the workspace on the exported root but not its children", () => {
    route.pathname = "/one/pkm/";
    const view = render(<PkmNaturalPanel />);
    expect(screen.getByTestId("memory-workspace")).toBeInTheDocument();
    route.pathname = "/one/pkm/location/";
    view.rerender(<PkmNaturalPanel view="location" />);
    expect(screen.queryByTestId("memory-workspace")).toBeNull();
    expect(screen.getByText("Opening Memory…")).toBeInTheDocument();
  });

  it("redirects legacy /one/pkm/recent links cleanly to /one/pkm", () => {
    route.replace.mockReset();
    render(<LegacyPkmRecentPage />);
    expect(route.replace).toHaveBeenCalledWith("/one/pkm", { scroll: false });
  });
});
