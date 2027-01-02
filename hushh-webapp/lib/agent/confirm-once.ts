type Ask<Auth> = {
  /** What a change needs before it can be sent. It may be slow, so the card stays cancellable. */
  authorize: () => Promise<Auth>;
  /** Whether the owner is still looking at the card they confirmed. */
  stillAsked: () => boolean;
  onBusy: (busy: boolean) => void;
  send: (auth: Auth) => void;
  onFailure: (error: unknown) => void;
};

/**
 * One confirmation at a time. The card is busy from the tap itself, and it is checked again after
 * the wait, so a change the owner cancelled or left behind meanwhile is never sent.
 */
export function createConfirmOnce() {
  let current: Pick<Ask<unknown>, "stillAsked" | "onBusy"> | null = null;
  return {
    async confirm<Auth>(ask: Ask<Auth>): Promise<void> {
      if (current?.stillAsked()) return;
      current = ask;
      ask.onBusy(true);
      const settled = await ask.authorize().then(
        (auth) => () => ask.send(auth),
        (error: unknown) => () => ask.onFailure(error),
      );
      if (current !== ask) return;
      current = null;
      ask.onBusy(false);
      if (ask.stillAsked()) settled();
    },
    cancel(): void {
      current?.onBusy(false);
      current = null;
    },
  };
}
