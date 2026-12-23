"use client";

import { useEffect, useRef, useState } from "react";

import styles from "./mail-thread.module.css";

/** Smaller than this, a wide email is scrolled sideways instead of shrunk further. 600px still fits a window on a 360px phone. */
const SMALLEST = 0.45;

/**
 * An email with its sender's formatting, as tall as its content. Nothing in it can run: the sandbox
 * has no `allow-scripts`. `allow-same-origin` only lets this component measure it.
 *
 * Give it `page` as its key too: a frame that is handed another page still holds the old one for a moment.
 */
export function MailEmailFrame({ page, source, heights }: {
  page: string;
  source: string;
  /** How tall each email was last, so one that is mounted again takes its space at once. */
  heights: Map<string, number>;
}) {
  const [held] = useState(() => heights.get(source));
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let waiting = 0;
    let observer: ResizeObserver | undefined;
    const watch = () => {
      const inside = element.contentDocument;
      // Measured as soon as the words are there: `load` would wait for every picture.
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
    };
    watch();
    return () => { cancelAnimationFrame(waiting); observer?.disconnect(); };
  }, [page, source, heights]);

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
