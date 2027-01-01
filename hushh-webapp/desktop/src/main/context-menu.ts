// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { clipboard, Menu } from "electron";
import type { ContextMenuParams, MenuItemConstructorOptions, WebContents } from "electron";

/** The right-click menu a browser gives for free, with spelling. */
export function addContextMenu(contents: WebContents) {
  contents.on("context-menu", (_event, params) => {
    const items = contextMenu(contents, params);
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
}

function contextMenu(contents: WebContents, params: ContextMenuParams) {
  const { editFlags, isEditable, misspelledWord } = params;
  const items: MenuItemConstructorOptions[] = params.dictionarySuggestions.map((word) => ({
    label: word,
    click: () => contents.replaceMisspelling(word),
  }));
  if (misspelledWord) {
    const learn = () => contents.session.addWordToSpellCheckerDictionary(misspelledWord);
    items.push({ label: "Add to dictionary", click: learn }, { type: "separator" });
  }
  if (isEditable) items.push({ role: "cut", enabled: editFlags.canCut });
  if (isEditable || params.selectionText) items.push({ role: "copy", enabled: editFlags.canCopy });
  if (isEditable) items.push({ role: "paste", enabled: editFlags.canPaste }, { role: "selectAll" });
  if (/^https?:/.test(params.linkURL))
    items.push({ label: "Copy link", click: () => void clipboard.writeText(params.linkURL) });
  if (params.mediaType === "image")
    items.push(
      { label: "Copy image", click: () => contents.copyImageAt(params.x, params.y) },
      { label: "Save image", click: () => contents.downloadURL(params.srcURL) },
    );
  return items;
}
