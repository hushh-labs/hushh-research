/**
 * Native Capacitor shell callout & browser-menu suppression guard.
 *
 * Inside iOS WKWebView and Android WebView, pressing and holding non-editable
 * chrome, links, or images must never pop webpage-style browser sheets
 * ("Open Link", "Add to Reading List", "Copy Link Address", "Save Image") or
 * start browser drag ghosts.
 *
 * The listener runs in the document bubble phase so intentional React
 * `onContextMenu` handlers (One chat message hold sheet, Direct Messages /
 * Circle chat action menus, feed/calendar confirmation menus) always run first.
 * Editable controls and explicitly selectable content keep native selection
 * and Cut/Copy/Paste workflows intact.
 */

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

const NATIVE_NO_CALLOUT_CONTROL_SELECTOR = [
  "a",
  "button",
  "img",
  "svg",
  "picture",
  "video",
  "canvas",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="checkbox"]',
].join(", ");

const NATIVE_NON_SELECTABLE_SELECTOR = '.select-none, [data-native-selectable="false"]';

const NATIVE_SELECTABLE_TEXT_SELECTOR = [
  ".select-text",
  ".select-all",
  '[data-native-selectable="true"]',
  "pre",
  "[data-agent-code-scroll]",
  "[data-vault-recovery-code]",
  '[data-testid="secret-revealed-value"]',
  '[data-testid="secret-share-decrypted"] dd',
  '[data-testid="secret-share-decrypted"] p',
  "[data-agent-response-bubble]",
  '[data-one-chat-bubble="user"]:not([data-chat-bubble="true"])',
].join(", ");

const NATIVE_NO_DRAG_SELECTOR = "img, a, svg, picture, video";

function resolveElementTarget(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object" || !("nodeType" in target)) {
    return null;
  }
  const node = target as Node;
  if (node.nodeType === 1) return node as Element;
  if (node.nodeType === 3) return node.parentElement;
  return null;
}

export function isEditableElement(element: Element): boolean {
  const editable = element.closest(
    'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
  if (!editable) return false;
  if (editable.tagName === "TEXTAREA") {
    return !(editable as HTMLTextAreaElement).disabled;
  }
  if (editable.tagName === "INPUT") {
    const input = editable as HTMLInputElement;
    if (input.disabled) return false;
    const type = (input.getAttribute("type") || "text").trim().toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return true;
}

export function shouldAllowNativeContextMenu(target: EventTarget | null): boolean {
  const element = resolveElementTarget(target);
  if (!element) return false;
  if (isEditableElement(element)) return true;
  if (element.closest(NATIVE_NO_CALLOUT_CONTROL_SELECTOR)) return false;
  if (element.closest(NATIVE_NON_SELECTABLE_SELECTOR)) return false;
  return Boolean(element.closest(NATIVE_SELECTABLE_TEXT_SELECTOR));
}

export function shouldPreventNativeDragStart(target: EventTarget | null): boolean {
  const element = resolveElementTarget(target);
  if (!element) return false;
  if (element.closest('[draggable="true"]')) return false;
  return Boolean(element.closest(NATIVE_NO_DRAG_SELECTOR));
}

export function isNativeShellDocument(doc: Document | null = typeof document !== "undefined" ? document : null): boolean {
  if (!doc) return false;
  const root = doc.documentElement;
  if (root.classList.contains("native-ios") || root.classList.contains("native-android")) {
    return true;
  }
  const cap = (doc.defaultView as { Capacitor?: { isNativePlatform?: () => boolean } } | null)?.Capacitor;
  return Boolean(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
}

export function installNativeCalloutGuard(doc: Document = document): () => void {
  const handleContextMenu = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (!isNativeShellDocument(doc)) return;
    if (!shouldAllowNativeContextMenu(event.target)) {
      event.preventDefault();
    }
  };

  const handleDragStart = (event: DragEvent) => {
    if (event.defaultPrevented) return;
    if (!isNativeShellDocument(doc)) return;
    if (shouldPreventNativeDragStart(event.target)) {
      event.preventDefault();
    }
  };

  doc.addEventListener("contextmenu", handleContextMenu);
  doc.addEventListener("dragstart", handleDragStart);

  return () => {
    doc.removeEventListener("contextmenu", handleContextMenu);
    doc.removeEventListener("dragstart", handleDragStart);
  };
}
