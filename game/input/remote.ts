import { gameConfig } from "../config";
import type { InputSource, PlayerInput } from "../types";

/** The latest controller sample from a phone, written by the network layer. */
export type RemoteInputState = {
  x: number;
  y: number;
  dash: boolean;
  brace: boolean;
  /** `performance.now()` of the last packet; 0 = never. */
  receivedAt: number;
  /** Without a packet for this long, the wrestler gets neutral input. */
  timeoutMs: number;
  /** The phone's running count of DASH presses (0-255); -1 = not known yet. */
  dashes: number;
  /** When a DASH press arrived that the game has not seen yet; 0 = none. */
  pressedAt: number;
};

export function createRemoteInputState(): RemoteInputState {
  return {
    x: 0,
    y: 0,
    dash: false,
    brace: false,
    receivedAt: 0,
    timeoutMs: gameConfig.wrestler.inputTimeoutMs,
    dashes: -1,
    pressedAt: 0,
  };
}

/** A press the game could not take within this time is dropped (e.g. during the countdown). */
const PRESS_LIFETIME_MS = 200;

/** Store a packet from the phone (the caller has already dropped out-of-order ones). */
export function receiveRemoteInput(
  state: RemoteInputState,
  packet: Readonly<PlayerInput & { dashes: number }>,
  now: number,
  timeoutMs: number = gameConfig.wrestler.inputTimeoutMs,
): void {
  const newPresses = state.dashes < 0 ? 0 : (packet.dashes - state.dashes) & 0xff;
  if (newPresses > 0 && newPresses < 128) state.pressedAt = now;
  state.dashes = packet.dashes;
  state.x = packet.x;
  state.y = packet.y;
  state.dash = packet.dash;
  state.brace = packet.brace;
  state.receivedAt = now;
  state.timeoutMs = timeoutMs;
}

/**
 * An input source fed by a phone. Always uses the latest packet; if nothing arrived for
 * a while (phone asleep, connection dropped), the wrestler gets neutral input.
 *
 * DASH presses are remembered until the simulation has seen them, so a tap shorter than
 * the time between two packets, or between two frames, is never lost. Sampling with
 * `dt` 0 only looks and leaves a waiting press in place.
 */
export function createRemoteSource(
  state: RemoteInputState,
  now: () => number = () => performance.now(),
): InputSource {
  /** What the simulation was told last: it reacts to the press edge only. */
  let dashShown = false;
  return {
    sample(out: PlayerInput, _slot, _runtime, dt) {
      const time = now();
      if (state.receivedAt === 0 || time - state.receivedAt > state.timeoutMs) {
        out.x = 0;
        out.y = 0;
        out.dash = false;
        out.brace = false;
        if (dt > 0) dashShown = false;
        return;
      }
      let dash = state.dash;
      if (state.pressedAt > 0) {
        if (time - state.pressedAt > PRESS_LIFETIME_MS) state.pressedAt = 0;
        else if (dt > 0 && dashShown) {
          dash = false; // a second press: let go for one step so it counts as new
        } else {
          dash = true;
          if (dt > 0) state.pressedAt = 0;
        }
      }
      if (dt > 0) dashShown = dash;
      out.x = state.x;
      out.y = state.y;
      out.dash = dash;
      out.brace = state.brace;
    },
  };
}
