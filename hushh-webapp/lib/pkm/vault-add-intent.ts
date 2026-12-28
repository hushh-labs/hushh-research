/** Only select the blank editor. Never extract fields from a chat message. */
export function vaultAddIntent(text: string): "passkey" | "login" | null {
  const request = text.trim().replace(/\s+/g, " ")
    .replace(/^(?:hey )?one[,!]? /i, "")
    .replace(/^(?:(?:can|could|would|will) you |i (?:want|need|would like) to |i'd like to )/i, "")
    .replace(/^(?:please |pls )?(?:help me )?/i, "");
  if (!/^(?:add|save|store|keep|record|remember)\b/i.test(request)) return null;
  const item = /\b(pass[- ]?keys?|log[- ]?ins?|passwords?|sign[- ]?in credentials?)\b/i.exec(request);
  if (!item) return null;
  // Avoid taking over reminders, calendar, email, task, product questions, or instructions about a login UI.
  if (/\b(?:don't|never|not|disable|remove|reset|issue|button|form|page|support|field|screen|reminder|reminders|link|feature|calendar|schedule|scheduled|scheduling|event|events|meeting|meetings|appointment|appointments|email|emails|mail|gmail|draft|task|tasks|todo|to-do|rotation|tomorrow|tonight|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(request)) return null;
  if (/\b(?:to|in|into|on|as|for|from) (?!((?:my |the )?(?:vault|secrets?|one|hushh|hussh))\b)/i.test(request.slice(0, item.index))) return null;
  if (/\b(?:to|into|as) (?!((?:my |the )?(?:vault|secrets?|one|hushh|hussh))\b)/i.test(request.slice(item.index + item[0].length))) return null;
  return /^pass[- ]?key/i.test(item[0]) ? "passkey" : "login";
}
