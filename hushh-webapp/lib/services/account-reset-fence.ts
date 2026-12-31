/**
 * Counts account resets confirmed on this device. A response requested before a
 * reset describes the erased account, so readers compare the count around their
 * request and never publish across a change.
 */
const generations = new Map<string, number>();

export function accountResetGeneration(userId: string): number {
  return generations.get(userId) ?? 0;
}

export function markAccountReset(userId: string): void {
  generations.set(userId, accountResetGeneration(userId) + 1);
}
