import { describe, expect, it, vi } from "vitest";

import {
  buildPuppyTurnPromptWithAttachments,
  dismissVirtualKeyboardOnSubmit,
  isHusshReferenceAttachment,
  resolveHusshReferenceHref,
  stripAttachmentPreviewUrls,
  type AgentMediaAttachment,
} from "@/lib/agent/chat-attachments";
import { defaultCoreAgentMarkdown } from "@/lib/pkm/agent-core-markdown-files";

describe("Personal Wiki & Core file reference pointers and auto-save contracts", () => {
  const coreMemoryRef: AgentMediaAttachment = {
    fileId: "hussh://core/memory.md",
    name: "memory.md",
    mimeType: "text/markdown",
    byteSize: 128,
    lane: "workspace",
    source: "one_files",
    promoted: true,
    referenceUri: "hussh://core/memory.md",
    referenceHref: "/one/files?folder=personal-wiki&doc=memory.md",
    inlineText: "# Memory\n\n- Prefers concise briefings.\n",
  };

  const wikiPageRef: AgentMediaAttachment = {
    fileId: "hussh://wiki/wpg_0123456789abcdef",
    name: "Q4 Roadmap",
    mimeType: "text/markdown",
    byteSize: 256,
    lane: "workspace",
    source: "one_files",
    promoted: true,
    inlineText: "# Q4 Roadmap\n\n> TL;DR: Launch Puppy One.\n",
  };

  const stagedHexBlob: AgentMediaAttachment = {
    fileId: "a".repeat(32),
    name: "statement.pdf",
    mimeType: "application/pdf",
    byteSize: 4096,
    lane: "perception",
    source: "device",
    promoted: false,
    previewUrl: "blob:local-preview",
  };

  it("identifies hussh://core and hussh://wiki pointers and resolves their in-app viewer routes", () => {
    expect(isHusshReferenceAttachment(coreMemoryRef)).toBe(true);
    expect(isHusshReferenceAttachment(wikiPageRef)).toBe(true);
    expect(isHusshReferenceAttachment(stagedHexBlob)).toBe(false);

    expect(resolveHusshReferenceHref(coreMemoryRef)).toBe(
      "/one/files?folder=personal-wiki&doc=memory.md",
    );
    expect(resolveHusshReferenceHref(wikiPageRef)).toBe(
      "/one/files?folder=personal-wiki&page=wpg_0123456789abcdef",
    );
    expect(resolveHusshReferenceHref(stagedHexBlob)).toBeNull();
  });

  it("serializes hussh:// pointers to NativeChatAttachmentRef wire shape (referenceUri + inlineSnapshot) without client-only fields", () => {
    const wire = stripAttachmentPreviewUrls([coreMemoryRef, wikiPageRef, stagedHexBlob]);
    expect(wire).toEqual([
      {
        fileId: "hussh://core/memory.md",
        referenceUri: "hussh://core/memory.md",
        name: "memory.md",
        mimeType: "text/markdown",
        byteSize: 128,
        lane: "workspace",
        source: "one_files",
        promoted: true,
        inlineSnapshot: "# Memory\n\n- Prefers concise briefings.\n",
      },
      {
        fileId: "hussh://wiki/wpg_0123456789abcdef",
        referenceUri: "hussh://wiki/wpg_0123456789abcdef",
        name: "Q4 Roadmap",
        mimeType: "text/markdown",
        byteSize: 256,
        lane: "workspace",
        source: "one_files",
        promoted: true,
        inlineSnapshot: "# Q4 Roadmap\n\n> TL;DR: Launch Puppy One.\n",
      },
      {
        fileId: "a".repeat(32),
        name: "statement.pdf",
        mimeType: "application/pdf",
        byteSize: 4096,
        lane: "perception",
        source: "device",
        promoted: false,
      },
    ]);
  });

  it("passes inlineText Markdown snapshots seamlessly into local Puppy One turn context", () => {
    const combined = buildPuppyTurnPromptWithAttachments("Summarize my preferences", [
      coreMemoryRef,
    ]);
    expect(combined).toContain("Summarize my preferences");
    expect(combined).toContain("Referenced Personal Wiki: memory.md (hussh://core/memory.md)");
    expect(combined).toContain("Prefers concise briefings.");
  });

  it("explains automatic saving in the starter memory.md template without naming a setting", () => {
    const template = defaultCoreAgentMarkdown("memory.md", { agentName: "One" });
    expect(template).not.toContain("Auto-save");
    expect(template).toContain("automatically captures and encrypts durable facts");
    expect(template).not.toMatch(/[—–]/);
  });

  it("blurs the composer textarea on mobile viewports when submitting", () => {
    const textarea = document.createElement("textarea");
    const blurSpy = vi.spyOn(textarea, "blur");
    const originalWidth = window.innerWidth;
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      dismissVirtualKeyboardOnSubmit(textarea);
      expect(blurSpy).toHaveBeenCalledOnce();

      blurSpy.mockClear();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: () => ({ matches: false }),
      });
      dismissVirtualKeyboardOnSubmit(textarea);
      expect(blurSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });
});
