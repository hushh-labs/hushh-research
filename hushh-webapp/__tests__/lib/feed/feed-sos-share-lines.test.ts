import { expect, it } from "vitest";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import type { FeedItem } from "@/lib/services/feed-service";

function row(event_type:string,audience:string,kind="sos"):FeedItem {
 return {id:"incident",source_domain:"location",event_type,actor_label:null,metadata:{counterpart_label:"Ankit",feed_audience:audience,share_kind:kind},read:false,created_at:"2026-11-19T10:00:00Z"};
}
it.each([
 ["location_share_created","owner","You sent an emergency alert"],
 ["location_share_created","recipient","Emergency alert from Ankit"],
 ["location_share_revoked","owner","Your emergency alert ended"],
 ["location_share_revoked","recipient","Emergency alert from Ankit ended"],
 ["location_share_expired","recipient","Emergency alert from Ankit ended"],
])("uses the true incident audience for %s/%s",(event,audience,label)=>{
 const view=presentFeedItem(row(event,audience));
 expect(view.label).toBe(label);
 expect(view.domainLabel).toBe("Location");
 expect(view.href).toBeNull(); // A receipt without a current grant never opens a map.
});
it("does not call an ordinary share or a private Check-In an emergency",()=>{
 expect(presentFeedItem(row("location_share_created","recipient","share")).label).toBe("Ankit shared their location with you");
 expect(presentFeedItem(row("location_share_created","recipient","check_in")).label).toBe("Ankit sent you a Check-In");
});

it("opens only the verified active incident and keeps ended incidents in history", () => {
 const item = { ...row("location_share_created", "recipient"), activity_group_id:"location-grant:exact", metadata: { ...row("location_share_created", "recipient").metadata, grant_id:"exact-grant", current_location_status:"active" } };
 const href = presentFeedItem(item).href!;
 expect(new URL(href, "https://one.invalid").searchParams.get("grantId")).toBe("exact-grant");
 expect(presentFeedItem({ ...item, metadata:{ ...item.metadata, current_location_status:"expired" } }).href).toBeNull();
});

it("describes same-lane replacements as updated rather than ended", () => {
 const stdRecipient = { ...row("location_share_revoked", "recipient", "standard"), metadata: { counterpart_label: "Ankit", feed_audience: "recipient", share_kind: "standard", reason: "replaced", replaced_by_grant_id: "g-2" } };
 const stdOwner = { ...stdRecipient, metadata: { ...stdRecipient.metadata, feed_audience: "owner" } };
 const sosRecipient = { ...stdRecipient, metadata: { ...stdRecipient.metadata, share_kind: "sos" } };
 const sosOwner = { ...sosRecipient, metadata: { ...sosRecipient.metadata, feed_audience: "owner" } };
 expect(presentFeedItem(stdRecipient).label).toBe("Ankit updated their location sharing with you");
 expect(presentFeedItem(stdOwner).label).toBe("You updated location sharing with Ankit");
 expect(presentFeedItem(sosRecipient).label).toBe("Emergency alert from Ankit updated");
 expect(presentFeedItem(sosOwner).label).toBe("Your emergency alert was updated");
});
