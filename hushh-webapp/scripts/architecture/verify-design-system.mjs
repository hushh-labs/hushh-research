#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const coreOnly = process.argv.includes("--core");

const STOCK_UI_FILES = new Set([
  "accordion.tsx",
  "alert-dialog.tsx",
  "alert.tsx",
  "aspect-ratio.tsx",
  "avatar.tsx",
  "badge.tsx",
  "breadcrumb.tsx",
  "button-group.tsx",
  "button.tsx",
  "calendar.tsx",
  "card.tsx",
  "carousel.tsx",
  "chart.tsx",
  "checkbox.tsx",
  "collapsible.tsx",
  "combobox.tsx",
  "command.tsx",
  "dialog.tsx",
  "drawer.tsx",
  "dropdown-menu.tsx",
  "empty.tsx",
  "field.tsx",
  "hover-card.tsx",
  "input-group.tsx",
  "input-otp.tsx",
  "input.tsx",
  "kbd.tsx",
  "label.tsx",
  "pagination.tsx",
  "popover.tsx",
  "progress.tsx",
  "radio-group.tsx",
  "scroll-area.tsx",
  "select.tsx",
  "separator.tsx",
  "sheet.tsx",
  "sidebar.tsx",
  "skeleton.tsx",
  "slider.tsx",
  "sonner.tsx",
  "spinner.tsx",
  "switch.tsx",
  "table.tsx",
  "tabs.tsx",
  "textarea.tsx",
  "tooltip.tsx",
]);

const restrictedUiImports = [
  "@/components/app-ui/",
  "@/components/consent/",
  "@/components/finance/",
  "@/components/kai/",
  "@/components/labs/",
  "@/components/profile/",
  "@/components/ria/",
  "@/lib/services/",
  "@/lib/notifications/",
  "@/lib/persona/",
  "@/lib/vault/",
];

const restrictedMorphyImports = [
  "@/components/app-ui/",
  "@/components/consent/",
  "@/components/finance/",
  "@/components/kai/",
  "@/components/labs/",
  "@/components/profile/",
  "@/components/ria/",
];

const deprecatedImports = [
  "@hushh/morphy/ui/tabs",
];

const requiredDocs = [
  "docs/profile-management-design-rules.md",
];

function listFiles(dir, matcher = () => true) {
  const result = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".next-prod") {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (matcher(fullPath)) {
        result.push(fullPath);
      }
    }
  };
  visit(dir);
  return result.sort();
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function toRepoPath(filePath) {
  return path.relative(repoRoot, filePath).replaceAll(path.sep, "/");
}

const failures = [];

function hasAccessibleHeading(source) {
  return /<h[1-6]\b/.test(source) ||
    (source.includes('role="heading"') && source.includes("aria-level"));
}

for (const requiredDoc of coreOnly ? [] : requiredDocs) {
  const fullPath = path.join(repoRoot, requiredDoc);
  if (!fs.existsSync(fullPath)) {
    failures.push(`missing required design-system policy doc: ${requiredDoc}`);
  }
}

const uiDir = path.join(repoRoot, "components/ui");
const actualUiFiles = fs
  .readdirSync(uiDir)
  .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
  .sort();

for (const file of actualUiFiles) {
  if (!STOCK_UI_FILES.has(file)) {
    failures.push(`components/ui contains a non-contract file: ${file}`);
  }
}

const uiSources = listFiles(uiDir, (filePath) => /\.(ts|tsx)$/.test(filePath));
for (const filePath of uiSources) {
  const source = read(filePath);
  for (const restrictedImport of restrictedUiImports) {
    if (source.includes(restrictedImport)) {
      failures.push(
        `${toRepoPath(filePath)} imports forbidden app-specific code from ${restrictedImport}`
      );
    }
  }
}

const morphyDir = path.join(repoRoot, "packages/morphy/src");
const morphySources = listFiles(morphyDir, (filePath) => /\.(ts|tsx)$/.test(filePath));
for (const filePath of morphySources) {
  const source = read(filePath);
  for (const restrictedImport of restrictedMorphyImports) {
    if (source.includes(restrictedImport)) {
      failures.push(
        `${toRepoPath(filePath)} imports feature/app-ui code from ${restrictedImport}`
      );
    }
  }
}

const appSources = listFiles(repoRoot, (filePath) =>
  (coreOnly ? /\.(ts|tsx)$/ : /\.(ts|tsx|md)$/).test(filePath),
);
for (const filePath of appSources) {
  const source = read(filePath);
  for (const deprecatedImport of deprecatedImports) {
    if (source.includes(deprecatedImport)) {
      failures.push(`${toRepoPath(filePath)} references deprecated path ${deprecatedImport}`);
    }
  }
}

const profileWorkspacePath = path.join(
  repoRoot,
  "components/profile/profile-workspace-page.tsx",
);
const profileWorkspaceSource = read(profileWorkspacePath);
if (profileWorkspaceSource.includes("PageSectionSwitcher")) {
  failures.push(
    "components/profile/profile-workspace-page.tsx must not use PageSectionSwitcher for primary profile navigation",
  );
}

const pkmManagerPath = path.join(repoRoot, "components/profile/pkm-data-manager.tsx");
const pkmManagerSource = read(pkmManagerPath);
if (!coreOnly && pkmManagerSource.includes("SummaryTile")) {
  failures.push("components/profile/pkm-data-manager.tsx must not define or use SummaryTile KPI strips");
}

const rosterPath = "components/dashboard/one-agent-roster.tsx";
const rosterSource = read(path.join(repoRoot, rosterPath));
const hasDirectLabel = /<section\b[^>]*aria-label="One agents"/.test(
  rosterSource,
);
const hasHeadingLabel =
  /<section\b[^>]*aria-labelledby="one-agents-heading"/.test(rosterSource) &&
  /<PageTitle\b[^>]*id="one-agents-heading"[^>]*>\s*Agents\b/.test(
    rosterSource,
  );
if (!hasDirectLabel && !hasHeadingLabel) {
  failures.push(
    `${rosterPath}: root launcher must have an accessible agents label or linked heading`,
  );
}

const settingsUiPath = path.join(repoRoot, "components/app-ui/settings-ui.tsx");
const settingsUiSource = read(settingsUiPath);
if (!coreOnly && settingsUiSource.includes("<h2")) {
  failures.push(
    "components/app-ui/settings-ui.tsx must not render SettingsGroup titles as h2; body section headings use the compact settings scale"
  );
}
if (!hasAccessibleHeading(settingsUiSource)) {
  failures.push(
    "components/app-ui/settings-ui.tsx must expose SettingsGroup titles as accessible compact headings"
  );
}
if (!coreOnly && !settingsUiSource.includes("gap-x-2")) {
  failures.push(
    "components/app-ui/settings-ui.tsx must keep SettingsGroup eyebrow inline with the title, not as a separate page-header line"
  );
}

const pageSectionsPath = path.join(repoRoot, "components/app-ui/page-sections.tsx");
const pageSectionsSource = read(pageSectionsPath);
const sectionHeaderStart = pageSectionsSource.indexOf("export function SectionHeader");
const sectionHeaderEnd = pageSectionsSource.indexOf("export function ContentSurface");
const sectionHeaderSource =
  sectionHeaderStart >= 0 && sectionHeaderEnd > sectionHeaderStart
    ? pageSectionsSource.slice(sectionHeaderStart, sectionHeaderEnd)
    : "";
if (!sectionHeaderSource) {
  failures.push("components/app-ui/page-sections.tsx must define the shared SectionHeader primitive");
}
if (!coreOnly && sectionHeaderSource.includes("<h2")) {
  failures.push(
    "components/app-ui/page-sections.tsx must not render SectionHeader titles as h2; body section headings use the compact section scale"
  );
}
if (!hasAccessibleHeading(sectionHeaderSource)) {
  failures.push(
    "components/app-ui/page-sections.tsx must expose SectionHeader titles as accessible compact headings"
  );
}

if (failures.length > 0) {
  console.error("Design-system verification failed:\n");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log("Design-system verification passed.");
