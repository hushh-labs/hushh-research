// Only local worktrees may borrow a completed install. CI remains hermetic.
import { existsSync, lstatSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const target = join(root, "node_modules");
const source = process.argv[2];
const read = (file) => readFileSync(file, "utf8");
const manifest = read("package.json");
const lock = read("package-lock.json");

function matches(dir) {
  const marker = join(dir, "node_modules/.package-lock.json");
  if (!existsSync(marker) || !existsSync(join(dir, "package.json")) || !existsSync(join(dir, "package-lock.json")) ||
      manifest !== read(join(dir, "package.json")) ||
      lock !== read(join(dir, "package-lock.json"))) return false;
  const installed = JSON.parse(read(marker)).packages;
  const expected = JSON.parse(lock).packages;
  if (!installed || !expected) return false;
  const pkg = JSON.parse(manifest);
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (JSON.stringify(pkg[field]) !== JSON.stringify(expected[""]?.[field])) return false;
  }
  for (const [path, item] of Object.entries(installed)) {
    const entry = expected[path];
    if (!entry || ["version", "integrity", "resolved", "link"].some(k => item[k] !== entry[k])) return false;
  }
  return Object.entries(expected).every(([path, item]) =>
    !path || item.optional || (installed[path] && existsSync(join(dir, path))));
}

const targetInfo = lstatSync(target, { throwIfNoEntry: false });
if (targetInfo?.isSymbolicLink()) {
  if (!existsSync(target) || !source || !existsSync(join(source, "node_modules")) ||
      realpathSync(target) !== realpathSync(join(source, "node_modules")) || !matches(source)) {
    console.error("Shared dependency link does not match the current checkout.");
    process.exit(2);
  }
} else if (targetInfo) {
  if (!matches(root)) process.exit(1);
} else if (source && source !== root && existsSync(source) && matches(source)) {
  symlinkSync(realpathSync(join(source, "node_modules")), target, "dir");
} else {
  process.exit(1);
}
console.log("Reusing verified local dependencies.");
