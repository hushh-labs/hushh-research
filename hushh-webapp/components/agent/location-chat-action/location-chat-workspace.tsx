"use client";

import { useEffect, useId } from "react";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { LOCATION_PKM_DOMAIN } from "@/lib/one-location/saved-locations";
import { CardTitle } from "@/components/app-ui/typography";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SurfaceCardContent, SurfaceCardHeader } from "@/components/app-ui/surfaces";
import { SavedLocationsSection } from "@/components/one-location/saved-locations-section";
import { PlaceRatings } from "@/components/location/ratings/place-ratings";
import { Button } from "@/components/ui/button";
import { LocationChatCircles } from "./location-chat-circles";
import { LocationChatSettings } from "./location-chat-settings";
import { LocationChatContacts } from "./location-chat-contacts";
import type { LocationConversationProps } from "./use-location-conversation-turn";

type Mode = "circles" | "saved_places" | "ratings" | "contacts" | "settings";
const TITLES: Record<Mode, string> = { circles: "Circles", saved_places: "Saved places", ratings: "Place ratings", contacts: "Sync contacts", settings: "Location settings" };

export type LocationChatPlaceDraft = {
  label?: string;
  latitude?: number;
  longitude?: number;
};

export function LocationChatWorkspace({
  sendHost, mode, token, ownerId, vaultKey, suggestedCircleName, suggestedPersonName, initialPlaceDraft, initialDeletePlaceLabel, autoApprovalIntent, autoApprovalHours, autoExecute, suggestedAutoApprovalCircles, onBack, onChanged, onFinished,
  onConversationReply, onConversationText,
}: {
  sendHost?: HTMLElement | null;
  mode: Mode;
  token: string;
  ownerId: string;
  vaultKey: string;
  suggestedCircleName?: string;
  suggestedPersonName?: string;
  initialPlaceDraft?: LocationChatPlaceDraft;
  initialDeletePlaceLabel?: string;
  autoApprovalIntent?: "enable" | "disable";
  autoApprovalHours?: number;
  autoExecute?: boolean;
  suggestedAutoApprovalCircles?: readonly string[];
  onBack: () => void;
  onChanged?: () => void;
  onFinished?: (finished: boolean) => void;
} & LocationConversationProps) {
  const titleId = useId();
  useEffect(() => {
    if (mode !== "saved_places" || !vaultKey || !onChanged) return;
    return subscribeToPkmDomainChanges((change) => {
      if (change.userId === ownerId && change.domain === LOCATION_PKM_DOMAIN) onChanged();
    });
  }, [mode, onChanged, ownerId, vaultKey]);
  if (mode === "contacts") return <LocationChatContacts ownerId={ownerId} onBack={onBack} onChanged={onChanged} />;
  if (mode === "settings" && autoApprovalIntent && onConversationText) {
    return <LocationChatSettings sendHost={sendHost} token={token} ownerId={ownerId} onChanged={onChanged}
      onClose={onBack} onFinished={onFinished}
      autoApprovalIntent={autoApprovalIntent} autoApprovalHours={autoApprovalHours} autoExecute={autoExecute}
      suggestedCircles={suggestedAutoApprovalCircles}
      onConversationReply={onConversationReply} onConversationText={onConversationText} />;
  }
  return (
    <div role="region" aria-labelledby={titleId} className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <SurfaceCardHeader className="flex items-center justify-between gap-3 space-y-0">
        <CardTitle as="h3" id={titleId}>{autoApprovalIntent ? "Automatic Location approval" : TITLES[mode]}</CardTitle>
        <Button size="sm" variant="outline" onClick={onBack}>Done</Button>
      </SurfaceCardHeader>
      <SurfaceCardContent>
        {mode === "circles" ? (
          <LocationChatCircles token={token} ownerId={ownerId} suggestedCircleName={suggestedCircleName} suggestedPersonName={suggestedPersonName} onChanged={onChanged} />
        ) : mode === "saved_places" ? (
          vaultKey ? (
            <SavedLocationsSection
              initialPlaceDraft={initialPlaceDraft}
              initialDeletePlaceLabel={initialDeletePlaceLabel}
              deleteWithoutAsking={autoExecute}
            />
          ) : (
            <p className="text-sm">Unlock your vault to see saved places.</p>
          )
        ) : mode === "ratings" ? (
          <PlaceRatings embeddedInChat />
        ) : (
          <LocationChatSettings token={token} ownerId={ownerId} onChanged={onChanged}
            autoApprovalIntent={autoApprovalIntent} autoApprovalHours={autoApprovalHours} suggestedCircles={suggestedAutoApprovalCircles} onClose={onBack} />
        )}
      </SurfaceCardContent>
    </div>
  );
}
