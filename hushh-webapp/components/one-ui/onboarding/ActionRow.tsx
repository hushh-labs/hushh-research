import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { onward } from "./icons";
import { cx } from "./cx";
import s from "./onboarding.module.css";

type Props = ComponentPropsWithoutRef<"button"> & {
  icon: ReactNode;
  detail?: string;
  destructive?: boolean;
};

export function ActionRow({ icon, detail, destructive, children, ...props }: Props) {
  return (
    <button type="button" className={cx(detail && s.tall, destructive && s.cognac)} {...props}>
      {icon}
      <span className={s.w}>
        <span className={s.t}>{children}</span>
        {detail && <span className={s.b}>{detail}</span>}
      </span>
      {onward}
    </button>
  );
}
