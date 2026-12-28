import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIST = path.join(HERE, "local-only-web-tests.txt");
const WEB_ROOT = path.resolve(HERE, "../..");

/** Exact paths only, so one line can never hide more than one file. */
export function readLocalOnlyWebTests(
  text = readFileSync(LIST, "utf8"),
  exists = (/** @type {string} */ file) => existsSync(path.join(WEB_ROOT, file)),
) {
  const files = new Set();
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [file, reason] = line.split("\t");
    const problem = !reason?.trim() ? "has no reason"
      : !/^[\w./-]+\.test\.tsx?$/.test(file) ? "is not an exact test path"
      : files.has(file) ? "is listed twice"
      : !exists(file) ? "does not exist"
      : "";
    if (problem) throw new Error(`local-only-web-tests.txt: ${file} ${problem}.`);
    files.add(file);
  }
  return [...files];
}

/** Hosted validation sets CI_VALIDATION_LEVEL; a local run keeps every test. */
export function localOnlyWebTests(env = process.env) {
  return ["focused", "release"].includes(env.CI_VALIDATION_LEVEL ?? "") ? readLocalOnlyWebTests() : [];
}
