import {
  CHAT_COLUMN_CLASSNAME,
  CHAT_MODEL_PICKER_CLASSNAME,
  CHAT_TRANSCRIPT_CLASSNAME,
  CHAT_WELCOME_COPY_CLASSNAME,
} from "../../components/agent/chat-message-styles";
import { read, fail, one, flatten, readPuppySurface } from "./agent-surface-extraction";
export { evaluateShippedExpression } from "./agent-surface-extraction";
export type { ExpressionScope } from "./agent-surface-extraction";

/**
 * Model authority from shipped classes, copy and plain guards, including imported
 * controls. Every anchor matches once; changed gates alter the measured screen.
 * Unlike an unauthenticated visit, this exercises the signed-in header shape.
 * It proves presentation, not React state, focus or Radix behavior; the owning
 * spec records those separate acceptance limits. No Firebase or vault is mocked.
 */

const WORKSPACE_PATH = "components/agent/agent-chat-workspace.tsx";
const BUBBLE_PATH = "components/agent/workspace/agent-bubble.tsx";
const SEGMENTED_PATH = "packages/morphy/src/ui/segmented-control.tsx";

const workspace = read(WORKSPACE_PATH);
const bubble = read(BUBBLE_PATH);

/**
 * The header only. Anchored between its own class name and the comment that
 * introduces the two transcripts, so no regex below can wander into the 5,000
 * lines of composer and transcript underneath and match the wrong control.
 */
const headerStart = workspace.indexOf('"agent-chat-header ');
const headerEnd = workspace.indexOf("<OneAgentProfileSheet", headerStart);
if (headerStart < 0 || headerEnd < headerStart) {
  fail("the header region", WORKSPACE_PATH);
}
const header = workspace.slice(headerStart, headerEnd);
one(header, /<NativeHistoryOpener\b/, "authored history opener", WORKSPACE_PATH);

const headerContainerClass = one(
  header,
  /"(agent-chat-header [^"]+)"/,
  "header container class",
  WORKSPACE_PATH,
)[1];
const chromeSource = read("components/app-ui/native-chat-chrome.tsx");
const historySource = chromeSource.slice(chromeSource.indexOf("export function NativeHistoryOpener"), chromeSource.indexOf("export function NativeHistoryClose"));
const historyClass = one(historySource, /<NativeChatChrome\b[\s\S]*?kind="history"[\s\S]*?className="([^\"]+)"/,
  "authored History hit region", "components/app-ui/native-chat-chrome.tsx")[1];

/**
 * The header is three flex regions and only the middle one may give way:
 * history (fixed), identity (flex-1, clips), actions (shrink-0). The identity
 * region carries a data attribute so this anchor names the region, not a
 * styling that may change under it.
 */
const identityClass = one(
  header,
  /data-agent-chat-header-region="identity"\s+className="([^"]+)"/,
  "identity region class",
  WORKSPACE_PATH,
)[1];

const brandTileClass = one(
  header,
  /data-agent-chat-brand-tile\s+className="([^"]+)"/,
  "brand tile class",
  WORKSPACE_PATH,
)[1];

const nameMatch = one(
  header,
  /<div data-profile-role="([^"]+)" className="(truncate text-base[^"]+)">\s*\{([^}]+)\}/,
  "agent name",
  WORKSPACE_PATH,
);

/**
 * The workspace renders the subtitle. Its rendering and idle projection are
 * authored in the transcript module.
 */
const subtitleClass = one(
  bubble,
  /function ChatAgentSubtitle[\s\S]*?<p aria-live="polite" data-testid="agent-chat-header-status" className="([^"]+)">/,
  "agent subtitle class",
  BUBBLE_PATH,
)[1];

// The header renders `chatHeaderSubtitle(...)`; its resting wording lives in
// that function (Puppy's literal) and in IDLE_AGENT_SUBTITLE, both read from
// the shipped source so the fixture cannot drift from what people see.
one(
  header,
  /<ChatAgentSubtitle text=\{chatHeaderSubtitle\(\{/,
  "agent subtitle expression",
  WORKSPACE_PATH,
);
const puppySubtitle = one(
  bubble,
  /export function chatHeaderSubtitle[\s\S]*?if \(input\.isPuppySurface\) return ("[^"]*");/,
  "Puppy subtitle literal",
  BUBBLE_PATH,
)[1];
const idleSubtitle = one(
  bubble,
  /export const IDLE_AGENT_SUBTITLE = ("[^"]*");/,
  "idle agent subtitle",
  BUBBLE_PATH,
)[1];
const subtitleExpression = `isPuppySurface ? ${puppySubtitle} : ${idleSubtitle}`;

const clusterClass = one(
  header,
  /<div(?: data-agent-chat-header-region="actions")? className="(flex shrink-0 items-center gap-2)">/,
  "right-hand cluster class",
  WORKSPACE_PATH,
)[1];

const toggleAriaLabel = one(
  header,
  /ariaLabel="([^"]+)"/,
  "toggle group name",
  WORKSPACE_PATH,
)[1];

const toggleOptionsLiteral = one(
  header,
  /options=\{(\[[\s\S]*?\n\s*\])\}/,
  "toggle options",
  WORKSPACE_PATH,
)[1];

if (/[(`;]/.test(toggleOptionsLiteral)) {
  fail("a plain toggle-options literal", WORKSPACE_PATH);
}
// The options name lucide icons (`icon: Cloud`); bound here to their names,
// which the fixture renders as an icon-sized placeholder.
const toggleOptions = new Function(
  "Cloud",
  "Laptop",
  `"use strict"; return (${toggleOptionsLiteral});`,
)("Cloud", "Laptop") as Array<{
  value: string;
  label: string;
  icon?: string;
  accessibleLabel?: string;
}>;

const toggleIconClass = one(
  header,
  /<SegmentedControl[\s\S]*?iconClassName="([^"]*)"/,
  "toggle icon class",
  WORKSPACE_PATH,
)[1];

const toggleLabelClass = one(
  header,
  /<SegmentedControl[\s\S]*?labelClassName="([^"]*)"/,
  "toggle label class",
  WORKSPACE_PATH,
)[1];

const profileVariant = one(
  header,
  /<ShellActionSurface\s+variant="([^"]+)"\s+data-testid="profile-open-button"/,
  "profile button variant",
  WORKSPACE_PATH,
)[1];
const shellSurfacePath = "components/app-ui/shell-action-surface-base.tsx";
one(
  read("components/app-ui/shell-action-surface.tsx"),
  /<ShellActionSurfaceBase\s+\{\.\.\.props\}\s+ref=\{button\}\s*\/>/,
  "renderer-neutral shell surface delegation",
  "components/app-ui/shell-action-surface.tsx",
);
const profileClass = one(
  read(shellSurfacePath),
  new RegExp(`\\b${profileVariant}:\\s*"([^"]+)"`),
  "shared profile target class",
  shellSurfacePath,
)[1];
const profilePhotoClass = one(
  header,
  /data-testid="profile-open-button"[\s\S]*?<Avatar className="([^"]+)"/,
  "profile photo class",
  WORKSPACE_PATH,
)[1];

/**
 * The guard on the picker, and the order of the header's actions.
 *
 * The picker is gated on the surface: it must not exist on Puppy One's screen.
 * What keeps the toggle from sliding when it comes and goes is ORDER, not a
 * reserved slot: picker, toggle, profile, with the toggle anchored to the
 * profile button at the right edge, so the picker appears and leaves on the far
 * side of the toggle. The order is read from the source and the fixture renders
 * the actions in it, so a reorder that puts the picker between the toggle and
 * its anchor moves the toggle here as well, and the spec measures that.
 */
const pickerGateMatch = one(
  header,
  /\{\s*([^{}\n]+?)\s*\?\s*\(\s*<Select\b/,
  "the picker's own guard",
  WORKSPACE_PATH,
);

const providerIconPath = "components/agent/one-model-connection.tsx";
const providerIconClass = one(
  read(providerIconPath),
  /const markClass = cn\(\s*"([^"]+)"/,
  "provider mark geometry",
  providerIconPath,
)[1];

const triggerMatch = one(
  header,
  /<SelectTrigger\s+data-testid="([^"]+)"[\s\S]*?aria-label="([^"]+)"[\s\S]*?title=\{`([^`]+)`\}[\s\S]*?className=\{CHAT_MODEL_PICKER_CLASSNAME\}/,
  "the cloud picker trigger",
  WORKSPACE_PATH,
);

const stripMatch = one(
  header,
  /\.replace\(\/([^/\n]+)\/([a-z]*),\s*"([^"]*)"\)/,
  "the model-label prefix strip",
  WORKSPACE_PATH,
);

const profileButton = one(
  header,
  /data-testid="(profile-open-button)"\s+aria-label="([^"]+)"[\s\S]*?className="([^"]+)"/,
  "the profile button",
  WORKSPACE_PATH,
);
const actionAnchors = {
  picker: header.indexOf("<Select\n"),
  toggle: header.indexOf("<SegmentedControl"),
  profile: header.indexOf('data-testid="profile-open-button"'),
};
if (Object.values(actionAnchors).some((at) => at < 0)) {
  fail("the header actions (picker, toggle, profile)", WORKSPACE_PATH);
}
const actionOrder = (
  Object.keys(actionAnchors) as Array<keyof typeof actionAnchors>
).sort((a, b) => actionAnchors[a] - actionAnchors[b]);

// The transcripts stay mounted during the cross-slide. The composer has its own guard.
const oneComposerHiddenExpression = one(
  workspace,
  /^\s*(isPuppySurface && "[^"]*"),$/m,
  "One's composer guard",
  WORKSPACE_PATH,
)[1];
const oneTranscriptInactiveClass = one(
  workspace,
  /data-one-transcript-viewport="true"[\s\S]*?!isPuppySurface\s*\?\s*"[^"]+"\s*:\s*("[^"]+")/,
  "One's off-screen transcript classes",
  WORKSPACE_PATH,
)[1];

/**
 * One's own composer, named so the spec can ask the accessibility tree for it
 * by the name a screen reader would hear rather than by a class.
 */
const oneComposerMatch = one(
  workspace,
  /<textarea\s+data-profile-composer="true"\s+ref=\{composerTextareaRef\}\s+data-testid=\{\s*composerExpanded\s*\?\s*"agent-chat-composer-expanded-textarea"\s*:\s*"(agent-chat-composer-textarea)"\s*\}\s*aria-label=\{composerExpanded\s*\?\s*"Expanded message One"\s*:\s*"([^"]+)"\}/,
  "One's composer textarea",
  WORKSPACE_PATH,
);

const puppyTranscriptInactiveClass = one(
  workspace,
  /data-puppy-surface-layer="true"[\s\S]*?isPuppySurface\s*\?\s*"[^"]+"\s*:\s*("[^"]+")/,
  "Puppy One's off-screen guard",
  WORKSPACE_PATH,
)[1];

const puppyMountedLazily = workspace.includes("{puppyEverOpened ? (");

const segmented = read(SEGMENTED_PATH);

const segmentedSmLiteral = one(
  segmented,
  /sm:\s*(\{[^}]*\}),/,
  "the small segmented-control sizing",
  SEGMENTED_PATH,
)[1];
if (/[(`;]/.test(segmentedSmLiteral)) {
  fail("a plain sizing literal", SEGMENTED_PATH);
}
const segmentedSm = new Function(
  `"use strict"; return (${segmentedSmLiteral});`,
)() as { container: string; segment: string; icon: string };

const toggleVariant = one(header, /<SegmentedControl[\s\S]*?variant="([^"]+)"/, "the authored toggle variant", WORKSPACE_PATH)[1];
if (toggleVariant !== "sliding") fail("the current sliding toggle projection", WORKSPACE_PATH);
const toggleFrameClass = one(header, /<NativeChatChrome kind="agent-surface"[\s\S]*?className="([^"]+)"/, "the authored toggle frame", WORKSPACE_PATH)[1];
const toggleClass = one(header, /<SegmentedControl[\s\S]*?\sclassName="([^"]+)"/, "the authored toggle classes", WORKSPACE_PATH)[1];
// Follow the selected family, not every string in its conditional. Including
// both compact and sliding sizing made this fixture measure a different tab.
const segmentedGroupBase = one(segmented, /role="radiogroup"[\s\S]*?className=\{cn\(\s*"([^"]+)"/, "the segmented group base", SEGMENTED_PATH)[1];
const segmentedSlidingGroup = one(segmented, /isSliding\s*\?\s*"([^"]+)"\s*:\s*config\.container/, "the sliding group sizing", SEGMENTED_PATH)[1];

const segmentedSegmentClasses = one(
  segmented,
  /\/\/ Base styles\s*"([^"]+)",\s*isSliding \? "([^"]+)" : "([^"]+)"/,
  "the segmented-control segment base classes",
  SEGMENTED_PATH,
);
const segmentedSegmentBase = segmentedSegmentClasses[1];
const segmentedSlidingGap = one(segmented, /isSliding \? "(gap-[^"]+)" :/, "the sliding segment gap", SEGMENTED_PATH)[1];
const segmentedSlidingSize = one(segmented, /isSliding \? "([^"]+)" : cn\("overflow-hidden", config\.segment\)/, "the sliding segment sizing", SEGMENTED_PATH)[1];

// Keep the empty-chat geometry tied to the shipped welcome and scroll column.
const welcome = read("components/agent/agent-welcome-panel.tsx");
const transcriptViewport = workspace.slice(workspace.indexOf('data-agent-surface-stage="true"'), workspace.indexOf("ref={transcriptRef}"));
const transcript = workspace.slice(workspace.indexOf("ref={transcriptRef}"), workspace.indexOf("{visibleMessages.map"));
one(transcript, /className=\{CHAT_TRANSCRIPT_CLASSNAME\}/, "shared transcript scroll classes", WORKSPACE_PATH);
one(transcript, /className=\{CHAT_COLUMN_CLASSNAME\}/, "shared transcript reading column", WORKSPACE_PATH);
const welcomeDescriptionLayout = one(
  welcome,
  /<p data-profile-role="header-description" className=\{cn\("([^"]+)",\s*CHAT_WELCOME_COPY_CLASSNAME\)\}/,
  "welcome description using shared chat typography",
  "components/agent/agent-welcome-panel.tsx",
)[1];

export const AGENT_SURFACE_SOURCE = {
  welcome: {
    viewportClass: one(transcriptViewport, /"(relative min-h-0 flex-1 overflow-hidden)"/, "transcript viewport", WORKSPACE_PATH)[1],
    sectionClass: one(welcome, /<section className="([^"]+)"/, "welcome section", "components/agent/agent-welcome-panel.tsx")[1],
    columnClass: one(welcome, /<div className="([^"]+)"/, "welcome reading column", "components/agent/agent-welcome-panel.tsx")[1],
    headingClass: one(welcome, /<h2 data-profile-role="identity-name" className="([^"]+)"/, "welcome heading", "components/agent/agent-welcome-panel.tsx")[1],
    descriptionClass: `${welcomeDescriptionLayout} ${CHAT_WELCOME_COPY_CLASSNAME}`,
    scrollClass: CHAT_TRANSCRIPT_CLASSNAME,
    transcriptColumnClass: CHAT_COLUMN_CLASSNAME,
  },
  header: {
    historyClass,
    containerClass: headerContainerClass,
    centeredMarkerExpression: flatten(
      one(
        workspace,
        /data-one-centered-header=\{([^}]+)\}/,
        "shared portrait header marker",
        WORKSPACE_PATH,
      )[1].replaceAll("customNativePresentationEnabled()", "nativeCompact"),
    ),
    identityClass,
    brandTileClass,
    clusterClass,
    centered: {
      artwork: header.includes("<OnePresenceAvatar")
        ? {
            // Caller sizing owns the compact shell, not the Profile hero default.
            kind: "image",
            containerClass: one(
              read("components/agent/one-presence-avatar.tsx"),
              /const rootClass = `([^$]+)\$\{className/,
              "One presence surface classes",
              "components/agent/one-presence-avatar.tsx",
            )[1] + one(
              header,
              /<OnePresenceAvatar state=\{isPuppySurface \? "connected" : onePresenceState\} className="([^"]+)"/,
              "One presence sizing override",
              WORKSPACE_PATH,
            )[1],
            className: one(
              read("components/agent/one-presence-avatar.tsx"),
              /unoptimized\s+loading="eager" decoding="async"\s+className="([^"]+)"/,
              "One presence image sizing",
              "components/agent/one-presence-avatar.tsx",
            )[1],
          }
        : {
            kind: "image",
            containerClass: one(
              header,
              /<HushhMark[\s\S]*?className="([^"]+)"/,
              "One mark wrapper",
              WORKSPACE_PATH,
            )[1],
            className: one(
              header,
              /<HushhMark[\s\S]*?imageClassName="([^"]+)"/,
              "One mark image",
              WORKSPACE_PATH,
            )[1],
          },
      historyClass,
      surfaceClass: one(
        header,
        /<NativeChatChrome kind="agent-surface"[\s\S]*?className="([^"]+)"/,
        "native surface slot",
        WORKSPACE_PATH,
      )[1],
      profileTriggerClass: one(
        header,
        /data-agent-chat-one-profile-trigger[\s\S]*?className="([^"]+)"/,
        "One profile target",
        WORKSPACE_PATH,
      )[1],
    },
    /** Source order of the actions, e.g. ["picker", "toggle", "profile"]. */
    actionOrder,
    profileClass,
    profilePhotoClass,
    nameRole: nameMatch[1],
    nameClass: nameMatch[2],
    /** `isPuppySurface ? "Puppy One" : "One"`, run by the fixture. */
    nameExpression: flatten(nameMatch[3]),
    subtitleClass,
    subtitleExpression,
    profileButton: {
      testId: profileButton[1],
      ariaLabel: profileButton[2],
      className: profileButton[3],
    },
  },
  toggle: {
    ariaLabel: toggleAriaLabel,
    options: toggleOptions,
    frameClass: toggleFrameClass,
    containerClass: [segmentedGroupBase, segmentedSlidingGroup, toggleClass].join(" "),
    segmentClass: `${segmentedSegmentBase} ${segmentedSlidingGap} ${segmentedSlidingSize} flex-1`,
    iconClass: `${segmentedSm.icon} ${toggleIconClass}`,
    labelClass: `whitespace-nowrap ${toggleLabelClass}`,
  },
  cloudPicker: {
    /** The guard on the control itself. This is the reported defect's fix. */
    gateExpression: flatten(pickerGateMatch[1]),
    testId: triggerMatch[1],
    ariaLabel: triggerMatch[2],
    /** Model picker title with the authored formatter expression. */
    titleTemplate: triggerMatch[3],
    triggerClass: CHAT_MODEL_PICKER_CLASSNAME,
    iconClass: providerIconClass + " " + one(
      header,
      /<OneModelProviderIcon[\s\S]*?className="([^"]+)"/,
      "phone model icon",
      WORKSPACE_PATH,
    )[1],
    labelStrip: {
      pattern: stripMatch[1],
      flags: stripMatch[2],
      replacement: stripMatch[3],
    },
  },
  visibility: {
    oneComposerHiddenExpression,
    oneTranscriptHiddenExpression: `isPuppySurface && ${oneTranscriptInactiveClass}`,
    puppyHiddenExpression: `!isPuppySurface && ${puppyTranscriptInactiveClass}`,
    puppyMountedLazily,
  },
  oneComposer: {
    testId: oneComposerMatch[1],
    ariaLabel: oneComposerMatch[2],
  },
  puppy: readPuppySurface(),
} as const;
