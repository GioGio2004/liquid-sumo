"use client";

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
} from "react";
import type { PlayerStyle } from "@/game/config";
import { READY, predictCooldowns, type Cooldowns } from "@/lib/net/cooldowns";
import type { PhoneTransport } from "@/lib/net/phoneTransport";
import type { HostMessage } from "@/lib/net/protocol";

const STICK_RADIUS = 64;
const STICK_DEADZONE = 0.08;

/** The host's last word on the cooldowns, and when it arrived (the buttons count on from there). */
type CooldownUpdate = { cooldowns: Readonly<Cooldowns>; at: number };
type Flash = { id: number; text: string; tone: "good" | "bad" };

/**
 * The in-match phone controller: a floating joystick on the left half, DASH and BRACE on
 * the right. Renders no 3D — just DOM, pointer events and a few CSS transitions.
 */
export function Controller({
  transport,
  style,
  name,
  pointsToWin,
}: {
  transport: PhoneTransport;
  style: PlayerStyle;
  name: string;
  pointsToWin: number;
}) {
  const link = useSyncExternalStore(transport.subscribe, transport.getState, () => "connecting" as const);
  const mode = useSyncExternalStore(transport.subscribe, transport.getMode, () => null);
  const [score, setScore] = useState(0);
  const [cooldowns, setCooldowns] = useState<CooldownUpdate>({ cooldowns: READY, at: 0 });
  const [flash, setFlash] = useState<Flash | null>(null);

  // Current controller state; every change is pushed straight to the transport.
  const input = useRef({ x: 0, y: 0, dash: false, brace: false });
  const push = useCallback(() => {
    const i = input.current;
    transport.setInput(i.x, i.y, i.dash, i.brace);
  }, [transport]);

  // ── host → phone events ──────────────────────────────────────────────────
  useEffect(() => {
    let flashId = 0;
    return transport.onMessage((msg: HostMessage) => {
      switch (msg.t) {
        case "score":
          setScore(msg.score);
          break;
        case "scored":
          setFlash({ id: ++flashId, text: `You knocked out ${msg.victim}!`, tone: "good" });
          vibrate(60);
          break;
        case "ko":
          setFlash({ id: ++flashId, text: msg.by ? `${msg.by} got you!` : "You fell off!", tone: "bad" });
          vibrate([120, 60, 220]);
          break;
        case "cd":
          setCooldowns({
            cooldowns: { dash: msg.d, brace: msg.b, bracing: msg.br, braceLeft: msg.bl },
            at: performance.now(),
          });
          break;
        case "vibrate":
          vibrate(msg.ms);
          break;
        case "phase":
          if (msg.phase === "intro") setScore(0);
          break;
      }
    });
  }, [transport]);

  // Clear the flash a moment after it appears.
  useEffect(() => {
    if (!flash) return;
    const id = window.setTimeout(() => setFlash(null), 1600);
    return () => window.clearTimeout(id);
  }, [flash]);

  // ── keep the phone awake, stop page scrolling/zooming while playing ──────
  useEffect(() => {
    const root = document.documentElement;
    const prev = root.style.overscrollBehavior;
    root.style.overscrollBehavior = "none";
    let lock: WakeLockSentinel | null = null;
    const acquire = async () => {
      try {
        lock = (await navigator.wakeLock?.request("screen")) ?? null;
      } catch {
        // Not available (insecure origin, iOS < 16.4, battery saver): fine.
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void acquire();
      else transport.setInput(0, 0, false, false); // switched away: do not keep walking
    };
    void acquire();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      root.style.overscrollBehavior = prev;
      document.removeEventListener("visibilitychange", onVisible);
      void lock?.release().catch(() => {});
    };
  }, [transport]);

  // ── keyboard fallback (testing from a desktop browser) ───────────────────
  useEffect(() => {
    const keys = new Set<string>();
    const apply = () => {
      const x = (keys.has("KeyD") || keys.has("ArrowRight") ? 1 : 0) - (keys.has("KeyA") || keys.has("ArrowLeft") ? 1 : 0);
      const y = (keys.has("KeyW") || keys.has("ArrowUp") ? 1 : 0) - (keys.has("KeyS") || keys.has("ArrowDown") ? 1 : 0);
      const len = Math.hypot(x, y) || 1;
      const i = input.current;
      i.x = x / len;
      i.y = y / len;
      i.dash = keys.has("Space") || keys.has("Enter");
      i.brace = keys.has("KeyE") || keys.has("Period");
      transport.setInput(i.x, i.y, i.dash, i.brace);
    };
    const down = (e: KeyboardEvent) => {
      if (e.repeat) return;
      keys.add(e.code);
      apply();
    };
    const up = (e: KeyboardEvent) => {
      keys.delete(e.code);
      apply();
    };
    const clear = () => {
      keys.clear();
      apply();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", clear);
    };
  }, [transport]);

  // ── joystick ─────────────────────────────────────────────────────────────
  const zone = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const stick = useRef<{ pointer: number | null; ox: number; oy: number; left: number; top: number }>({
    pointer: null,
    ox: 0,
    oy: 0,
    left: 0,
    top: 0,
  });

  function stickDown(e: PointerEvent<HTMLDivElement>) {
    if (stick.current.pointer !== null) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = zone.current!.getBoundingClientRect();
    stick.current = {
      pointer: e.pointerId,
      ox: e.clientX,
      oy: e.clientY,
      left: rect.left,
      top: rect.top,
    };
    placeBase();
    base.current!.style.opacity = "1";
    knob.current!.style.transform = "translate(-50%, -50%)";
  }

  /** Put the stick's base under its current centre (a transform, so the phone never re-lays out). */
  function placeBase() {
    const s = stick.current;
    base.current!.style.transform = `translate(calc(${s.ox - s.left}px - 50%), calc(${s.oy - s.top}px - 50%))`;
  }

  function stickMove(e: PointerEvent<HTMLDivElement>) {
    const s = stick.current;
    if (s.pointer !== e.pointerId) return;
    let dx = e.clientX - s.ox;
    let dy = e.clientY - s.oy;
    const len = Math.hypot(dx, dy);
    if (len > STICK_RADIUS) {
      dx = (dx / len) * STICK_RADIUS;
      dy = (dy / len) * STICK_RADIUS;
      // The base follows the thumb, so turning back answers at once instead of only after
      // the thumb has travelled all the way back inside the ring.
      s.ox = e.clientX - dx;
      s.oy = e.clientY - dy;
      placeBase();
    }
    knob.current!.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
    const mag = Math.min(len, STICK_RADIUS) / STICK_RADIUS;
    const i = input.current;
    if (mag < STICK_DEADZONE) {
      i.x = 0;
      i.y = 0;
    } else {
      i.x = dx / STICK_RADIUS;
      i.y = -dy / STICK_RADIUS; // up the screen = forward
    }
    push();
  }

  function stickUp(e: PointerEvent<HTMLDivElement>) {
    if (stick.current.pointer !== e.pointerId) return;
    stick.current.pointer = null;
    base.current!.style.opacity = "0";
    input.current.x = 0;
    input.current.y = 0;
    push();
  }

  // ── buttons (held while the finger is down) ──────────────────────────────
  const press = useCallback(
    (e: PointerEvent<HTMLButtonElement>, button: ButtonName, down: boolean) => {
      if (down) e.currentTarget.setPointerCapture(e.pointerId);
      if (input.current[button] === down) return;
      input.current[button] = down;
      push(); // first the packet, then the buzz
      if (down && button === "dash") vibrate(15);
    },
    [push],
  );

  return (
    <div
      className="fixed inset-0 flex touch-none flex-col overflow-hidden select-none [-webkit-touch-callout:none] [-webkit-user-select:none]"
      style={{
        background: `radial-gradient(120% 90% at 30% 20%, ${style.color} 0%, ${style.belt} 75%)`,
        color: style.ink,
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* top bar */}
      <div className="flex items-center justify-between gap-4 px-5 pt-[max(env(safe-area-inset-top),12px)] pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-label={link === "open" ? "Connected" : "Connecting"}
            className={`size-2.5 shrink-0 rounded-full ${link === "open" ? "bg-[#7BE0A0]" : "animate-pulse bg-rice-paper/60"}`}
          />
          <span className="truncate font-serif text-xl">{name}</span>
          {mode && (
            <span className="shrink-0 text-[0.65rem] tracking-[0.2em] uppercase opacity-60">
              {mode === "direct" ? "direct" : "Wi-Fi relay"}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5" aria-label={`Score ${score} of ${pointsToWin}`}>
          {Array.from({ length: pointsToWin }, (_, i) => (
            <span
              key={i}
              className="size-3 rounded-full border transition-colors duration-300"
              style={{ borderColor: style.ink, background: i < score ? style.ink : "transparent" }}
            />
          ))}
        </div>
      </div>

      {link !== "open" && (
        <p className="mx-auto rounded-full bg-ink/40 px-4 py-1 text-sm text-rice-paper">
          {link === "reconnecting" ? "Reconnecting…" : "Connecting to the big screen…"}
        </p>
      )}

      <div className="relative flex min-h-0 flex-1">
        {/* left half: floating joystick */}
        <div
          ref={zone}
          className="relative h-full w-1/2"
          onPointerDown={stickDown}
          onPointerMove={stickMove}
          onPointerUp={stickUp}
          onPointerCancel={stickUp}
        >
          <span className="pointer-events-none absolute inset-x-0 bottom-6 text-center text-xs tracking-[0.3em] uppercase opacity-50">
            Move
          </span>
          <div
            ref={base}
            className="pointer-events-none absolute top-0 left-0 size-36 rounded-full border-2 opacity-0 transition-opacity duration-150 will-change-transform"
            style={{ borderColor: style.ink, background: "rgba(1,16,31,0.18)" }}
          >
            <div
              ref={knob}
              className="absolute top-1/2 left-1/2 size-16 rounded-full shadow-lg will-change-transform"
              style={{ background: style.ink, transform: "translate(-50%, -50%)" }}
            />
          </div>
        </div>

        {/* right half: DASH and BRACE */}
        <div className="flex h-full w-1/2 items-center justify-center gap-5 pr-[max(env(safe-area-inset-right),16px)]">
          <CooldownButton
            button="brace"
            label="Brace"
            hint="hold"
            update={cooldowns}
            className="size-24 self-end mb-[18%] text-sm"
            fill="#629CC5"
            text="#01101F"
            onPress={press}
          />
          <CooldownButton
            button="dash"
            label="Dash"
            update={cooldowns}
            className="size-36 text-xl"
            fill="#EC2F36"
            text="#F2EAD8"
            onPress={press}
          />
        </div>
      </div>

      {flash && (
        <div
          key={flash.id}
          className="pointer-events-none absolute inset-0 flex animate-[flash_1.6s_ease-out_forwards] items-center justify-center p-8 text-center"
          style={{ background: flash.tone === "good" ? "rgba(242,234,216,0.35)" : "rgba(1,16,31,0.55)" }}
        >
          <p className="font-serif text-4xl leading-tight" style={{ color: flash.tone === "good" ? "#01101F" : "#F2EAD8" }}>
            {flash.text}
          </p>
        </div>
      )}
    </div>
  );
}

type ButtonName = "dash" | "brace";

/** How much of a button the ink covers: 0 = ready, 1 = just used (or the brace hold is used up). */
function covered(button: ButtonName, c: Readonly<Cooldowns>): number {
  if (button === "dash") return c.dash;
  return c.bracing ? 1 - c.braceLeft : c.brace;
}

/**
 * A round action button with its cooldown as an ink sweep. The sweep counts down on the
 * phone, frame by frame and outside React, so it is smooth however rarely the host writes.
 */
const CooldownButton = memo(function CooldownButton({
  button,
  label,
  hint,
  update,
  className,
  fill,
  text,
  onPress,
}: {
  button: ButtonName;
  label: string;
  hint?: string;
  update: CooldownUpdate;
  className: string;
  fill: string;
  text: string;
  onPress: (e: PointerEvent<HTMLButtonElement>, button: ButtonName, down: boolean) => void;
}) {
  const sweep = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let frame = 0;
    const draw = () => {
      const now = predictCooldowns(update.cooldowns, (performance.now() - update.at) / 1000);
      const part = covered(button, now);
      sweep.current!.style.background =
        part > 0.001
          ? `conic-gradient(rgba(1,16,31,0.55) ${(part * 360).toFixed(1)}deg, transparent 0deg)`
          : "none";
      const moving = button === "brace" && now.bracing ? now.braceLeft > 0 : part > 0.001;
      if (moving) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [button, update]);

  const active = button === "brace" && update.cooldowns.bracing;
  const down = (e: PointerEvent<HTMLButtonElement>) => onPress(e, button, true);
  const up = (e: PointerEvent<HTMLButtonElement>) => onPress(e, button, false);
  return (
    <button
      type="button"
      onPointerDown={down}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      className={`relative grid shrink-0 touch-none place-items-center overflow-hidden rounded-full border-2 font-medium tracking-[0.18em] uppercase shadow-[0_10px_30px_-10px_rgba(1,16,31,0.7)] transition-transform duration-100 active:scale-95 ${className}`}
      style={{
        background: fill,
        color: text,
        borderColor: "rgba(242,234,216,0.85)",
        boxShadow: active ? `0 0 0 6px rgba(242,234,216,0.45)` : undefined,
      }}
    >
      <span ref={sweep} aria-hidden className="absolute inset-0" />
      <span className="relative flex flex-col items-center leading-tight">
        {label}
        {hint && <span className="text-[0.6rem] tracking-[0.2em] opacity-70">{hint}</span>}
      </span>
    </button>
  );
});

function vibrate(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // iOS has no vibration API.
  }
}
