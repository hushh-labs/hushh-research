import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { OneModelConnection } from "@/components/agent/one-model-connection";

describe("OneModelConnection", () => {
  it("shows human provider labels and hides internal deployment slugs and unverified developer telemetry", () => {
    render(
      <OneModelConnection
        connection={{
          user_id: "owner",
          selected_model: null,
          effective_model: "one-chat",
          source: "owner_pod",
          choices: [],
          effective_provider: "azure_openai",
          verification: "unverified",
        }}
      />,
    );

    expect(screen.getByText("Azure AI")).toBeVisible();
    expect(screen.queryByText(/one-chat/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/not verified/i)).not.toBeInTheDocument();
    const azureGroup = screen.getByRole("group", { name: "One's AI: Azure AI" });
    expect(azureGroup).toBeVisible();
    expect(azureGroup.querySelector('svg[data-brand-mark="microsoft-azure"]')).toHaveAttribute(
      "data-brand-tone",
      "brand",
    );
  });

  it("humanizes Gemini preview identifiers and falls back to Private AI without provider metadata", () => {
    const { rerender } = render(
      <OneModelConnection
        connection={{
          user_id: "owner",
          selected_model: null,
          effective_model: "gemini-2.5-flash-preview-09-2026",
          source: "owner_pod",
          choices: [],
          effective_provider: "gemini",
          verification: "unverified",
        }}
      />,
    );
    expect(screen.getByText("Gemini · 2.5 Flash")).toBeVisible();
    expect(screen.queryByText(/not verified/i)).not.toBeInTheDocument();

    rerender(
      <OneModelConnection
        connection={{
          user_id: "owner",
          selected_model: null,
          effective_model: "gemini-4-hydrogen",
          source: "owner_pod",
          choices: [],
          effective_provider: "gemini",
          verification: "previously_verified",
        }}
      />,
    );
    expect(screen.getByTestId("agent-chat-model-label-full")).toHaveTextContent(
      "Gemini 4 Hydrogen",
    );
    expect(screen.getByTestId("agent-chat-model-label-compact")).toHaveTextContent(
      "Gemini 4 · H",
    );
    expect(
      screen.getByRole("group", { name: "One's AI: Gemini 4 Hydrogen" }),
    ).toBeVisible();
    expect(screen.queryByText(/Gemini · 4/)).not.toBeInTheDocument();
    const gemini = screen.getByTestId("agent-chat-model-connection");
    expect(gemini.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    expect(gemini.querySelector('svg[data-brand-mark="gemini"], linearGradient')).toBeNull();

    rerender(
      <OneModelConnection
        connection={{
          user_id: "owner",
          selected_model: null,
          effective_model: "gemini-helium",
          source: "owner_pod",
          choices: [],
          effective_provider: "gemini",
          verification: "previously_verified",
        }}
      />,
    );
    expect(screen.getByTestId("agent-chat-model-label-full")).toHaveTextContent(
      "Gemini Helium",
    );
    expect(screen.getByTestId("agent-chat-model-label-compact")).toHaveTextContent(
      "Gemini · He",
    );
    expect(
      screen.getByRole("group", { name: "One's AI: Gemini Helium" }),
    ).toBeVisible();

    rerender(
      <OneModelConnection
        connection={{
          user_id: "owner",
          selected_model: null,
          effective_model: "model",
          source: "owner_pod",
          choices: [],
        }}
      />,
    );
    expect(screen.getByText("Private AI")).toBeVisible();
  });

  it("allows custom deployment names to wrap cleanly in the profile sheet", () => {
    render(
      <OneModelConnection
        fullWidth
        connection={{
          user_id: "owner",
          selected_model: null,
          effective_model: "a-long-private-deployment-name",
          source: "owner_pod",
          choices: [],
          effective_provider: "gemini",
          verification: "previously_verified",
        }}
      />,
    );

    expect(
      screen.getByText("Gemini · a-long-private-deployment-name"),
    ).toHaveClass("break-all");
    expect(screen.queryByText(/not verified/i)).not.toBeInTheDocument();
  });
});
