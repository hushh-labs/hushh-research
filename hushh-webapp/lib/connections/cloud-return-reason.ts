/**
 * What a person reads when Google returned but their cloud setup did not finish.
 * The thrown message is technical text and is never shown.
 */
export function cloudReturnReason(error: unknown): string {
  // A timeout is not a refusal: setup keeps running and usually lands moments later.
  if (error instanceof Error && /timed out|timeout/i.test(error.message)) {
    return "This is taking longer than expected, and your cloud may still be " +
      "finishing in the background. Wait a moment, then press Continue " +
      "again; if it already finished, the setup list will show it.";
  }
  return "We could not finish setting up your cloud. Try again.";
}
