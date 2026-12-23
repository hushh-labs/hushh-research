import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const folder = join(process.cwd(), "components/gmail");

/** The words on a button, in JSX or in a string, that say an email goes out when it is pressed. */
const SENDS = /["'>]\s*(Send(?: (?:anyway|mine|now|it|email|reply|approved reply|follow-up))?)\s*["'<]/g;

it("sends an email only from a button that says Confirm and send", () => {
  const other = readdirSync(folder).filter((name) => name.endsWith(".tsx"))
    .flatMap((name) => [...readFileSync(join(folder, name), "utf8").matchAll(SENDS)].map(([, words]) => `${name}: ${words}`));
  expect(other).toEqual([]);
  for (const name of ["mail-composer.tsx", "gmail-information-requests-section.tsx"])
    expect(readFileSync(join(folder, name), "utf8")).toContain("Confirm and send");
});
