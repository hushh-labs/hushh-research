/** The last part of a scrolling window fades out, so a line there is hard to read. As tall as `--infinity-bottom-span`. */
const FADE = 40;

/** What decides where a line of text ends. */
const SHAPE = ["boxSizing", "width", "padding", "border", "font", "letterSpacing", "lineHeight", "whiteSpace", "overflowWrap", "wordBreak", "tabSize"] as const;

/** How far down the field the line with the caret ends. A text field does not say, so a copy of its words does. */
function caretBottom(field: HTMLTextAreaElement) {
  const copy = document.createElement("div");
  const shape = getComputedStyle(field);
  for (const name of SHAPE) copy.style[name] = shape[name];
  Object.assign(copy.style, { position: "absolute", visibility: "hidden", insetBlockStart: "0" });
  copy.textContent = field.value.slice(0, field.selectionEnd);
  const caret = document.createElement("span");
  caret.textContent = "\u200b";
  copy.append(caret);
  field.after(copy);
  const bottom = caret.offsetTop + caret.offsetHeight;
  copy.remove();
  return bottom - field.scrollTop;
}

/**
 * Keeps the line being written on screen when the keyboard makes its window shorter or the text grows.
 * The iPhone app does not do that by itself. Returns what stops it.
 */
export function keepCaretInView(field: HTMLTextAreaElement): () => void {
  let view = field.parentElement;
  while (view && !/auto|scroll/.test(getComputedStyle(view).overflowY)) view = view.parentElement;
  if (!view || typeof ResizeObserver === "undefined") return () => undefined;
  const scroller = view;
  const watch = new ResizeObserver(() => {
    if (document.activeElement !== field || field.readOnly) return;
    const hidden = field.getBoundingClientRect().top + caretBottom(field) + FADE - scroller.getBoundingClientRect().bottom;
    if (hidden > 0) scroller.scrollTop += hidden;
  });
  watch.observe(scroller);
  watch.observe(field);
  return () => watch.disconnect();
}
