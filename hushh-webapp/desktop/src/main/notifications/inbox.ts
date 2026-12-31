// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** A stream this quiet is gone. */
const SILENT_FOR = 90_000;
const CHECK_WITH_SIGNAL = 5 * 60_000;
/** Without a signal an incoming call is only found by looking, and it rings for less than a minute. */
const CHECK_WITHOUT_SIGNAL = 10_000;
const LONGEST_WAIT = 60_000;
const jitter = (ms: number) => ms * (0.75 + Math.random() / 2);

export interface InboxItem {
  id: number;
  title?: string;
  body?: string;
  data: Record<string, string>;
  seconds_left?: number;
}

interface Options {
  address: string;
  request: typeof fetch;
  allowsSignal(address: string): boolean;
  onItems(items: InboxItem[]): Promise<void>;
  /** One no longer knows this installation. */
  onRefused(): void;
}

class Refused extends Error {}

/**
 * Reads this installation's waiting notifications from One, and listens for the signal that there
 * are new ones. The signal is any address that streams server-sent events. It carries no content,
 * so One can move it to another service without a new app version.
 */
export class Inbox {
  private credential: string | null = null;
  private run: object | null = null;
  private again = false;
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private stream: { address: string; abort: AbortController } | null = null;
  private readonly seen = new Set<number>();

  constructor(private readonly options: Options) {}

  start(credential: string) {
    if (this.credential === credential) return;
    this.stop();
    this.credential = credential;
    this.failures = 0;
    void this.check();
  }

  stop() {
    this.credential = null;
    this.run = null;
    this.seen.clear();
    clearTimeout(this.timer);
    this.closeStream();
  }

  /** After sleep the old stream can look alive while nothing arrives. */
  wake() {
    if (!this.credential) return;
    this.closeStream();
    this.failures = 0;
    void this.check();
  }

  /** One read at a time. Signals during a read lead to one more read. */
  private async check() {
    if (this.run) {
      this.again = true;
      return;
    }
    const run = (this.run = {});
    clearTimeout(this.timer);
    let next = CHECK_WITHOUT_SIGNAL;
    try {
      let received: number[] = [];
      do {
        this.again = false;
        const { signal, items } = await this.read(received);
        if (this.run !== run) return;
        void this.listen(signal);
        const fresh = items.filter(({ id }) => !this.seen.has(id));
        fresh.forEach(({ id }) => this.seen.add(id));
        await this.options.onItems(fresh);
        if (this.run !== run) return;
        received = items.map(({ id }) => id);
      } while (received.length || this.again);
      this.failures = 0;
      this.seen.clear();
      if (this.stream) next = CHECK_WITH_SIGNAL;
    } catch (error) {
      if (this.run !== run) return;
      if (error instanceof Refused) {
        this.stop();
        this.options.onRefused();
        return;
      }
      next = this.wait();
    }
    this.run = null;
    this.checkIn(next);
  }

  private wait() {
    return Math.min(LONGEST_WAIT, 1000 * 2 ** this.failures++);
  }
  private checkIn(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), jitter(ms));
  }

  private async read(received: number[]): Promise<{ signal?: string; items: InboxItem[] }> {
    const response = await this.options.request(this.options.address, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/json", authorization: `Desktop ${this.credential}` },
      body: JSON.stringify({ received }),
    });
    if (response.status === 401) throw new Refused();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  private closeStream() {
    const open = this.stream;
    this.stream = null;
    open?.abort.abort();
  }

  private async listen(address?: string) {
    if (address && this.stream?.address === address) return;
    this.closeStream();
    if (!address || !this.options.allowsSignal(address)) return;
    const stream = { address, abort: new AbortController() };
    this.stream = stream;
    let quiet: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => stream.abort.abort(), SILENT_FOR);
    };
    try {
      heard();
      const response = await this.options.request(address, {
        credentials: "omit",
        cache: "no-store",
        signal: stream.abort.signal,
        headers: { accept: "text/event-stream" },
      });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await this.follow(response.body, heard);
    } catch {
      // It closed. The next read asks One for the address again, in case the signal moved.
    } finally {
      clearTimeout(quiet);
    }
    if (this.stream !== stream) return;
    this.stream = null;
    stream.abort.abort();
    this.checkIn(this.wait());
  }

  private async follow(body: ReadableStream<Uint8Array>, heard: () => void) {
    const decoder = new TextDecoder();
    let rest = "";
    let event = "";
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      heard();
      const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
      rest = lines.pop()!.slice(-4096);
      for (const line of lines) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (!line) event = "";
        else if (!line.startsWith("data:")) continue;
        else if (event === "cancel" || event === "auth_revoked") return;
        else if (!/keep-?alive|heartbeat|ping/.test(event)) void this.check();
      }
    }
  }
}
