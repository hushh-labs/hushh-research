"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { GuestPreview } from "@/components/onboarding/guest-preview";
import { useAuth } from "@/hooks/use-auth";
import { withQuery } from "@/lib/navigation/route-query";
import { ROUTES } from "@/lib/navigation/routes";
import {
  clearPendingAttribution,
  rememberPendingAttribution,
} from "@/lib/referral/pending-attribution";
import { ReferralService } from "@/lib/services/referral-service";

export default function ReferralLandingPageClient({ slug }: { slug: string }) {
  const router = useRouter();
  const { user, loading } = useAuth();
  const path = `/r/${encodeURIComponent(slug)}`;
  const [signingIn, setSigningIn] = useState(false);
  const [attribution, setAttribution] = useState<string | null>();
  const request = useRef<Promise<string | null> | null>(null);

  useEffect(() => {
    // The page keys this visit by slug. Strict Mode can replay the subscription
    // while the same server request is in flight.
    if (!request.current) {
      clearPendingAttribution();
      request.current = ReferralService.resolve(slug, path)
        .then(result => result.status === "created" ? result.attribution_id?.trim() || null : null)
        .catch(() => null);
    }
    let current = true;
    void request.current.then(id => {
      if (current) setAttribution(id);
    });
    return () => { current = false; };
  }, [path, slug]);

  useEffect(() => {
    if (loading || attribution === undefined || (!user && !signingIn)) return;
    // Only the server handle crosses sign-in. Public slugs disclose no owner.
    if (attribution) rememberPendingAttribution(attribution);
    router.replace(user ? ROUTES.ONE_HOME : withQuery(ROUTES.LOGIN, { redirect: ROUTES.ONE_HOME }));
  }, [attribution, loading, router, signingIn, user]);

  return (
    <GuestPreview
      referral={{ path, invited: Boolean(attribution), busy: signingIn || Boolean(user) }}
      onStart={() => setSigningIn(true)}
    />
  );
}
