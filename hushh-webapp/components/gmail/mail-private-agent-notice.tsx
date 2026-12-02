"use client";

import Link from "next/link";

import { ROUTES } from "@/lib/navigation/routes";
import styles from "./mail-brief.module.css";

/**
 * What an owner whose agent is shared is told where Mail needs their own private agent.
 *
 * The screens are the same for every hosting. Saved findings, reading the whole mailbox and
 * tracking a conversation run in the owner's private agent, and nothing here moves the owner
 * there: Hosting settings is where the owner chooses, and nothing changes until they do.
 */
export function MailPrivateAgentNotice({ scope }: { scope: "overview" | "followups" }) {
  return (
    <div className={styles.state} role="note" data-testid="mail-private-agent-notice" data-scope={scope}>
      <p>
        {scope === "followups"
          ? "Tracked follow-ups run on your private agent."
          : "Saved findings and reading your whole mailbox run on your private agent."}
      </p>
      <Link className={styles.link} href={ROUTES.PROFILE_HOSTING}>
        Choose where your agent runs
      </Link>
    </div>
  );
}
