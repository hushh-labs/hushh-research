"use client";

import { useEffect, useRef, useState } from "react";

import { isTracker, remote } from "@/lib/mail/email-page";
import styles from "./mail-thread.module.css";

/** Smaller than this, a wide email is scrolled sideways instead of shrunk further. 600px still fits a window on a 360px phone. */
const SMALLEST = 0.45;

/** Every place where the email itself or its own style sheets name a background. */
function backdrops(page: Document): CSSStyleDeclaration[] {
  const seen = (node: Element) => !isTracker(node);
  const rules = (list: CSSRuleList): CSSStyleDeclaration[] => Array.from(list).flatMap((rule) => {
    try {
      if ("selectorText" in rule) {
        const { selectorText, style } = rule as CSSStyleRule;
        // One that nothing uses would only tell the sender that the email was opened.
        return style.backgroundImage && Array.from(page.querySelectorAll(selectorText)).some(seen) ? [style] : [];
      }
      return "cssRules" in rule ? rules((rule as CSSGroupingRule).cssRules) : [];
    } catch {
      return []; // A rule for printing, or one written to break this. The others still count.
    }
  });
  return [
    ...Array.from(page.querySelectorAll<HTMLElement>("[style]")).filter(seen).map((node) => node.style).filter((style) => style.backgroundImage),
    ...Array.from(page.styleSheets).flatMap((sheet) => rules(sheet.cssRules)),
  ];
}
const ADDRESS = /url\("([^"]*)"\)/g;

/**
 * Every place that names a background holds its own copy of the picture, so an email that names one large
 * picture hundreds of times could use up the device's memory. Counted in characters, for a whole email.
 */
const MOST_BACKDROPS = 32_000_000;
const used = new WeakMap<Document, number>();

/** Puts the pictures that arrived into an email that is already on screen, and says which are missing. */
function hang(page: Document, pictures: ReadonlyMap<string, string>): string[] {
  const missing = new Set<string>();
  page.querySelectorAll("[data-picture]").forEach((image) => {
    const address = image.getAttribute("data-picture")!;
    const picture = pictures.get(address);
    if (!picture) missing.add(address);
    else if (image.getAttribute("src") !== picture) image.setAttribute("src", picture);
  });
  for (const style of backdrops(page)) {
    const now = style.backgroundImage;
    const next = now.replace(ADDRESS, (whole, address: string) => {
      const url = remote(address);
      if (!url) return whole;
      const picture = pictures.get(url);
      if (!picture) missing.add(url);
      const total = (used.get(page) ?? 0) + (picture?.length ?? 0);
      if (!picture || total > MOST_BACKDROPS) return whole;
      used.set(page, total);
      return `url("${picture}")`;
    });
    if (next !== now) style.setProperty("background-image", next, style.getPropertyPriority("background-image"));
  }
  return [...missing];
}

/** An email asks for no more pictures than this. */
const MOST = 80;

/**
 * An email with its sender's formatting, as tall as its content. Nothing in it can run: the sandbox
 * has no `allow-scripts`. `allow-same-origin` only lets this component measure it.
 *
 * Give it `page` as its key too: a frame that is handed another page still holds the old one for a moment.
 */
export function MailEmailFrame({ page, source, heights, pictures, onPictures }: {
  page: string;
  source: string;
  /** How tall each email was last, so one that is mounted again takes its space at once. */
  heights: Map<string, number>;
  /** What was fetched so far, by address, so an email that is mounted again has its pictures at once. */
  pictures: Map<string, string>;
  /** Asks the owner's agent for pictures and calls back as they arrive. */
  onPictures: (urls: string[], arrived: (pictures: Record<string, string>) => void, signal: AbortSignal) => void;
}) {
  const [held] = useState(() => heights.get(source));
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const stop = new AbortController();
    let waiting = 0;
    let observer: ResizeObserver | undefined;
    const watch = () => {
      const inside = element.contentDocument;
      // Measured as soon as the words are there, before any picture.
      if (inside?.URL !== "about:srcdoc" || inside.readyState === "loading") {
        waiting = requestAnimationFrame(watch);
        return;
      }
      const { documentElement: root, body } = inside;
      const fit = () => {
        const shown = element.offsetHeight;
        const border = shown - element.clientHeight;
        // Measured with no height, so content sized by the frame (100vh) cannot make it grow each time.
        // The margin keeps its space meanwhile, or the page behind would scroll.
        element.style.height = "0px";
        element.style.marginBottom = `${shown}px`;
        body.style.zoom = "";
        const needed = root.scrollWidth;
        if (needed > root.clientWidth) body.style.zoom = String(Math.max(SMALLEST, root.clientWidth / needed));
        const height = Math.ceil(root.getBoundingClientRect().height) + border;
        element.style.height = `${height}px`;
        element.style.marginBottom = "";
        heights.set(source, height);
      };
      fit();
      observer = new ResizeObserver(fit);
      observer.observe(root);
      observer.observe(element);
      const missing = hang(inside, pictures).slice(0, MOST);
      if (missing.length) onPictures(missing, (arrived) => {
        for (const [url, picture] of Object.entries(arrived)) pictures.set(url, picture);
        hang(inside, pictures);
      }, stop.signal);
    };
    watch();
    return () => { stop.abort(); cancelAnimationFrame(waiting); observer?.disconnect(); };
  }, [page, source, heights, pictures, onPictures]);

  return (
    <iframe
      ref={frame}
      title="Email"
      className={styles.page}
      style={{ height: held }}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      srcDoc={page}
    />
  );
}
