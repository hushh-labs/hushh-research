"use client";
import { useState, type ComponentType } from "react";
import Image from "next/image";
/** Brand art is local to Feed; all other rows keep their meaningful source icon. */
export function FeedEntityIcon({ icon: Icon, symbol, tinted = false }: { icon: ComponentType<{ className?: string; color?: string }>; symbol?: string; /** Takes the row's source tone instead of the label colour. */ tinted?: boolean }) {
  const [failed, setFailed] = useState(false);
  const size = tinted ? "size-[18px]" : "size-[22px]";
  return <span data-slot="feed-domain-icon" aria-hidden="true" className={`grid shrink-0 place-items-center ${tinted ? "size-[18px] text-[color:var(--feed-tone)] [&_svg]:size-[18px]" : "size-[22px] text-[color:var(--app-label)] [&_svg]:size-[22px]"}`}>
    {symbol?.toUpperCase() === "AAPL" && !failed ? <Image src="/feed/apple.svg" alt="" width={20} height={20} onError={() => setFailed(true)} /> : <Icon className={size} {...(tinted ? { color: "currentColor" } : {})} />}
  </span>;
}
