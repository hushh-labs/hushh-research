import { useId, type ReactNode, type Ref } from 'react';
import s from './account-setup.module.css';
import { cx } from '../onboarding/cx';
import { tick } from './icons';

type Props = {
  /** With an icon it is a line in a box of rows, without one it stands alone. */
  testId?: string;
  icon?: ReactNode;
  name: string;
  detail?: string;
  on: boolean;
  disabled?: boolean;
  onTurn: (on: boolean) => void;
  rail?: Ref<HTMLButtonElement>;
};

/** Something that is on or off. */
export function Switch({ testId, icon, name, detail, on, disabled, onTurn, rail }: Props) {
  const id = useId();
  return (
    <div data-testid={testId} className={icon ? cx(detail && s.tall) || undefined : s.turn}>
      {icon}
      <span className={s.w}>
        <span className={s.t} id={id}>{name}</span>
        {detail && <span className={s.b}>{detail}</span>}
      </span>
      <button ref={rail} type="button" role="switch" disabled={disabled} aria-labelledby={id} aria-checked={on} className={cx(s.rail, !on && s.off)} onClick={() => onTurn(!on)}>
        <i>{tick(3)}</i>
      </button>
    </div>
  );
}
