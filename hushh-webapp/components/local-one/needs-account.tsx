// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import type { ReactNode } from "react";
import { useRouter } from "next/navigation";

import styles from "@/components/connect/connect-workspace.module.css";
import { Button } from "@/components/ui/button";
import { canSignIn } from "@/lib/desktop/runtime";
import { ROUTES } from "@/lib/navigation/routes";

/** What a part of One is for, where it can't work without an account. */
export function NeedsAccount({
  icon,
  title,
  text,
  href,
}: {
  icon: ReactNode;
  title: string;
  text: string;
  /** Its page in One, which opens after signing in. */
  href: string;
}) {
  const router = useRouter();
  const signIn = () => router.push(`${ROUTES.LOGIN}?redirect=${encodeURIComponent(href)}`);
  return (
    <div className={styles.emptyCentered}>
      <div className={styles.emptyCenteredBadge} aria-hidden="true">
        {icon}
      </div>
      <h2 className={styles.emptyCenteredTitle}>{title}</h2>
      <p className={styles.emptyCenteredSubtitle}>{text}</p>
      {canSignIn() ? (
        <div className={styles.emptyCenteredActions}>
          <Button type="button" size="compact" className="min-h-11 rounded-full" onClick={signIn}>
            Sign in
          </Button>
        </div>
      ) : (
        <p className={styles.emptyCenteredPrivacy}>
          This needs an account and the internet, so it doesn’t work in this app yet.
        </p>
      )}
    </div>
  );
}
