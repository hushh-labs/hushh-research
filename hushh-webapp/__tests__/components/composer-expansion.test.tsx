import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComposerExpansion } from "@/components/agent/composer-layout";

const LINE = 24;
const measured = (node: HTMLElement) => {
  const text = (node as HTMLTextAreaElement).value ?? "";
  return text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / 20)), 0) * LINE + 20;
};

function Composer({ nativeOwned = false, wrap = "nowrap" }: { nativeOwned?: boolean; wrap?: "nowrap" | "wrap" }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [expanded, setExpanded] = useState(false);
  useComposerExpansion(ref, null, true, text, expanded, setExpanded, nativeOwned);
  return (
    <div data-one-editor="" data-testid="card" data-expanded={expanded} style={{ display: "flex", flexWrap: wrap }}>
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
afterEach(() => vi.restoreAllMocks());

it.each([["wrapping text", "a sentence longer than one line"], ["a line break", "a\n"]])(
  "opens on %s and closes only when empty", (_name, text) => {
    render(<Composer />);
    type("short");
    expect(expanded()).toBe("false");
    type(text);
    expect(expanded()).toBe("true");
    type("a");
    expect(expanded()).toBe("true");
    type(" ");
    expect(expanded()).toBe("true");
    type("");
    expect(expanded()).toBe("false");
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

it("leaves a wide or native composer alone", () => {
  const wide = render(<Composer wrap="wrap" />);
  type("a sentence longer than one line");
  expect(expanded()).toBe("false");
  wide.unmount();
  render(<Composer nativeOwned />);
  type("a sentence longer than one line");
  expect(expanded()).toBe("false");
});
