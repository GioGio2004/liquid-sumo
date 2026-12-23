import type { ControllerInput } from "./protocol";

/** Repeats of the last change on a link that may lose packets. */
const REPEAT_MS = 33;
/** With nothing new to say, still send this often, so the host knows the phone is there. */
export const INPUT_KEEPALIVE_MS = 250;

/** The path that carries input right now. */
export type InputLink = {
  /** Shortest time between two stick updates. */
  gapMs: number;
  /** Send the last change this many extra times (a lost "stop" would keep a wrestler walking). */
  repeats: number;
  send(input: Readonly<ControllerInput>, urgent: boolean): void;
};

/**
 * Decides when the controller state goes out: stick movement at a steady rate, button
 * presses and stops at once, repeats on lossy links, and a slow keep-alive when idle.
 */
export class InputPump {
  private latest: ControllerInput = { x: 0, y: 0, dash: false, brace: false, dashes: 0 };
  private dirty = true;
  private urgent = false;
  private repeatsLeft = 0;
  private lastSentAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  /** `link` returns the current path, or null while the host cannot be reached. */
  constructor(private link: () => InputLink | null) {}

  set(x: number, y: number, dash: boolean, brace: boolean): void {
    const l = this.latest;
    const qx = quantize(x);
    const qy = quantize(y);
    if (l.x === qx && l.y === qy && l.dash === dash && l.brace === brace) return;
    // Count presses: a tap that starts and ends between two packets still reaches the host.
    if (dash && !l.dash) l.dashes = (l.dashes + 1) & 0xff;
    const wasMoving = l.x !== 0 || l.y !== 0;
    const moving = qx !== 0 || qy !== 0;
    if (dash !== l.dash || brace !== l.brace || moving !== wasMoving) this.urgent = true;
    l.x = qx;
    l.y = qy;
    l.dash = dash;
    l.brace = brace;
    this.dirty = true;
    this.pump();
  }

  /** Send the current state again (a new path opened, or a packet found nobody listening). */
  resend(): void {
    this.dirty = true;
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private pump(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const link = this.link();
    if (link && (this.urgent || performance.now() - this.lastSentAt >= this.interval(link))) {
      const urgent = this.urgent;
      if (this.dirty) this.repeatsLeft = link.repeats;
      else if (this.repeatsLeft > 0) this.repeatsLeft--;
      this.dirty = false;
      this.urgent = false;
      this.lastSentAt = performance.now();
      link.send(this.latest, urgent);
    }
    const wait = link
      ? this.lastSentAt + this.interval(link) - performance.now()
      : INPUT_KEEPALIVE_MS;
    this.timer = setTimeout(() => this.pump(), Math.max(1, Math.ceil(wait)));
  }

  /** How long after the last packet the next one is due. */
  private interval(link: InputLink): number {
    if (this.dirty) return link.gapMs;
    return this.repeatsLeft > 0 ? REPEAT_MS : INPUT_KEEPALIVE_MS;
  }
}

/** Round to what a packet can carry, so invisible thumb jitter sends nothing. */
function quantize(v: number): number {
  const q = Math.round(v * 127) / 127;
  return q === 0 ? 0 : q; // never -0
}
