/** Only select the blank editor. Never extract fields from a chat message. */
export function vaultAddIntent(text: string): "passkey" | "login" | null {
  const request = text.trim().replace(/\s+/g, " ")
    .replace(/^(?:hey )?one[,!]? /i, "")
    .replace(/^(?:(?:can|could|would|will) you |i (?:want|need|would like) to |i'd like to )/i, "")
    .replace(/^(?:please |pls )?(?:help me )?/i, "");
  if (!/^(?:add|save|store|keep|record|remember)\b/i.test(request)) return null;
  const item = /\b(pass[- ]?keys?|log[- ]?ins?|passwords?|sign[- ]?in credentials?)\b/i.exec(request);
  if (!item) return null;
  // Avoid taking over reminders, product questions, or instructions about a login UI.
  if (/\b(?:don't|never|not|disable|remove|reset|issue|button|form|page|support|field|screen|reminder|link|feature)\b/i.test(request)) return null;
  if (/\b(?:to|in|into|on|as|for|from) (?!((?:my |the )?(?:vault|secrets|one|hushh))\b)/i.test(request.slice(0, item.index))) return null;
  return /^pass[- ]?key/i.test(item[0]) ? "passkey" : "login";
}
