// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import {
  FinancePortfolioOptimizerCard,
  FinanceStockDecisionCard,
} from "@/components/agent/finance-optimizer-and-decision-cards";
import { LocationChatActionCard } from "@/components/agent/location-chat-action/location-chat-action-card";
import { LocationChatConversationText } from "@/components/agent/location-chat-action/location-chat-conversation-text";
import { DualModeChoicePills } from "@/components/agent/location-chat-action/location-chat-dual-mode-controls";
import { LocationChatPermissionRecovery } from "@/components/agent/location-chat-action/location-chat-permission";
import { LocationChatSend } from "@/components/agent/location-chat-action/location-chat-send";
import { useState } from "react";

export function SubAgentMuseSpecimens({
  onAction,
}: {
  onAction?: (label: string) => void;
}) {
  const [sosNote, setSosNote] = useState("Stuck near highway exit 4");

  return (
    <section
      id="sub-agent-muse"
      data-testid="sub-agent-muse-specimens"
      className="space-y-6 rounded-[20px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-5"
    >
      <div className="space-y-1">
        <p className="text-one-caption font-medium text-[color:var(--app-secondary-label)]">
          05b · Situational &amp; Financial Sub-Agent Blocks
        </p>
        <h2 className="text-one-title text-foreground">
          One Chat Muse Message Blocks (Reachable &amp; Unreachable States)
        </h2>
        <p className="text-one-body text-[color:var(--app-secondary-label)]">
          Every Location and Finance sub-agent block rendered with the shared Muse incoming bubble surface.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="space-y-3" data-testid="specimen-finance-optimizer">
          <p className="text-xs font-medium text-muted-foreground">
            Finance · Portfolio Health &amp; Optimizer (Screenshot 1)
          </p>
          <FinancePortfolioOptimizerCard
            riskProfile="balanced"
            dataModel={{
              overallScore: 83,
              currency: "USD",
              observationDate: "2027-01-01T15:33:31.436Z",
              healthRadar: [
                { dimension: "Diversification", score: 72, detail: "13 holdings · no bonds or intl" },
                { dimension: "Concentration", score: 100, detail: "Top position 0.0% · Top 3 0.0%" },
                { dimension: "Cash buffer", score: 35, detail: "48.5% cash" },
                { dimension: "Downside protection", score: 100, detail: "0 position(s) below what you paid" },
              ],
              losers: [
                {
                  symbol: "SBSI",
                  name: "Southside Bancshares Inc.",
                  unrealized_gain_loss_pct: -14.2,
                },
              ],
              plans: [
                {
                  title: "Rebalance excess cash into short-duration treasuries",
                  detail: "48.5% cash exceeds the balanced target band of 10-20%.",
                },
              ],
            }}
            onFollowUpPrompt={(prompt) => onAction?.(prompt)}
          />
        </div>

        <div className="space-y-3" data-testid="specimen-finance-decision">
          <p className="text-xs font-medium text-muted-foreground">
            Finance · Stock Decision Card (Unreachable state)
          </p>
          <FinanceStockDecisionCard
            ticker="NVDA"
            decision="BUY"
            dataModel={{
              companyName: "NVIDIA Corp.",
              priceLabel: "$142.80",
              changeLabel: "+2.14%",
              asOfLabel: "Today",
              conviction: 0.84,
              summary:
                "Data-center demand and gross-margin durability support accumulating on pullbacks.",
              pillars: [
                { specialist: "Fundamental", stance: "buy", summary: "Revenue growth remains above 50% YoY." },
                { specialist: "Sentiment", stance: "buy", summary: "Institutional positioning is constructive." },
                { specialist: "Valuation", stance: "hold", summary: "Forward multiple prices in strong execution." },
              ],
            }}
            onFollowUpPrompt={(prompt) => onAction?.(prompt)}
          />
        </div>

        <div className="space-y-3" data-testid="specimen-location-text-and-disambig">
          <p className="text-xs font-medium text-muted-foreground">
            Location · Muse Reply Bubble &amp; Match Picker (Screenshots 2, 5, 6, 7, 8, 9)
          </p>
          <div className="space-y-2">
            <LocationChatConversationText
              message={{ id: "spec-loc-1", status: "done" }}
              text={"Which MENASRI did you mean? Reply with the number.\n1. Menasri V (Connection)\n2. Girisangar & Menasri (Circle)"}
            />
            <DualModeChoicePills
              targets={[
                { personUserId: "u-menasri", label: "Menasri V", detail: "Connection" },
                { circleId: "c-gm", label: "Girisangar & Menasri", detail: "Circle" },
              ]}
              onSelectTarget={(target) => onAction?.(`Selected ${target.label}`)}
              onCancel={() => onAction?.("Cancelled match picker")}
            />
          </div>
        </div>

        <div className="space-y-3" data-testid="specimen-location-recovery">
          <p className="text-xs font-medium text-muted-foreground">
            Location · Setup Recovery Card (Screenshot 10)
          </p>
          <LocationChatActionCard
            model={{
              phase: "recovery",
              title: "Set up Location first",
              description:
                "Location isn't set up yet. Turn on Location sharing now to continue right here, or open full Location setup.",
              actions: [
                { id: "enable", label: "Turn on & continue", variant: "primary" },
                { id: "setup", label: "Open Location setup", variant: "secondary" },
                { id: "dismiss", label: "Not now", variant: "secondary" },
              ],
            }}
            onRecover={(id) => onAction?.(`Recover ${id}`)}
          />
        </div>

        <div className="space-y-3" data-testid="specimen-location-review">
          <p className="text-xs font-medium text-muted-foreground">
            Location · Review &amp; Duration Card (Unreachable state)
          </p>
          <LocationChatActionCard
            model={{
              phase: "review",
              title: "Share live location",
              description: "Choose who receives your live pin and how long it stays active.",
              mode: "live",
              choices: [
                { id: "p1", label: "Girisangar J", detail: "Connection" },
                { id: "c1", label: "Girisangar & Menasri", detail: "Circle · 2 members" },
              ],
              choiceId: "p1",
              duration: {
                kind: "duration",
                minutes: 60,
                options: [15, 60, 480],
                allowUntilStopped: true,
              },
              confirmLabel: "Share live location",
              dismissLabel: "Not now",
            }}
            onConfirm={() => onAction?.("Confirmed live share")}
            onDismiss={() => onAction?.("Dismissed review")}
          />
        </div>

        <div className="space-y-3" data-testid="specimen-location-active-and-sos">
          <p className="text-xs font-medium text-muted-foreground">
            Location · Active Share, SOS Note &amp; Permission Recovery (Unreachable states)
          </p>
          <div className="space-y-3">
            <LocationChatActionCard
              model={{
                phase: "active",
                title: "Sharing with Girisangar J",
                status: "Live location active",
                mode: "live",
                untilStopped: true,
                facts: [{ label: "Current pin", value: "Baner, Pune" }],
                canStop: true,
                stopLabel: "Stop sharing",
              }}
              onStop={() => onAction?.("Stopped live share")}
            />
            <LocationChatSend
              label="Send Save My Soul alert"
              busy={false}
              noteValue={sosNote}
              onNoteChange={setSosNote}
              onSend={() => onAction?.("Sent SOS")}
              onCancel={() => onAction?.("Cancelled SOS")}
            />
            <LocationChatPermissionRecovery issue="services-off" autoResume />
          </div>
        </div>
      </div>
    </section>
  );
}
