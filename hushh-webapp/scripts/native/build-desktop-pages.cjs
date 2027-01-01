/** Builds the pages the desktop app carries, on any system. */
const { existsSync } = require("node:fs");
const path = require("node:path");

process.chdir(path.join(__dirname, "../.."));
Object.assign(process.env, { CAPACITOR_BUILD: "true", DESKTOP_BUILD: "true" });

// On Windows, Next.js compares these paths with ones that have backslashes, so it finds no page.
if (process.platform === "win32") {
  const file = require.resolve("next/dist/lib/resolve-build-paths");
  const original = require(file);
  const windows = (paths) => paths.map((one) => one.replaceAll("/", "\\"));
  require.cache[file].exports = {
    ...original,
    resolveBuildPaths: async (...args) => {
      const { appPaths, pagePaths } = await original.resolveBuildPaths(...args);
      return { appPaths: windows(appPaths), pagePaths: windows(pagePaths) };
    },
  };
}

// A build without pages still ends well, and would make an empty app.
process.on("exit", (code) => {
  if (code || existsSync("out/one/index.html")) return;
  console.error("The build made no pages for One.");
  process.exitCode = 1;
});

process.argv = [process.argv[0], "next", "build", "--webpack", "--debug-build-paths", "app/**/page.tsx,!app/api/**"];
require("next/dist/bin/next");
