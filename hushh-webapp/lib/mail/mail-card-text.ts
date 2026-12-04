/**
 * Words on a follow-up card are addressed to the person reading it. A reason written as "asked the
 * owner to send" reads as "asked you to send", so no card ever calls its own reader "the owner".
 * Only these plain phrasings are changed; anything else is shown as it was written.
 */
export function readerWording(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    // Possessives first, so "to the owner's inbox" is never half-changed by the plain phrasings below.
    .replace(/(^|[.!?]\s+)the owner['’]s\b/gi, "$1Your")
    .replace(/\bthe owner['’]s\b/gi, "your")
    .replace(/\b(asked|told|needs?|wants?|requested|requires?|expects?|reminded|invited|for|from|by|with|to|of|on|about) the owner\b(?!['’]s)/gi, "$1 you")
    .replace(/(^|[.!?]\s+)the owner\b(?!['’]s)/gi, "$1You");
}
