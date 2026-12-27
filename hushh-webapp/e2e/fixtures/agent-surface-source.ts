import {
  CHAT_COLUMN_CLASSNAME,
  CHAT_TRANSCRIPT_CLASSNAME,
  CHAT_WELCOME_COPY_CLASSNAME,
} from "../../components/agent/chat-message-styles";
import { read, fail, one, flatten, readPuppySurface } from "./agent-surface-extraction";
export { evaluateShippedExpression } from "./agent-surface-extraction";
export type { ExpressionScope } from "./agent-surface-extraction";

// Only the surrounding workspace is projected. Vite mounts the production
// model/runtime control with its own behavior, menus and responsive styles.
const WORKSPACE_PATH = "components/agent/agent-chat-workspace.tsx";
const BUBBLE_PATH = "components/agent/workspace/agent-bubble.tsx";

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
  /function ChatAgentSubtitle[\s\S]*?<p\b[^>]* aria-live="polite" data-testid="agent-chat-header-status" className="([^"]+)">/,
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

one(header, /<ModelRuntimeCombobox\b/, "unified model and runtime control", WORKSPACE_PATH);
if (/<(?:SegmentedControl|SelectTrigger)\b/.test(header) ||
    header.indexOf("<ModelRuntimeCombobox") > header.indexOf('data-testid="profile-open-button"')) {
  fail("one model and runtime control before Profile", WORKSPACE_PATH);
}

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
      profileTriggerClass: one(
        header,
        /data-agent-chat-one-profile-trigger[\s\S]*?className="([^"]+)"/,
        "One profile target",
        WORKSPACE_PATH,
      )[1],
    },
    profileClass,
    profilePhotoClass,
    nameRole: nameMatch[1],
    nameClass: nameMatch[2],
    /** `isPuppySurface ? "Puppy One" : "One"`, run by the fixture. */
    nameExpression: flatten(nameMatch[3]),
    subtitleClass,
    subtitleExpression,
  },
  visibility: {
    oneComposerHiddenExpression,
    oneTranscriptHiddenExpression: `isPuppySurface && ${oneTranscriptInactiveClass}`,
    puppyHiddenExpression: `!isPuppySurface && ${puppyTranscriptInactiveClass}`,
    puppyMountedLazily,
  },
  oneComposer: {
    testId: oneComposerMatch[1] ?? fail("composer test id", WORKSPACE_PATH),
    ariaLabel: oneComposerMatch[2] ?? fail("composer label", WORKSPACE_PATH),
  },
  puppy: readPuppySurface(),
} as const;
