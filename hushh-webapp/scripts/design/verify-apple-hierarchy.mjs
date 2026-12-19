#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const failures = [];

function read(repoPath) {
  return fs.readFileSync(path.join(repoRoot, repoPath), "utf8");
}

function expectIncludes(repoPath, needle, message) {
  if (!read(repoPath).includes(needle)) {
    failures.push(`${repoPath}: ${message}`);
  }
}

function expectNotIncludes(repoPath, needle, message) {
  if (read(repoPath).includes(needle)) {
    failures.push(`${repoPath}: ${message}`);
  }
}

const typographySource = read("components/app-ui/typography.tsx");
for (const exportName of [
  "LargeTitle",
  "PageTitle",
  "AgentTitle",
  "PageSubtitle",
  "MajorSectionTitle",
  "SectionTitle",
  "SectionLabel",
  "GroupLabel",
  "Headline",
  "CardTitle",
  "BodyText",
  "RowLabel",
  "MediumRowLabel",
  "RowDescription",
  "SupportingText",
  "Footnote",
  "TrailingValue",
  "TrailingAction",
  "FormLabel",
  "InputValue",
  "HelperText",
  "StatusText",
  "ButtonLabel",
  "CompactButtonLabel",
  "EyebrowText",
  "TabLabel",
  "AgentTabLabel",
  "CaptionText",
  "LegalText",
]) {
  if (!typographySource.includes(`export function ${exportName}`)) {
    failures.push(
      `components/app-ui/typography.tsx: missing semantic role primitive ${exportName}`,
    );
  }
}

const globals = read("app/globals.css");
for (const [token, value] of [
  ["--app-input-radius", "var(--app-radius-pill)"],
  ["--app-form-field-gap", "6px"],
  ["--app-form-related-gap", "4px"],
  ["--app-form-section-gap", "16px"],
]) {
  if (!globals.includes(`${token}: ${value};`)) {
    failures.push(`app/globals.css: ${token} must stay ${value}`);
  }
}

for (const repoPath of [
  "components/ui/input.tsx",
  "components/ui/input-group.tsx",
  "components/ui/textarea.tsx",
  "components/ui/select.tsx",
  "components/ui/combobox.tsx",
  "components/ui/command.tsx",
]) {
  expectIncludes(
    repoPath,
    "rounded-[var(--app-input-radius)]",
    "core field surfaces must use the shared capsule input radius",
  );
}

for (const [token, value] of [
  ["--type-large-page-title-size", "28px"],
  ["--type-large-page-title-line", "34px"],
  ["--type-large-page-title-weight", "600"],
  ["--type-large-page-title-tracking", "normal"],
  ["--type-page-title-size", "28px"],
  ["--type-page-title-line", "34px"],
  ["--type-page-title-weight", "600"],
  ["--type-page-title-tracking", "normal"],
  ["--type-agent-title-size", "28px"],
  ["--type-agent-title-line", "34px"],
  ["--type-agent-title-weight", "600"],
  ["--type-agent-title-tracking", "normal"],
  ["--type-major-section-title-size", "20px"],
  ["--type-major-section-title-line", "25px"],
  ["--type-major-section-title-weight", "600"],
  ["--type-major-section-title-tracking", "normal"],
  ["--type-section-title-weight", "600"],
  ["--type-card-title-size", "20px"],
  ["--type-card-title-line", "25px"],
  ["--type-card-title-weight", "400"],
  ["--type-card-title-tracking", "normal"],
  ["--type-page-subtitle-size", "15px"],
  ["--type-page-subtitle-line", "20px"],
  ["--type-section-label-size", "15px"],
  ["--type-section-label-line", "20px"],
  ["--type-section-label-weight", "600"],
  ["--type-section-label-tracking", "normal"],
  ["--type-row-label-size", "14px"],
  ["--type-row-label-weight", "550"],
  ["--type-row-label-line", "22px"],
  ["--type-row-label-tracking", "normal"],
  ["--type-row-description-size", "13px"],
  ["--type-row-description-line", "18px"],
  ["--type-row-description-tracking", "0"],
  ["--type-input-value-size", "17px"],
  ["--type-input-value-line", "22px"],
  ["--type-helper-text-size", "13px"],
  ["--type-helper-text-line", "18px"],
  ["--type-helper-text-tracking", "0"],
  ["--type-legal-text-size", "11px"],
  ["--type-legal-text-line", "15px"],
  ["--type-tab-label-size", "11px"],
  ["--type-tab-label-line", "13px"],
  ["--type-tab-label-weight", "550"],
  ["--type-agent-tab-label-size", "15px"],
  ["--type-agent-tab-label-line", "20px"],
  ["--type-agent-tab-label-weight", "550"],
  ["--type-agent-tab-label-tracking", "normal"],
  ["--app-card-radius-compact", "16px"],
  ["--app-card-radius-standard", "18px"],
  ["--app-card-radius-feature", "20px"],
]) {
  if (!globals.includes(`${token}: ${value};`)) {
    failures.push(`app/globals.css: ${token} must stay ${value}`);
  }
}

if (!/\.type-caption\s*\{[^}]*text-transform:\s*none;/s.test(globals)) {
  failures.push(
    "app/globals.css: legacy type-caption must preserve natural casing",
  );
}

if (!globals.includes(".app-page-shell")) {
  failures.push(
    "app/globals.css: app shell must keep scoped readable-text guardrails",
  );
}

expectIncludes(
  "app/globals.css",
  '--font-family-product: "Google Sans Flex", "Google Sans Flex Fallback", system-ui, sans-serif;',
  "product UI must use self-hosted Google Sans Flex (SIL OFL 1.1)",
);
expectIncludes(
  "app/globals.css",
  "--font-app-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;",
  "uppercase metadata and code must use the system monospace stack",
);
expectIncludes(
  "tailwind.config.ts",
  'mono: ["var(--font-app-mono)"]',
  "Tailwind monospace must resolve to the product mono token",
);
if (!fs.existsSync(path.join(repoRoot, "public/fonts/GoogleSansFlex/google-sans-flex-latin-variable.woff2"))) {
  failures.push("public/fonts/GoogleSansFlex/google-sans-flex-latin-variable.woff2: shipped Google Sans Flex variable font face is missing");
}
if (!fs.existsSync(path.join(repoRoot, "public/fonts/GoogleSansFlex/OFL.txt"))) {
  failures.push("public/fonts/GoogleSansFlex/OFL.txt: Google Sans Flex SIL OFL 1.1 license notice is missing");
}
for (const weight of [400, 600, 700]) {
  for (const style of ["normal", "italic"]) {
    const fontPath = `public/fonts/PlusJakartaSans/plus-jakarta-sans-latin-${weight}-${style}.woff2`;
    if (!fs.existsSync(path.join(repoRoot, fontPath))) {
      failures.push(`${fontPath}: shipped wordmark font face is missing`);
    }
  }
}
expectNotIncludes(
  "app/globals.css",
  '--font-family-product:\n    -apple-system, BlinkMacSystemFont, "Plus Jakarta Sans"',
  "product UI must not prefer the Apple/system font stack",
);

for (const repoPath of [
  "components/app-ui/settings-ui.tsx",
  "components/app-ui/page-sections.tsx",
  "components/feed/feed-page.tsx",
  "components/one-location/redesign/check-in-flow.tsx",
  "components/one-location/activity-dashboard.tsx",
  "components/ria/onboarding/onboarding-step-services.tsx",
]) {
  expectIncludes(
    repoPath,
    "SectionLabel",
    "section headings must route through the shared SectionLabel role",
  );
  expectNotIncludes(
    repoPath,
    "font-[family-name:var(--font-app-body)] text-[15px] font-medium leading-[20px] tracking-[-0.01em] text-[#6E6E73]",
    "must not duplicate the section-label recipe locally",
  );
}

for (const repoPath of [
  "components/app-ui/settings-ui.tsx",
  "components/app-ui/page-sections.tsx",
  "components/app-ui/top-shell-tabs.tsx",
  "components/ui/input.tsx",
  "components/ui/label.tsx",
  "components/ui/tabs.tsx",
  "components/app-ui/stream-progress-panel.tsx",
  "components/app-ui/section-toc.tsx",
  "packages/morphy/src/ui/surface-primitives.tsx",
  "packages/morphy/src/ui/segmented-tabs.tsx",
  "packages/morphy/src/ui/segmented-pill.tsx",
  "components/dashboard/one-agent-roster.tsx",
  "components/connect/nearby-directory-ui.tsx",
  "components/one-location/activity-dashboard.tsx",
]) {
  const source = read(repoPath);
  for (const tinyClass of ["text-[9px]", "text-[9.5px]", "text-[10px]"]) {
    if (source.includes(tinyClass)) {
      failures.push(`${repoPath}: shared/system UI must not use ${tinyClass}`);
    }
  }
  if (source.includes("uppercase") && !repoPath.includes("top-shell-tabs")) {
    failures.push(`${repoPath}: shared/system UI must preserve natural casing`);
  }
}


expectNotIncludes(
  "components/dashboard/one-agent-roster.tsx",
  "text-[28px] leading-[34px]",
  "agents heading must use the shared LargeTitle role instead of a route-level arbitrary override",
);

expectNotIncludes(
  "components/dashboard/one-agent-roster.tsx",
  'placeholder="search agents"',
  "search placeholder must preserve sentence casing",
);

for (const repoPath of [
  "components/finance/shared/finance-typography.ts",
  "components/dashboard/one-agent-roster.tsx",
]) {
  const source = read(repoPath);
  for (const forbidden of [
    "sm:text-",
    "md:text-",
    "lg:text-",
    "xl:text-",
    "clamp(",
    "font-size:",
    "fontSize:",
  ]) {
    if (source.includes(forbidden)) {
      failures.push(
        `${repoPath}: strict app typography must not use ${forbidden}`,
      );
    }
  }
}

for (const [key, uiRole] of [
  ["largeTitle", "large-title"],
  ["pageTitle", "page-title"],
  ["agentTitle", "agent-title"],
  ["pageSubtitle", "subtitle"],
  ["majorSectionTitle", "section-title"],
  ["sectionTitle", "section-title"],
  ["sectionLabel", "section-label"],
  ["groupLabel", "group-label"],
  ["headline", "headline"],
  ["cardTitle", "card-title"],
  ["bodyText", "body"],
  ["rowLabel", "body"],
  ["mediumRowLabel", "body-strong"],
  ["rowDescription", "row-description"],
  ["trailingValue", "trailing-value"],
  ["trailingAction", "trailing-action"],
  ["inputValue", "input-text"],
  ["helperText", "helper-text"],
  ["buttonLabel", "button-label"],
  ["compactButtonLabel", "compact-button-label"],
  ["eyebrow", "eyebrow"],
  ["tabLabel", "tab-label"],
  ["agentTabLabel", "agent-tab-label"],
  ["legal", "legal-text"],
]) {
  if (
    !typographySource.includes(`[TYPOGRAPHY_CLASSNAMES.${key}]: "${uiRole}"`)
  ) {
    failures.push(
      `components/app-ui/typography.tsx: ${key} must emit data-ui-role="${uiRole}"`,
    );
  }
}

for (const [size, contract] of [
  ["compact", "ui-text-compact-button-label min-h-8 h-8"],
  ["standard", "ui-text-button-label min-h-9 h-9"],
  ["prominent", "ui-text-button-label min-h-10 h-10"],
  ["icon-touch", "size-9 [@media(pointer:coarse)]:size-11"],
]) {
  expectIncludes(
    "lib/ui/button-variants.ts",
    `"${contract}`,
    `button size ${size} must keep its canonical CTA geometry`,
  );
}

for (const marker of [
  'data-ui-role="flow-actions"',
  'data-action-priority="secondary"',
  'data-action-priority="primary"',
  'data-ui-role="selection-summary"',
  '"grid w-full gap-2.5"',
  '"sm:flex sm:items-center sm:justify-end"',
]) {
  expectIncludes(
    "components/app-ui/flow-actions.tsx",
    marker,
    "responsive CTA decisions must stay on the shared action-group contract",
  );
}

if (failures.length > 0) {
  console.error(`verify-apple-hierarchy: ${failures.length} failure(s)\n`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log("verify-apple-hierarchy: OK");
