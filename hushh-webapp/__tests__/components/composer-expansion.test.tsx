import { act, fireEvent, render, screen } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import postcss, { type AtRule, type Rule } from "postcss";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComposerExpansion } from "@/components/agent/composer-layout";

const LINE = 24;
const measured = (node: HTMLElement) => {
  const text = (node as HTMLTextAreaElement).value ?? "";
  return text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / 20)), 0) * LINE + 20;
};

function Composer({ nativeOwned = false, held = false }: { nativeOwned?: boolean; held?: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [expanded, setExpanded] = useState(false);
  useComposerExpansion(ref, null, true, text, expanded, setExpanded, nativeOwned, held);
  return (
    <div data-one-editor="" data-testid="card" data-expanded={expanded} style={{ display: "flex", flexWrap: expanded ? "wrap" : "nowrap" }}>
      <textarea ref={ref} aria-label="Message" value={text} onChange={(event) => setText(event.target.value)}
        style={{ lineHeight: `${LINE}px`, paddingTop: 10, paddingBottom: 10 }} />
    </div>
  );
}

const type = (value: string) => fireEvent.change(screen.getByLabelText("Message"), { target: { value } });
const expanded = () => screen.getByTestId("card").dataset.expanded;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return measured(this as HTMLElement);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([["wrapping text", "a sentence longer than one line"], ["a line break", "a\n"]])(
  "opens on %s and closes only when empty", (_name, text) => {
    render(<Composer />);
    type("short");
    expect(expanded()).toBe("false");
    type(text);
    expect(expanded()).toBe("true");
    type("a");
    expect(expanded()).toBe("true");
    type("");
    expect(expanded()).toBe("false");
  });

it("closes a cleared draft without measuring it and expands the next long paste", () => {
  let resize: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() { resize = undefined; }
  });
  render(<Composer />);
  type("a sentence longer than one line");
  expect(expanded()).toBe("true");
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockClear();
  type("");
  act(() => resize?.());
  expect(expanded()).toBe("false");
  expect(width).not.toHaveBeenCalled();
  type("another sentence longer than one line");
  expect(expanded()).toBe("true");
});

it("reads the height once per key and never writes a style", () => {
  render(<Composer />);
  type("a");
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(LINE + 20);
  height.mockClear();
  const styles = vi.spyOn(window, "getComputedStyle");
  const before = screen.getByLabelText("Message").getAttribute("style");
  for (const text of ["ab", "abc", "abcd"]) type(text);
  expect(height).toHaveBeenCalledTimes(3);
  expect(styles).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Message").getAttribute("style")).toBe(before);
});

it("keeps the same field expanded through the last space, then resets for a new draft", () => {
  render(<Composer />);
  const field = screen.getByLabelText("Message");
  field.focus();
  type("\n");
  expect(expanded()).toBe("true");
  type(" ");
  expect(expanded()).toBe("true");
  expect(field).toHaveFocus();
  type("");
  expect(expanded()).toBe("false");
  type("short");
  expect(expanded()).toBe("false");
});

it("opens when a narrower field wraps remaining spaces and stays open when widened", () => {
  let resize: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() { resize = undefined; }
  });
  render(<Composer />);
  type(" ".repeat(20));
  expect(expanded()).toBe("false");
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get");
  height.mockReturnValue(2 * LINE + 20);
  act(() => resize?.());
  expect(expanded()).toBe("true");
  expect(resize).toBeUndefined();
  height.mockReturnValue(LINE + 20);
  type(" ");
  expect(expanded()).toBe("true");
  type("");
  expect(expanded()).toBe("false");
});

it("opens for a file, reply or selection, and closes once it and the text are gone", () => {
  const view = render(<Composer held />);
  expect(expanded()).toBe("true");
  view.rerender(<Composer />);
  expect(expanded()).toBe("false");
  view.rerender(<Composer held />);
  type("Hi");
  view.rerender(<Composer />);
  expect(expanded()).toBe("true");
  type("");
  expect(expanded()).toBe("false");
});

it.each([false, true])("leaves a native composer alone (held: %s)", (held) => {
  render(<Composer nativeOwned held={held} />);
  type("a sentence longer than one line");
  expect(expanded()).toBe("false");
});

it("lays one line and two rows out the same way on every screen width", () => {
  const css = postcss.parse(fs.readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8"));
  const rules: Rule[] = [];
  css.walkRules(/\[data-one-editor/, rule => {
    const media = rule.parent?.type === "atrule" ? (rule.parent as AtRule).params : "";
    expect(media, rule.selector).not.toMatch(/width/);
    rules.push(rule);
  });
  const value = (part: string, prop: string) => {
    const found: string[] = [];
    for (const rule of rules) if (rule.selector.endsWith(part)) rule.walkDecls(prop, decl => { found.push(decl.value); });
    return found;
  };
  // Two rows are the base. One line replaces them until the composer is expanded.
  expect(value("))", "flex-wrap")).toEqual(["nowrap"]);
  expect(value(")) .one-editor-text", "order")).toEqual(["0"]);
  expect(rules.find(rule => rule.selector === "[data-one-editor]")?.toString()).toContain("flex-wrap: wrap");
  expect(rules.find(rule => rule.selector === "[data-one-editor] .one-editor-text")?.toString()).toContain("order: -1");
  expect(value('[data-one-editor="idle"]:has(.one-editor-mic) .one-editor-send', "visibility")).toEqual(["hidden"]);
});
