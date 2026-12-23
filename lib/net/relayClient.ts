"use client";

// Browser side of the Wi-Fi relay (see lib/relay/hub.ts). Plain HTTP to the same server
// that served the page, so it works wherever the page itself loads.

const RELAY_URL = "/api/relay";

/** Snapshot requests under way at once: a slow round trip must not hold back newer input. */
const MAX_PARALLEL = 6;
/** Extra requests allowed for button presses, so they never wait behind stick updates. */
const URGENT_EXTRA = 2;
/** Give up on a stuck request after this long, so it cannot block its slot. */
const REQUEST_TIMEOUT_MS = 4_000;
/** Wait this long before retrying a message nobody was listening for. */
const RETRY_DELAY_MS = 250;
/** Ordered messages kept per channel while the network is slow. */
const MAX_QUEUED = 32;

/** Hosting platforms cut long streams (Vercel: 5 minutes). Replace ours well before that. */
const STREAM_ROTATE_MS = 240_000;
/** A replaced stream stays open this long, so messages already on their way still arrive. */
const STREAM_OVERLAP_MS = 1_500;
const STREAM_RETRY_MS = 1_000;
const REMEMBERED_IDS = 256;

export function randomRelayKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Listens on relay channels. A new stream always opens before the old one closes (when the
 * channels change, or when a stream gets old), so there is no gap without input.
 */
export class RelayStream {
  private channels: string[] = [];
  private live: EventSource | null = null;
  private next: EventSource | null = null;
  private retiring = new Map<EventSource, number>();
  private rotateTimer = 0;
  private retryTimer = 0;
  /** Ids of recent messages: while two streams overlap, each message arrives twice. */
  private seen = new Set<string>();

  constructor(private onMessage: (channel: string, data: string) => void) {}

  setChannels(channels: string[]): void {
    this.channels = channels;
    if (channels.length === 0) this.close();
    else this.open();
  }

  close(): void {
    window.clearTimeout(this.rotateTimer);
    window.clearTimeout(this.retryTimer);
    this.live?.close();
    this.next?.close();
    this.live = null;
    this.next = null;
    for (const [source, timer] of this.retiring) {
      window.clearTimeout(timer);
      source.close();
    }
    this.retiring.clear();
  }

  private open(): void {
    window.clearTimeout(this.rotateTimer);
    window.clearTimeout(this.retryTimer);
    this.next?.close();
    const source = new EventSource(`${RELAY_URL}?ch=${this.channels.join(",")}`);
    this.next = source;
    source.onopen = () => this.onOpen(source);
    source.onerror = () => this.onError(source);
    source.onmessage = (event) => this.receive(event.data);
  }

  private onOpen(source: EventSource): void {
    if (source === this.next) {
      if (this.live) this.retire(this.live);
      this.live = source;
      this.next = null;
    }
    if (source !== this.live) return;
    window.clearTimeout(this.rotateTimer);
    this.rotateTimer = window.setTimeout(() => this.open(), STREAM_ROTATE_MS);
  }

  private onError(source: EventSource): void {
    // Dropped connections reconnect by themselves; an error response closes for good.
    if (source.readyState !== EventSource.CLOSED) return;
    if (source === this.next) this.next = null;
    else if (source === this.live) this.live = null;
    else return;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => this.open(), STREAM_RETRY_MS);
  }

  private retire(source: EventSource): void {
    const timer = window.setTimeout(() => {
      this.retiring.delete(source);
      source.close();
    }, STREAM_OVERLAP_MS);
    this.retiring.set(source, timer);
  }

  private receive(raw: unknown): void {
    let message: { ch?: unknown; d?: unknown; i?: unknown };
    try {
      message = JSON.parse(raw as string) as typeof message;
    } catch {
      return; // Ignore malformed events.
    }
    const { ch, d, i } = message;
    if (typeof ch !== "string" || typeof d !== "string") return;
    if (typeof i === "string") {
      if (this.seen.has(i)) return;
      this.seen.add(i);
      if (this.seen.size > REMEMBERED_IDS) this.seen.delete(this.seen.values().next().value!);
    }
    this.onMessage(ch, d);
  }
}

/** How many listeners got the message; null when the request itself failed. */
type PostResult = number | null;

type Snapshot = { d: string; onUndelivered?: () => void };
type Lane = { inFlight: number; waiting: Snapshot | null };

/**
 * Sends relay messages.
 * - `sendLatest`: snapshots (stick, cooldowns, pings). Several requests run side by side, so
 *   updates flow at a steady rate whatever the round trip. They may overtake each other: the
 *   receiver orders them by sequence number. When too many are under way only the newest waits.
 * - `sendOrdered`: events that all matter (score, knockouts), one at a time per channel.
 */
export class RelaySender {
  /** Smoothed request time in ms (null until the first answer). */
  rttMs: number | null = null;

  private lanes = new Map<string, Lane>();
  private queues = new Map<string, string[]>();

  sendLatest(ch: string, key: string, d: string, urgent = false, onUndelivered?: () => void): void {
    const id = `${ch}|${key}`;
    let lane = this.lanes.get(id);
    if (!lane) this.lanes.set(id, (lane = { inFlight: 0, waiting: null }));
    const snapshot = { d, onUndelivered };
    if (lane.inFlight >= MAX_PARALLEL + (urgent ? URGENT_EXTRA : 0)) {
      lane.waiting = snapshot;
      return;
    }
    lane.waiting = null; // this one is newer
    void this.run(ch, lane, snapshot);
  }

  sendOrdered(ch: string, d: string): void {
    const queue = this.queues.get(ch);
    if (queue) {
      if (queue.length >= MAX_QUEUED) queue.shift();
      queue.push(d);
      return;
    }
    this.queues.set(ch, [d]);
    void this.drain(ch);
  }

  private async run(ch: string, lane: Lane, snapshot: Snapshot): Promise<void> {
    lane.inFlight++;
    const delivered = await this.post(ch, snapshot.d);
    lane.inFlight--;
    if (lane.waiting && lane.inFlight < MAX_PARALLEL) {
      const next = lane.waiting;
      lane.waiting = null;
      void this.run(ch, lane, next);
    } else if (delivered === 0) snapshot.onUndelivered?.();
  }

  private async drain(ch: string): Promise<void> {
    const queue = this.queues.get(ch)!;
    while (queue.length > 0) {
      const d = queue.shift()!;
      if ((await this.post(ch, d)) === 0) {
        // Nobody was listening (the other side is reconnecting): one more try.
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        await this.post(ch, d);
      }
    }
    this.queues.delete(ch);
  }

  private async post(ch: string, d: string): Promise<PostResult> {
    const startedAt = performance.now();
    try {
      const response = await fetch(RELAY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ch, d }),
        cache: "no-store",
        priority: "high",
        signal: "timeout" in AbortSignal ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      });
      if (!response.ok) return null;
      const { delivered } = (await response.json()) as { delivered?: unknown };
      const took = performance.now() - startedAt;
      this.rttMs = this.rttMs === null ? took : this.rttMs + (took - this.rttMs) * 0.2;
      return typeof delivered === "number" ? delivered : null;
    } catch {
      return null; // Network hiccup: newer messages make up for it.
    }
  }
}
