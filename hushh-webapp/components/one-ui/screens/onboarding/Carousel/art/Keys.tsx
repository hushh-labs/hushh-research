import type { LinkProps } from '../links';
import type { Step } from '../steps';
import { Key } from './Key';
import type { Look } from './look';

const STEPS: Step[] = [1, 2, 3, 4];

/** Every key a person can press. They stay in place from screen to screen, so the keyboard focus stays on them too. */
export function Keys({ step, link, look }: { step: Step; link: LinkProps; look: Look }) {
  const { labels } = look;
  const last = step === 4;
  return (
    <>
      <Key
        look={look}
        name="main"
        aria-label={last ? 'Get started' : 'Next'}
        data-voice-control-id={last ? 'onboarding_claim_one' : undefined}
        dark
        label={last ? labels.start : labels.next}
        {...link(last ? 'start' : ((step + 1) as Step))}
      />
      <nav aria-label="Move through the screens">
        {step > 1 && <Key look={look} name="back" label={labels.back} {...link((step - 1) as Step)} />}
        <Key look={look} name="skip" label={labels.skip} {...link('skip')} />
        {STEPS.map((n) => (
          <Key key={n} look={look} name={`dot${n}`} dark={n === step} aria-label={`Screen ${n} of 4`} aria-current={n === step ? 'step' : undefined} {...link(n)} />
        ))}
      </nav>
    </>
  );
}
