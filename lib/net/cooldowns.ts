import { gameConfig } from "@/game/config";

/**
 * A wrestler's dash and brace timers as fractions still to wait (0 = ready).
 * The host sends them only when something happens; the phone counts down by itself.
 */
export type Cooldowns = {
  dash: number;
  brace: number;
  bracing: boolean;
  /** Brace hold time left (1 = just started). */
  braceLeft: number;
};

export const READY: Readonly<Cooldowns> = { dash: 0, brace: 0, bracing: false, braceLeft: 0 };

/** Resend when the phone's own countdown would be off by more than this. */
const DRIFT = 0.08;

const { dash, brace } = gameConfig.wrestler;

/** Where the timers are `seconds` after `c` was taken, if nothing else happens. */
export function predictCooldowns(c: Readonly<Cooldowns>, seconds: number): Cooldowns {
  return {
    dash: Math.max(0, c.dash - seconds / dash.cooldownSeconds),
    brace: Math.max(0, c.brace - seconds / brace.cooldownSeconds),
    bracing: c.bracing,
    braceLeft: c.bracing ? Math.max(0, c.braceLeft - seconds / brace.maxHoldSeconds) : c.braceLeft,
  };
}

/** Does a phone that last heard `sent`, `seconds` ago, need to be told about `actual`? */
export function needsCooldownUpdate(
  sent: Readonly<Cooldowns>,
  seconds: number,
  actual: Readonly<Cooldowns>,
): boolean {
  const shown = predictCooldowns(sent, seconds);
  return (
    shown.bracing !== actual.bracing ||
    Math.abs(shown.dash - actual.dash) > DRIFT ||
    Math.abs(shown.brace - actual.brace) > DRIFT ||
    (actual.bracing && Math.abs(shown.braceLeft - actual.braceLeft) > DRIFT)
  );
}
