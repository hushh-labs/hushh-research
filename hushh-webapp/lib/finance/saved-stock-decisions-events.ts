const SAVED_DECISIONS_LISTENERS = new Set<(userId: string) => void>();

export function subscribeToSavedStockDecisions(
  listener: (userId: string) => void,
): () => void {
  SAVED_DECISIONS_LISTENERS.add(listener);
  return () => {
    SAVED_DECISIONS_LISTENERS.delete(listener);
  };
}

export function notifySavedStockDecisionsChanged(userId: string): void {
  for (const listener of SAVED_DECISIONS_LISTENERS) {
    try {
      listener(userId);
    } catch {
      // ignore subscriber errors
    }
  }
}
