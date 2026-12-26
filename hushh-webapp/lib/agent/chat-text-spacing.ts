/**
 * Spacing in One's answers.
 *
 * Model text sometimes pads inline formatting: a wide or no-break space
 * before a bold word, a space after "(" or before "," around inline code or a
 * link. Wide spaces do not collapse in HTML, so they show as a gap of several
 * letters, and a padded code chip reads as "( name )". This remark plugin
 * tidies prose text only. Code, inline code and URLs keep their text exactly.
 */

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
};

// Formatting that sits inside a sentence.
const INLINE = new Set(["strong", "emphasis", "delete", "inlineCode", "link", "linkReference"]);
// Content whose text must stay exactly as written.
const VERBATIM = new Set(["code", "inlineCode", "html", "definition"]);

// No-break, en, em, thin, hair, narrow and ideographic spaces.
const WIDE_SPACE = /[  -   　]/g;
// Zero-width characters that only keep two spaces from collapsing.
const ZERO_WIDTH = /[​⁠﻿]/g;
const SPACE_RUN = /[ \t]{2,}/g;
const OPENER_THEN_SPACE = /([([{])[ \t]+$/;
const SPACE_THEN_CLOSER = /^[ \t]+(?=[)\]}.,;:!?])/;

function tidy(value: string): string {
  return value.replace(ZERO_WIDTH, "").replace(WIDE_SPACE, " ").replace(SPACE_RUN, " ");
}

function tidyChildren(parent: MdastNode): void {
  const children = parent.children;
  if (!children) return;
  children.forEach((child, index) => {
    if (child.type === "text" && typeof child.value === "string") {
      let value = tidy(child.value);
      if (INLINE.has(children[index + 1]?.type ?? "")) value = value.replace(OPENER_THEN_SPACE, "$1");
      if (INLINE.has(children[index - 1]?.type ?? "")) value = value.replace(SPACE_THEN_CLOSER, "");
      child.value = value;
      return;
    }
    if (!VERBATIM.has(child.type)) tidyChildren(child);
  });
}

/** A remark plugin: even spacing around bold words, inline code, links and punctuation. */
export function remarkChatTextSpacing() {
  return (tree: MdastNode) => tidyChildren(tree);
}
