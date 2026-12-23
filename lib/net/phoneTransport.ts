"use client";

import type { ConvexReactClient } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { HOST_PEER } from "@/convex/shared";
import type { PlayerSeat } from "@/lib/sessions";
import {
  EVENTS_CHANNEL,
  INPUT_CHANNEL,
  RELAY_ALIVE_MS,
  encodeInput,
  encodeRelayInput,
  iceServers,
  parseHostMessage,
  parseSignal,
  type HostMessage,
  type LinkMode,
  type SignalPayload,
} from "./protocol";
import { InputPump, type InputLink } from "./inputPump";
import { RelaySender, RelayStream, randomRelayKey } from "./relayClient";

export type PhoneLinkState = "connecting" | "open" | "reconnecting";

/** No answer from the host within this long → try again. */
const ANSWER_TIMEOUT_MS = 10_000;
/** "disconnected" can recover on its own; give it this long before reconnecting. */
const DISCONNECTED_GRACE_MS = 3_000;
/** Direct-link retries. Once the relay carries the controller, retry only occasionally. */
const RETRY_DELAYS_MS = [800, 1_500, 3_000, 5_000, 10_000];
const RETRY_WHILE_RELAYING_MS = 30_000;
/** Re-announce the relay key this often while the host is silent on the relay. */
const RELAY_ANNOUNCE_MS = 4_000;
const STATUS_CHECK_MS = 1_000;

/** Stick updates on the direct link: one per screen frame, and tiny (6 bytes). */
const DIRECT_GAP_MS = 16;
const DIRECT_REPEATS = 3;
/** On the relay each update is a web request: fast when the server is near, fewer when far. */
const RELAY_GAP_NEAR_MS = 20;
const RELAY_GAP_FAR_MS = 40;
const RELAY_NEAR_RTT_MS = 60;

type SignalRow = {
  id: Id<"signals">;
  from: string;
  kind: "offer" | "answer" | "ice" | "relay";
  payload: string;
};

/**
 * A phone's connection to the host screen.
 *
 * Two paths run side by side:
 * - a direct WebRTC link (signalled through Convex): lowest latency, preferred;
 * - the Wi-Fi relay (HTTP through this app's own server): works wherever the page loads,
 *   used when the network or a firewall blocks WebRTC.
 * Input goes out on the direct link when it is open, else on the relay. Reconnects by itself.
 */
export class PhoneTransport {
  state: PhoneLinkState = "connecting";
  mode: LinkMode | null = null;

  private pc: RTCPeerConnection | null = null;
  private input: RTCDataChannel | null = null;
  private events: RTCDataChannel | null = null;
  private sid = "";
  private remoteSet = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private processed = new Set<string>();
  private unwatch: () => void;
  private intervals: number[] = [];
  private retryTimer = 0;
  private graceTimer = 0;
  private answerTimer = 0;
  private attempts = 0;
  private everConnected = false;
  private disposed = false;

  // Wi-Fi relay
  private readonly relayKey = randomRelayKey();
  private relayStream = new RelayStream((_ch, data) => this.onRelayMessage(data));
  private relaySender = new RelaySender();
  private lastRelayFromHost = 0;
  private lastAnnounce = 0;

  private pump = new InputPump(() => this.inputLink());
  private seq = 0;
  private readonly directLink: InputLink = {
    gapMs: DIRECT_GAP_MS,
    repeats: DIRECT_REPEATS,
    send: (input) => this.input?.send(encodeInput(this.nextSeq(), input)),
  };
  private readonly relayLink: InputLink = {
    gapMs: RELAY_GAP_FAR_MS,
    repeats: 0,
    send: (input, urgent) =>
      this.relaySender.sendLatest(
        `${this.relayKey}.up`,
        "in",
        encodeRelayInput(this.nextSeq(), input),
        urgent,
        () => this.pump.resend(),
      ),
  };

  private stateListeners = new Set<() => void>();
  private messageListeners = new Set<(msg: HostMessage) => void>();

  constructor(
    private client: ConvexReactClient,
    private code: string,
    private seat: PlayerSeat,
  ) {
    const watch = client.watchQuery(api.signals.listForPeer, { code, auth: seat });
    const onUpdate = () => this.onSignals(watch.localQueryResult() ?? []);
    this.unwatch = watch.onUpdate(onUpdate);
    onUpdate();

    this.relayStream.setChannels([`${this.relayKey}.down`]);
    this.announceRelay();

    this.intervals.push(window.setInterval(() => this.tick(), STATUS_CHECK_MS));
    this.connect();
  }

  // ── public API ───────────────────────────────────────────────────────────

  /** Update the controller state: buttons go out at once, stick movement at a steady rate. */
  setInput(x: number, y: number, dash: boolean, brace: boolean): void {
    this.pump.set(x, y, dash, brace);
  }

  onMessage(listener: (msg: HostMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  getState = (): PhoneLinkState => this.state;
  getMode = (): LinkMode | null => this.mode;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unwatch();
    for (const id of this.intervals) window.clearInterval(id);
    this.clearTimers();
    this.pump.stop();
    this.teardown();
    this.relayStream.close();
    this.stateListeners.clear();
    this.messageListeners.clear();
  }

  // ── direct link (WebRTC) ─────────────────────────────────────────────────

  private connect(): void {
    if (this.disposed) return;
    this.teardown();
    this.clearTimers();
    this.sid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.remoteSet = false;
    this.pendingIce = [];

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: iceServers() });
    } catch {
      // No WebRTC here (old browser, blocked): the relay carries everything.
      this.scheduleReconnect();
      return;
    }
    this.pc = pc;
    const input = pc.createDataChannel(INPUT_CHANNEL, { ordered: false, maxRetransmits: 0 });
    input.binaryType = "arraybuffer";
    const events = pc.createDataChannel(EVENTS_CHANNEL);
    this.input = input;
    this.events = events;

    const sid = this.sid;
    pc.onicecandidate = (e) => {
      if (e.candidate && sid === this.sid) {
        this.signal("ice", { sid, candidate: e.candidate.toJSON() });
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      this.recompute(); // a stalled direct link hands over to the relay at once
      const s = pc.connectionState;
      if (s === "failed" || s === "closed") this.scheduleReconnect();
      else if (s === "disconnected") {
        window.clearTimeout(this.graceTimer);
        this.graceTimer = window.setTimeout(() => {
          if (pc === this.pc && pc.connectionState !== "connected") this.scheduleReconnect();
        }, DISCONNECTED_GRACE_MS);
      }
    };
    events.onopen = () => {
      if (pc !== this.pc) return;
      this.attempts = 0;
      window.clearTimeout(this.answerTimer);
      this.recompute();
    };
    events.onclose = () => {
      if (pc === this.pc) this.scheduleReconnect();
    };
    events.onmessage = (m) => this.onHostMessage(m.data, "direct");

    void (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (pc !== this.pc) return;
        this.signal("offer", { sid, sdp: pc.localDescription!.toJSON() });
        this.answerTimer = window.setTimeout(() => {
          if (pc === this.pc && this.events?.readyState !== "open") this.scheduleReconnect();
        }, ANSWER_TIMEOUT_MS);
      } catch {
        this.scheduleReconnect();
      }
    })();
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    this.teardown();
    this.recompute();
    window.clearTimeout(this.retryTimer);
    const delay = this.relayAlive()
      ? RETRY_WHILE_RELAYING_MS
      : RETRY_DELAYS_MS[Math.min(this.attempts, RETRY_DELAYS_MS.length - 1)];
    this.attempts++;
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
  }

  private teardown(): void {
    const pc = this.pc;
    this.pc = null;
    this.input = null;
    this.events = null;
    if (!pc) return;
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.close();
  }

  private clearTimers(): void {
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.graceTimer);
    window.clearTimeout(this.answerTimer);
  }

  private onSignals(rows: SignalRow[]): void {
    if (this.disposed) return;
    const fresh = rows.filter((r) => !this.processed.has(r.id));
    if (fresh.length === 0) return;
    for (const row of fresh) {
      this.processed.add(row.id);
      void this.handleSignal(row);
    }
    void this.client
      .mutation(api.signals.consume, { code: this.code, auth: this.seat, ids: fresh.map((r) => r.id) })
      .catch(() => {});
  }

  private async handleSignal(row: SignalRow): Promise<void> {
    const payload = parseSignal(row.payload);
    const pc = this.pc;
    if (!payload || !pc || payload.sid !== this.sid) return; // stale attempt
    try {
      if (row.kind === "answer" && payload.sdp && !this.remoteSet) {
        await pc.setRemoteDescription(payload.sdp);
        this.remoteSet = true;
        for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      } else if (row.kind === "ice" && payload.candidate) {
        if (this.remoteSet) await pc.addIceCandidate(payload.candidate).catch(() => {});
        else this.pendingIce.push(payload.candidate);
      }
    } catch {
      this.scheduleReconnect();
    }
  }

  private signal(kind: "offer" | "ice" | "relay", payload: SignalPayload): void {
    void this.client
      .mutation(api.signals.send, {
        code: this.code,
        auth: this.seat,
        to: HOST_PEER,
        kind,
        payload: JSON.stringify(payload),
      })
      .catch(() => {});
  }

  // ── Wi-Fi relay ──────────────────────────────────────────────────────────

  /** Tell the host (through Convex) which relay key this phone listens on. */
  private announceRelay(): void {
    this.lastAnnounce = performance.now();
    this.signal("relay", { sid: this.relayKey, key: this.relayKey });
  }

  private relayAlive(): boolean {
    return this.lastRelayFromHost > 0 && performance.now() - this.lastRelayFromHost < RELAY_ALIVE_MS;
  }

  private onRelayMessage(data: string): void {
    this.lastRelayFromHost = performance.now();
    this.onHostMessage(data, "relay");
    this.recompute();
  }

  // ── data ─────────────────────────────────────────────────────────────────

  /** The direct link is up and actually passing packets ("disconnected" = it has stalled). */
  private directAlive(): boolean {
    return this.events?.readyState === "open" && this.pc?.connectionState === "connected";
  }

  private inputLink(): InputLink | null {
    if (this.directAlive() && this.input?.readyState === "open") return this.directLink;
    if (!this.relayAlive()) return null;
    const rtt = this.relaySender.rttMs;
    const near = rtt !== null && rtt < RELAY_NEAR_RTT_MS;
    this.relayLink.gapMs = near ? RELAY_GAP_NEAR_MS : RELAY_GAP_FAR_MS;
    return this.relayLink;
  }

  private nextSeq(): number {
    this.seq = (this.seq + 1) & 0xffff;
    return this.seq;
  }

  private onHostMessage(data: unknown, via: LinkMode): void {
    const msg = parseHostMessage(data);
    if (!msg) return;
    if (msg.t === "ping") {
      const pong = JSON.stringify({ t: "pong", at: msg.at });
      if (via === "direct" && this.events?.readyState === "open") this.events.send(pong);
      else if (via === "relay") this.relaySender.sendLatest(`${this.relayKey}.up`, "pong", pong);
      return;
    }
    for (const l of this.messageListeners) l(msg);
  }

  /** Once a second: notice a silent relay, re-announce it, refresh the state. */
  private tick(): void {
    if (this.disposed) return;
    if (!this.directAlive() && !this.relayAlive() && performance.now() - this.lastAnnounce > RELAY_ANNOUNCE_MS) {
      // The host may have reloaded and forgotten our key.
      this.announceRelay();
    }
    this.recompute();
  }

  private recompute(): void {
    if (this.mode === "direct" && !this.directAlive() && this.lastRelayFromHost > 0) {
      // The direct link just dropped. The host still listens on the relay but had no reason
      // to use it, so do not wait to hear from it: carry on there at once.
      this.lastRelayFromHost = performance.now();
    }
    const mode: LinkMode | null = this.directAlive() ? "direct" : this.relayAlive() ? "relay" : null;
    if (mode) this.everConnected = true;
    const state: PhoneLinkState = mode ? "open" : this.everConnected ? "reconnecting" : "connecting";
    if (state === this.state && mode === this.mode) return;
    const switched = mode !== null && mode !== this.mode;
    this.state = state;
    this.mode = mode;
    if (switched) this.pump.resend(); // the new path starts with the current input
    for (const l of this.stateListeners) l();
  }
}
