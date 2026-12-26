import type { ReactNode } from "react";

export default function OneConsentLayout({ children }: { children: ReactNode }) {
  return <div className="contents" data-one-type-scale="16-14-12">{children}</div>;
}
