import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INPUT_KEEPALIVE_MS, InputPump, type InputLink } from "./inputPump";
import type { ControllerInput } from "./protocol";

type Sent = ControllerInput & { at: number; urgent: boolean };

function setup(link: { gapMs?: number; repeats?: number } = {}) {
  const sent: Sent[] = [];
  const path: InputLink = {
    gapMs: link.gapMs ?? 40,
    repeats: link.repeats ?? 0,
    send: (input, urgent) => sent.push({ ...input, urgent, at: performance.now() }),
  };
  const state = { link: path as InputLink | null };
  const pump = new InputPump(() => state.link);
  return { sent, pump, state };
}

describe("InputPump", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("sends stick movement at a steady rate, always the newest position", () => {
    const { sent, pump } = setup({ gapMs: 40 });
    pump.set(0.1, 0, false, false); // starts moving: at once
    for (let i = 1; i <= 40; i++) {
      vi.advanceTimersByTime(10);
      pump.set(0.1 + i * 0.02, 0, false, false);
    }
    const gaps = sent.slice(1).map((s, i) => s.at - sent[i].at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(39);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(51);
    vi.advanceTimersByTime(40);
    expect(sent.at(-1)!.x).toBeCloseTo(0.9, 2);
    pump.stop();
  });

  it("sends button presses and stops at once", () => {
    const { sent, pump } = setup({ gapMs: 40 });
    pump.set(1, 0, false, false);
    vi.advanceTimersByTime(2);
    pump.set(1, 0, true, false);
    vi.advanceTimersByTime(2);
    pump.set(0, 0, true, false);
    expect(sent.map((s) => [s.x, s.dash, s.urgent])).toEqual([
      [1, false, true],
      [1, true, true],
      [0, true, true],
    ]);
    pump.stop();
  });

  it("counts a tap even when nothing could be sent while it lasted", () => {
    const { sent, pump, state } = setup();
    const link = state.link;
    state.link = null;
    pump.set(0, 0, true, false);
    pump.set(0, 0, false, false);
    state.link = link;
    pump.resend();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ dash: false, dashes: 1 });
    pump.stop();
  });

  it("repeats the last change on a lossy link, then only keeps alive", () => {
    const { sent, pump } = setup({ gapMs: 16, repeats: 3 });
    pump.set(0.5, 0.5, false, false);
    vi.advanceTimersByTime(110);
    expect(sent).toHaveLength(4);
    vi.advanceTimersByTime(INPUT_KEEPALIVE_MS * 4);
    expect(sent.length).toBeGreaterThanOrEqual(7);
    expect(sent.length).toBeLessThanOrEqual(8);
    pump.stop();
  });

  it("ignores movement too small for a packet to carry", () => {
    const { sent, pump } = setup();
    pump.set(0.5, 0, false, false);
    vi.advanceTimersByTime(50);
    pump.set(0.501, 0, false, false);
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(1);
    pump.stop();
  });

  it("sends nothing after stop", () => {
    const { sent, pump } = setup();
    pump.stop();
    pump.set(1, 0, true, false);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(0);
  });
});
