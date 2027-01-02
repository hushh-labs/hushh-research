// Plain words for a file or packet request's error codes. Kept free of
// other imports so the Drive packet list (Connectors pane and a person's
// profile) can use them without loading the file request dialog.

export const IDENTITY_REQUIRED = new Set([
  "verify_google_identity_required",
  "google_identity_required",
]);

/** Plain words for a file or packet request that did not go through; `fallback` covers anything unknown. */
export function fileRequestError(
  code: string,
  fallback = "Couldn't confirm sending. Try again.",
): string {
  if (IDENTITY_REQUIRED.has(code))
    return "Add a Google account once to receive original files.";
  switch (code) {
    case "identity_link_web_required":
      return "Open One on the web to add your Google account once.";
    case "identity_already_linked":
      return "That Google account belongs to another One account. Choose another.";
    case "identity_cancelled":
      return "Google verification was cancelled. No new request was sent.";
    case "identity_busy":
      return "Finish the verification already open, then retry.";
    case "identity_timeout":
      return "Google verification timed out. Close any open verification window, then retry.";
    case "identity_mismatch":
      return "Use the Google account linked to your One account.";
    case "native_identity_unavailable":
      return "Update the app to verify your Google account, then retry.";
    case "identity_popup_blocked":
      return "Allow the Google verification popup, then retry.";
    case "sharing_unavailable":
    case "connector_unavailable":
      return "File requests aren't available for this connection yet.";
    case "delivery_unavailable":
    case "delivery_schema_unavailable":
      return "Secure One links are unavailable. Try again later.";
    case "drive_delivery_unavailable":
      return "Google Drive delivery is currently unavailable. Choose One in-app delivery instead.";
    case "server_readable_copy_retired":
      return "Legacy background copies are retired. Approve this request using zero-knowledge sealed sharing inside One instead.";
    case "information_exchange_disabled":
      return "Unified information exchange is temporarily paused in this environment. Try again shortly.";
    case "delivery_actor_not_supported":
      return "Secure One links support personal requests. Choose Google Drive to request as a verified RIA.";
    case "connection_required":
      return "You need an active connection with this person.";
    case "request_changed":
      return "This request was already sent with different details. Start a new request.";
    case "price_changed":
      return "The owner changed the price. Review the updated quote before sending.";
    case "date_range_required":
      return "Choose a start and end date.";
    default:
      return fallback;
  }
}
