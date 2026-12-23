import { describe, expect, it } from "vitest";
import { gameConfig } from "../config";
import { NEUTRAL_INPUT, type PlayerInput } from "../types";
import type { GameRuntime } from "../runtime";
import { createRemoteInputState, createRemoteSource, receiveRemoteInput } from "./remote";

const runtime = {} as GameRuntime;
const STEP = 1 / 60;

function setup() {
  const clock = { now: 1000 };
  const state = createRemoteInputState();
  const source = createRemoteSource(state, () => clock.now);
  const sample = (dt = STEP) => {
    const out: PlayerInput = { x: 9, y: 9, dash: true, brace: true };
    source.sample(out, 0, runtime, dt);
    return out;
  };
  const receive = (packet: Partial<PlayerInput & { dashes: number }>, timeoutMs?: number) =>
    receiveRemoteInput(state, { ...NEUTRAL_INPUT, dashes: 0, ...packet }, clock.now, timeoutMs);
  return { clock, sample, receive };
}

describe("remote input source", () => {
  it("is neutral before any packet", () => {
    expect(setup().sample()).toEqual(NEUTRAL_INPUT);
  });

  it("passes the latest packet through", () => {
    const { clock, sample, receive } = setup();
    receive({ x: 0.3, y: -0.7, dash: true });
    clock.now += 100;
    expect(sample()).toEqual({ x: 0.3, y: -0.7, dash: true, brace: false });
  });

  it("goes neutral when packets stop, later on the relay than on the direct link", () => {
    const { inputTimeoutMs, relayInputTimeoutMs } = gameConfig.wrestler;
    const { clock, sample, receive } = setup();
    receive({ x: 1, brace: true });
    clock.now += inputTimeoutMs + 1;
    expect(sample()).toEqual(NEUTRAL_INPUT);
    receive({ x: 1 }, relayInputTimeoutMs);
    clock.now += inputTimeoutMs + 1;
    expect(sample().x).toBe(1);
    clock.now += relayInputTimeoutMs;
    expect(sample()).toEqual(NEUTRAL_INPUT);
  });
});

describe("dash presses", () => {
  it("shows a tap that was over before its packet arrived, exactly once", () => {
    const { sample, receive } = setup();
    receive({ dashes: 4 });
    expect(sample().dash).toBe(false);
    receive({ dash: false, dashes: 5 });
    expect([sample().dash, sample().dash, sample().dash]).toEqual([true, false, false]);
  });

  it("shows one press while the button is held", () => {
    const { sample, receive } = setup();
    receive({ dashes: 0 });
    receive({ dash: true, dashes: 1 });
    expect([sample().dash, sample().dash]).toEqual([true, true]);
    receive({ dash: false, dashes: 1 });
    expect(sample().dash).toBe(false);
  });

  it("lets go for one step when a second press follows with no release in between", () => {
    const { sample, receive } = setup();
    receive({ dashes: 0 });
    receive({ dash: true, dashes: 1 });
    expect(sample().dash).toBe(true);
    receive({ dash: true, dashes: 2 });
    expect([sample().dash, sample().dash, sample().dash]).toEqual([false, true, true]);
  });

  it("is not used up by the debug readout (dt 0)", () => {
    const { sample, receive } = setup();
    receive({ dashes: 0 });
    receive({ dashes: 1 });
    expect(sample(0).dash).toBe(true);
    expect(sample().dash).toBe(true);
    expect(sample().dash).toBe(false);
  });

  it("forgets a press the game could not take in time", () => {
    const { clock, sample, receive } = setup();
    receive({ dashes: 0 });
    receive({ dashes: 1 });
    clock.now += 400;
    receive({ dashes: 1 });
    expect(sample().dash).toBe(false);
  });

  it("copes with the counter wrapping, and does not dash on a phone's first packet", () => {
    const { sample, receive } = setup();
    receive({ dashes: 255 });
    expect(sample().dash).toBe(false);
    receive({ dashes: 0 });
    expect(sample().dash).toBe(true);
  });
});
