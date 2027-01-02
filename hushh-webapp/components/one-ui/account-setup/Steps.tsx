import s from './account-setup.module.css';
import { cx } from '../onboarding/cx';


/** The bar under a step: full, filling up now, or still empty. */
const Bar = ({ step, at }: { step: number; at: number }) => <span className={s.bar}>{step <= at && <i className={step === at ? s.now : undefined} />}</span>;

export const HomeSteps = ({ at }: { at: 1 | 2 | 3 | 4 }) => (
  <div className={s.steps} data-testid="first-run-setup-step-bar" role="progressbar" aria-valuemin={1} aria-valuemax={4} aria-valuenow={at} aria-label={`Step ${at} of 4`}>
    <div className={cx(s.b, s.here)}>
      <span data-testid="first-run-setup-step-label">{`Step ${at} of 4`}</span>
      <span data-testid="first-run-setup-progress" data-step={at} className={s.bars}>{[1, 2, 3, 4].map((step) => <Bar key={step} step={step} at={at} />)}</span>
    </div>
  </div>
);
