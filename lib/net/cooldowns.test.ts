import { describe, expect, it } from "vitest";
import { gameConfig } from "@/game/config";
import { READY, needsCooldownUpdate, predictCooldowns } from "./cooldowns";

const { dash, brace } = gameConfig.wrestler;

describe("cooldown prediction", () => {
  it("counts down in the time the game takes", () => {
    const used = { ...READY, dash: 1, brace: 1 };
    expect(predictCooldowns(used, dash.cooldownSeconds / 2).dash).toBeCloseTo(0.5);
    expect(predictCooldowns(used, brace.cooldownSeconds / 4).brace).toBeCloseTo(0.75);
    expect(predictCooldowns(used, 60)).toMatchObject({ dash: 0, brace: 0 });
  });

  it("runs the brace hold down only while bracing", () => {
    const holding = { ...READY, bracing: true, braceLeft: 1 };
    expect(predictCooldowns(holding, brace.maxHoldSeconds / 2).braceLeft).toBeCloseTo(0.5);
    expect(predictCooldowns({ ...holding, bracing: false }, 1).braceLeft).toBe(1);
  });

  it("asks for an update only when the phone cannot know", () => {
    const used = { ...READY, dash: 1 };
    const later = predictCooldowns(used, 0.4);
    expect(needsCooldownUpdate(used, 0.4, later)).toBe(false);
    expect(needsCooldownUpdate(READY, 0.4, used)).toBe(true); // a dash started
    expect(needsCooldownUpdate(used, 0.4, READY)).toBe(true); // respawned: all ready again
    expect(needsCooldownUpdate(READY, 0, { ...READY, bracing: true, braceLeft: 1 })).toBe(true);
  });
});
