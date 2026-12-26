import type { Locator } from "@playwright/test";

/** How tall the area that activates a control is, including any invisible reach. */
export function touchHeight(control: Locator) {
  return control.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const x = box.x + box.width / 2;
    const middle = box.y + box.height / 2;
    const hits = (y: number) => node.contains(document.elementFromPoint(x, y));
    if (!hits(middle)) return 0;
    let top = middle;
    let bottom = middle;
    while (middle - top < 60 && hits(top - 0.5)) top -= 0.5;
    while (bottom - middle < 60 && hits(bottom + 0.5)) bottom += 0.5;
    return bottom - top;
  });
}
