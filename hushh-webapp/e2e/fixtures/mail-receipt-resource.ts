import { applyResolvedReceiptToSnapshot } from '@/lib/mail/receipt-continuity';
import type { ReceiptSnapshot } from '@/lib/mail/receipt-snapshot';
import {
  GmailReceiptRequestError,
  type ReceiptListItem,
  type ReceiptResolveResponse,
} from '@/lib/services/gmail-receipts-service';

type Resource = {
  snapshot: ReceiptSnapshot | null;
  hydrated: boolean;
  refreshing: boolean;
  error: string | null;
  attemptedAt: number;
  progress: null;
  resolvingRefs: readonly string[];
};

const listeners = new Set<() => void>();
let resource: Resource = {
  snapshot: null,
  hydrated: false,
  refreshing: false,
  error: null,
  attemptedAt: 0,
  progress: null,
  resolvingRefs: [],
};

function publishResolving(sourceId: string, active: boolean) {
  const has = resource.resolvingRefs.includes(sourceId);
  if (active === has) return;
  resource = {
    ...resource,
    resolvingRefs: active
      ? [...resource.resolvingRefs, sourceId]
      : resource.resolvingRefs.filter(ref => ref !== sourceId),
  };
  listeners.forEach(listener => listener());
}

/** A saved device snapshot boundary for the mounted presentation fixture. */
export class MailReceiptResourceService {
  static prime(snapshot: ReceiptSnapshot): void {
    resource = { ...resource, snapshot, hydrated: true, attemptedAt: Date.now(), resolvingRefs: [] };
    listeners.forEach(listener => listener());
  }

  static subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  static peek = () => resource;
  static isStale = () => false;
  static hydrate = async () => resource.snapshot;
  static refresh = async () => { throw new Error('Provider updates are outside the presentation fixture.'); };
  static retireObsolete = () => {};
  static clear = () => {};

  static async resolveReceipt(
    _session: unknown,
    account: string,
    sourceId: string,
    _getIdToken: () => Promise<string>,
    options: { locator?: string | null; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ status: ReceiptResolveResponse['status']; item: ReceiptListItem | null; snapshot: ReceiptSnapshot | null }> {
    const trimmed = sourceId.trim();
    if (options.signal?.aborted) {
      throw new DOMException('Receipt resolution cancelled.', 'AbortError');
    }
    publishResolving(trimmed, true);
    try {
      const response = await window.fetch('/api/kai/gmail/receipts/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source_id: trimmed, locator: options.locator ?? null }),
        signal: options.signal,
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { detail?: { code?: string; message?: string; retryable?: boolean } } | null;
        throw new GmailReceiptRequestError(
          body?.detail?.message || 'Couldn’t check receipt details right now.',
          response.status,
          body?.detail?.code ?? null,
          body?.detail?.retryable,
        );
      }
      const payload = (await response.json()) as ReceiptResolveResponse;
      if (options.signal?.aborted) {
        throw new DOMException('Receipt resolution cancelled.', 'AbortError');
      }
      let nextSnapshot = resource.snapshot;
      if (resource.snapshot) {
        nextSnapshot = await applyResolvedReceiptToSnapshot(
          resource.snapshot,
          account,
          trimmed,
          payload,
          options.locator ?? null,
        );
        if (options.signal?.aborted) {
          throw new DOMException('Receipt resolution cancelled.', 'AbortError');
        }
        resource = { ...resource, snapshot: nextSnapshot };
        listeners.forEach(listener => listener());
      }
      return { status: payload.status, item: payload.item, snapshot: nextSnapshot };
    } finally {
      publishResolving(trimmed, false);
    }
  }
}
