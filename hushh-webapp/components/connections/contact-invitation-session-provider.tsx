"use client";

import { useMemo, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import {
  GoogleContactSyncSessionContext,
  useGoogleContactSyncSession,
} from "@/lib/contacts/use-google-contact-sync-session";
import {
  ContactInvitationSessionContext,
  useContactInvitationSession,
} from "@/lib/contacts/use-contact-invitations";

/** No UI or auth authority. Only the current account/route holds recipients in memory. */
export function ContactInvitationSessionProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { userId } = useAuth();
  const pathname = usePathname();
  const owner = userId;
  const controller = useContactInvitationSession(owner, pathname ?? "");
  const googleController = useGoogleContactSyncSession(owner, pathname ?? "");
  const invitations = useMemo(() => ({ owner, controller }), [owner, controller]);
  const googleSync = useMemo(
    () => ({ owner, controller: googleController }),
    [owner, googleController],
  );
  return (
    <ContactInvitationSessionContext.Provider value={invitations}>
      <GoogleContactSyncSessionContext.Provider value={googleSync}>
        {children}
      </GoogleContactSyncSessionContext.Provider>
    </ContactInvitationSessionContext.Provider>
  );
}
