import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelaySender, RelayStream } from "./relayClient";

type Call = { d: string; ch: string; answer: (delivered: number) => Promise<void>; fail: () => Promise<void> };

describe("RelaySender", () => {
  let calls: Call[];
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    vi.stubGlobal("fetch", (_url: string, init: { body: string }) => {
      return new Promise((resolve, reject) => {
        const { ch, d } = JSON.parse(init.body) as { ch: string; d: string };
        calls.push({
          ch,
          d,
          answer: (delivered) => {
            resolve({ ok: true, json: async () => ({ delivered }) });
            return settle().then(() => undefined);
          },
          fail: () => {
            reject(new Error("offline"));
            return settle().then(() => undefined);
          },
        });
      });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not make newer input wait for older requests", () => {
    const sender = new RelaySender();
    for (let i = 0; i < 4; i++) sender.sendLatest("a.up", "in", String(i));
    expect(calls.map((c) => c.d)).toEqual(["0", "1", "2", "3"]);
  });

  it("holds back only the newest snapshot when the network is stuck", async () => {
    const sender = new RelaySender();
    for (let i = 0; i < 20; i++) sender.sendLatest("a.up", "in", String(i));
    expect(calls).toHaveLength(6);
    sender.sendLatest("a.up", "in", "press", true);
    expect(calls.at(-1)!.d).toBe("press"); // buttons do not wait
    for (let i = 20; i < 30; i++) sender.sendLatest("a.up", "in", String(i));
    await calls[0].answer(1);
    await calls[1].fail();
    expect(calls.map((c) => c.d).slice(7)).toEqual(["29"]);
  });

  it("reports input that reached nobody", async () => {
    const sender = new RelaySender();
    const missed = vi.fn();
    sender.sendLatest("a.up", "in", "0", false, missed);
    sender.sendLatest("a.up", "in", "1", false, missed);
    await calls[0].answer(1);
    expect(missed).not.toHaveBeenCalled();
    await calls[1].answer(0);
    expect(missed).toHaveBeenCalledTimes(1);
  });

  it("keeps events in order, and one phone never waits for another", async () => {
    const sender = new RelaySender();
    sender.sendOrdered("a.down", "a1");
    sender.sendOrdered("a.down", "a2");
    sender.sendOrdered("b.down", "b1");
    expect(calls.map((c) => c.d)).toEqual(["a1", "b1"]);
    await calls[0].answer(1);
    expect(calls.map((c) => c.d)).toEqual(["a1", "b1", "a2"]);
  });

  it("tries an event once more when nobody was listening", async () => {
    const sender = new RelaySender();
    sender.sendOrdered("a.down", "score");
    await calls[0].answer(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.map((c) => c.d)).toEqual(["score", "score"]);
    await calls[1].answer(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
  });
});

class FakeEventSource {
  static readonly CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  refuse() {
    this.readyState = 2;
    this.onerror?.();
  }
  message(i: string, d: string) {
    if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ ch: "a.up", d, i }) });
  }
  close() {
    this.readyState = 2;
  }
}

describe("RelayStream", () => {
  const open = () => FakeEventSource.all.filter((s) => s.readyState !== 2);

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("opens the new stream before closing the old one, without doubled messages", () => {
    const got: string[] = [];
    const stream = new RelayStream((_ch, d) => got.push(d));
    stream.setChannels(["a.up"]);
    const [first] = FakeEventSource.all;
    first.open();
    stream.setChannels(["a.up", "b.up"]);
    const second = FakeEventSource.all[1];
    first.message("1", "one"); // the new stream is not open yet
    second.open();
    first.message("2", "two");
    second.message("2", "two");
    vi.advanceTimersByTime(2_000);
    expect(open()).toEqual([second]);
    second.message("3", "three");
    expect(got).toEqual(["one", "two", "three"]);
    stream.close();
    expect(open()).toEqual([]);
  });

  it("replaces a stream before the platform's 5-minute limit", () => {
    const stream = new RelayStream(() => {});
    stream.setChannels(["a.up"]);
    FakeEventSource.all[0].open();
    vi.advanceTimersByTime(299_000);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(FakeEventSource.all[0].readyState).toBe(1); // still listening until the new one is open
    stream.close();
  });

  it("starts again after the server refused the stream", () => {
    const stream = new RelayStream(() => {});
    stream.setChannels(["a.up"]);
    FakeEventSource.all[0].refuse();
    vi.advanceTimersByTime(1_100);
    expect(FakeEventSource.all).toHaveLength(2);
    stream.close();
    vi.advanceTimersByTime(600_000);
    expect(FakeEventSource.all).toHaveLength(2);
  });
});
