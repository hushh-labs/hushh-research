#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Runs One desktop's end-to-end tests. `npm run e2e -- --help` says how, README.md says the rest. */

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, chownSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, cpus, release, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { broken, comparison } from "./harness/table.mjs";

const HELP = `npm run e2e                          every area that needs no AI, about a minute
npm run e2e -- tasks history         only these areas
npm run e2e -- speed --model FILE    with a real model on this computer, free
npm run e2e -- --list                the areas, and which AI each one uses
npm run e2e -- --compare             the last two runs side by side, or name two run folders

--app FILE       an installed or packaged One, instead of this code. Without --model only areas that need no answers
--model FILE     a .gguf file. With it, the areas "answers" and "speed" run too
--cloud          also allow areas that use paid cloud AI
--online         also allow tests that need the internet
--profile DIR    only tests that need an account, with a folder where a test account signed in before
--repeat N       every test N times, for steadier numbers
--window=X,Y     where to open the window, for example on a second screen`;

const here = import.meta.dirname;
const desktop = path.dirname(here);
const areas = readdirSync(path.join(here, "areas")).map((file) => file.replace(".spec.ts", ""));
const needsModel = areas.filter((area) => /area\("local"/.test(readFileSync(path.join(here, "areas", `${area}.spec.ts`), "utf8")));
const results = path.join(here, "results");
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const { values: options, positionals: wanted } = parseArgs({
  allowPositionals: true,
  options: {
    app: { type: "string" },
    model: { type: "string" },
    cloud: { type: "boolean" },
    online: { type: "boolean" },
    repeat: { type: "string", default: "1" },
    profile: { type: "string" },
    window: { type: "string" },
    list: { type: "boolean" },
    compare: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (options.help) {
  console.log(HELP);
  process.exit();
}
if (options.compare) {
  const runs = wanted.length ? wanted : readdirSync(results).sort().slice(-2).map((run) => path.join(results, run));
  if (runs.length !== 2) fail("There have to be two runs to compare.");
  const [before, after] = runs.map((run) => JSON.parse(readFileSync(path.join(run, "results.json"), "utf8")));
  for (const what of ["computer", "model", "app"])
    if (before.about[what] !== after.about[what])
      console.log(`Not the same ${what}: "${before.about[what]}" and "${after.about[what]}".`);
  for (const name of broken(before, after)) console.log(`BROKEN: ${name}`);
  console.log(`\n${comparison(before, after)}`);
  process.exit();
}

const unknown = wanted.filter((area) => !areas.includes(area));
if (unknown.length) fail(`No such area: ${unknown.join(", ")}. There are: ${areas.join(", ")}.`);
const missing = wanted.filter((area) => needsModel.includes(area));
if (missing.length && !options.model && !options.list)
  fail(`${missing.join(" and ")} need a real model: add --model and a .gguf file. It runs on this computer and costs nothing.`);

if (options.profile && !existsSync(options.profile)) fail(`There is no folder at ${options.profile}.`);
if (options.profile && !process.env.ONE_E2E_VAULT_PASSWORD) fail("Put the vault password of that account in ONE_E2E_VAULT_PASSWORD.");
const screen = process.platform === "linux" && !process.env.DISPLAY && !options.list ? await openScreen() : null;

const SYSTEMS = { darwin: "mac", win32: "win", linux: "linux" };
const name = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
const folder = path.join(results, name);
const work = options.list ? tmpdir() : mkdtempSync(path.join(tmpdir(), "one-e2e-"));
const profile = options.profile ? path.resolve(options.profile) : path.join(work, "profile");
const git = (...args) => execFileSync("git", args, { cwd: desktop, encoding: "utf8" }).trim();
let started = { command: "", args: [] };

if (!options.list) {
  mkdirSync(folder, { recursive: true });
  if (!options.profile) prepareProfile();
  started = options.app ? installedApp() : appFromHere();
  if (process.getuid?.() === 0) [work, profile].forEach(giveAway);
}

const without = ["@local-ai", "@cloud-ai"];
if (options.model) without.splice(0, 1, "@scripted");
if (options.app && !options.model) without.push("@answers");
if (options.cloud) without.splice(without.indexOf("@cloud-ai"), 1);
without.push(options.online || options.profile ? "@offline" : "@online");
if (!options.profile) without.push("@account");
if (options.list) without.length = 0;

const run = {
  folder: options.list ? work : folder,
  profile,
  ...started,
  model: options.model ?? null,
  about: {
    app: options.app ? path.basename(options.app) : "from this code",
    commit: `${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain", "--", "..") ? " with changes" : ""}`,
    model: options.model ? path.basename(options.model) : options.app ? "none" : "scripted",
    computer: `${process.platform} ${release()} ${arch()}, ${cpus()[0].model.trim()} x${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GB`,
    ...(options.list && { listOnly: true }),
  },
};
const playwright = path.join(path.dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json")), "cli.js");
const status = await runUntilDone(
  process.execPath,
  [
    playwright,
    "test",
    `--config=${path.join(here, "playwright.config.ts")}`,
    `--repeat-each=${options.repeat}`,
    ...(options.profile ? ["--grep=@account"] : []),
    ...(without.length ? [`--grep-invert=${without.join("|")}`] : []),
    ...(options.list ? ["--list", "--reporter=./harness/report.ts"] : []),
    ...wanted.map((area) => `${area}.spec.ts`),
  ],
  { cwd: here, env: { ...process.env, ONE_E2E: JSON.stringify(run) } },
);
if (!options.list) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
screen?.kill();
process.exit(status);

/** A screen in memory, for a computer without one. */
async function openScreen() {
  const screen = spawn("Xvfb", ["-displayfd", "3", "-ac", "-screen", "0", "1400x1000x24"], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  screen.once("error", () => fail("There is no screen here. Install xvfb."));
  const [number] = await once(screen.stdio[3], "data");
  process.env.DISPLAY = `:${String(number).trim()}`;
  return screen;
}

/** Passes Ctrl+C and a time limit on, so the app is closed too. */
async function runUntilDone(command, args, settings) {
  const child = spawn(command, args, { stdio: "inherit", ...settings });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill("SIGINT"));
  const [code] = await once(child, "exit");
  return code ?? 1;
}

/** A new person's data folder, with only the model in it. */
function prepareProfile() {
  const models = path.join(profile, "models");
  mkdirSync(models, { recursive: true });
  if (options.window) {
    const [x, y] = options.window.split(",").map(Number);
    if (![x, y].every(Number.isInteger)) fail("--window takes two whole numbers, such as 1920,0.");
    writeFileSync(path.join(profile, "window.json"), JSON.stringify({ x, y, width: 1200, height: 820, maximized: false }));
  }
  const list = JSON.parse(readFileSync(path.join(desktop, "models/list.json"), "utf8"));
  const small = list.at(-1);
  if (!options.model) {
    writeFileSync(path.join(models, `${small.sha256}.gguf`), "");
    return select(small);
  }
  const file = path.resolve(options.model);
  if (!existsSync(file)) fail(`There is no model at ${file}.`);
  const { size } = statSync(file);
  // One's own models are known by their size. Any other file runs too, under its own name.
  const known = list.find(({ bytes, extraFiles }) => bytes === size && !extraFiles);
  const model = known ?? { id: path.basename(file, ".gguf"), sha256: "0".repeat(64), bytes: size };
  if (!known) writeFileSync(path.join(models, `${small.sha256}.gguf`), "");
  const place = path.join(models, `${model.sha256}.gguf`);
  if (process.platform === "win32") {
    try {
      linkSync(file, place);
    } catch {
      fail(`Put the model on the same drive as ${tmpdir()}.`);
    }
  } else symlinkSync(file, place);
  select(model);

  function select({ id, sha256, bytes, reasoningEffort }) {
    writeFileSync(path.join(models, "selected.json"), JSON.stringify({ id, sha256, bytes, reasoningEffort }));
  }
}

function installedApp() {
  let file = path.resolve(options.app);
  if (file.endsWith(".app")) {
    const inside = path.join(file, "Contents/MacOS");
    file = path.join(inside, readdirSync(inside)[0]);
  }
  if (!existsSync(file)) fail(`There is no app at ${file}.`);
  return { command: file, args: [] };
}

/** Builds the app's own code and uses the pages that `npm run desktop:build` made. */
function appFromHere() {
  const pages = path.join(desktop, "../out");
  if (!existsSync(path.join(pages, "index.html"))) fail("One's pages are missing. Run `npm run desktop:build` in hushh-webapp first, about 8 minutes.");
  warnAboutOldPages(pages);
  execFileSync(process.execPath, [path.join(desktop, "scripts/build.mjs")], { stdio: "inherit" });
  const command = createRequire(path.join(desktop, "package.json"))("electron");
  if (options.model) {
    if (!existsSync(path.join(desktop, "engine"))) fail("The model server is missing. Run `npm run engine` first.");
    return { command, args: [desktop] };
  }
  if (process.platform === "win32") fail("The scripted model needs a Mac or Linux. On Windows, add --model and a .gguf file.");
  // The same app beside another model server.
  const app = path.join(work, "app/desktop");
  const engine = path.join(app, "engine", `${SYSTEMS[process.platform]}-${arch()}`);
  mkdirSync(engine, { recursive: true });
  cpSync(path.join(desktop, "package.json"), path.join(app, "package.json"));
  cpSync(path.join(here, "harness/scripted-model.mjs"), path.join(engine, "llama-server"));
  chmodSync(path.join(engine, "llama-server"), 0o755);
  symlinkSync(path.join(desktop, "out"), path.join(app, "out"));
  symlinkSync(pages, path.join(work, "app/out"));
  symlinkSync(path.join(desktop, "../assets"), path.join(work, "app/assets"));
  return { command, args: [app] };
}

function warnAboutOldPages(pages) {
  const built = statSync(path.join(pages, "index.html")).mtimeMs;
  const newer = ["app", "components", "lib"].flatMap((part) =>
    readdirSync(path.join(desktop, "..", part), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(tsx?|css)$/.test(entry.name) && !/\.test\./.test(entry.name))
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => statSync(file).mtimeMs > built),
  );
  if (newer.length)
    console.warn(`These pages are older than ${newer.length} changed file(s), such as ${path.relative(path.join(desktop, ".."), newer[0])}. If you changed a screen, run \`npm run desktop:build\` in hushh-webapp first.\n`);
}

/** The app doesn't run as root, so in a container its files go to another user. */
function giveAway(place) {
  if (lstatSync(place).isSymbolicLink()) return;
  chownSync(place, 65534, 65534);
  if (statSync(place).isDirectory()) for (const entry of readdirSync(place)) giveAway(path.join(place, entry));
}
