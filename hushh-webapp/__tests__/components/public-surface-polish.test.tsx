import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import { FounderProfileView } from "@/components/marketing/founder-profile-view";
import { buildMcpSnippets } from "@/lib/developers/content";
import publicDocs from "@/lib/developers/public-docs.json";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

it("gives developers setup snippets with every placeholder filled in", () => {
  const snippets = buildMcpSnippets({} as Parameters<typeof buildMcpSnippets>[0]);
  expect(JSON.stringify(snippets)).not.toContain("{{");
  const oauth = snippets.hostExamples.map(example => example.code).join("\n");
  expect(oauth).toContain(publicDocs.authentication.clientIdEnvVar);
  expect(oauth).toContain(publicDocs.authentication.clientSecretEnvVar);
});

it("gives the founder page's links a full touch target and plain punctuation", () => {
  const { container } = render(<FounderProfileView />);
  for (const link of container.querySelectorAll('a[target="_blank"], a[href="/"]')) {
    expect(link.className).toContain("min-h-11");
  }
  expect(screen.getByText(/Hussh One and the open consent protocol PCHP\./)).toBeInTheDocument();
  expect(container.textContent).not.toMatch(/own \u2014|PCHP \u2014/);
});

it("gives the thought process toggle a full touch target on phones", () => {
  render(<AgentBubble message={{
    id: "thought", role: "assistant", text: "Done.", thinkingSummary: "Checked the plan.",
    timestamp: "10:00 AM", status: "done",
  }} />);
  expect(screen.getByTestId("agent-bubble-thought-trigger").className).toMatch(/coarse\S*:min-h-11/);
});
