import {
  MAX_CHANNELS_PER_STREAM,
  MAX_MESSAGE_LENGTH,
  isChannel,
  publish,
  subscribe,
} from "@/lib/relay/hub";

// The Wi-Fi relay. Sending and listening share one route file on purpose: the hub lives in
// this process's memory, and hosts may run separate routes as separate functions.

/** Keep-alive comment so proxies and phones do not drop an idle stream. */
const KEEPALIVE_MS = 15_000;
/** End streams ourselves before the platform's 5-minute limit cuts them (clients renew at 4). */
const MAX_STREAM_MS = 285_000;

/** Send: `POST /api/relay` with `{"ch": channel, "d": message}`. */
export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const { ch, d } = (body ?? {}) as { ch?: unknown; d?: unknown };
  if (typeof ch !== "string" || !isChannel(ch)) return new Response("Bad channel", { status: 400 });
  if (typeof d !== "string" || d.length > MAX_MESSAGE_LENGTH) {
    return new Response("Bad message", { status: 400 });
  }
  const delivered = publish(ch, d);
  return Response.json({ delivered }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Listen: server-sent events from `GET /api/relay?ch=<key>.down,...`.
 * Each event's data is `{"ch": channel, "d": message, "i": message id}`.
 */
export function GET(request: Request): Response {
  const url = new URL(request.url);
  const channels = (url.searchParams.get("ch") ?? "")
    .split(",")
    .filter(isChannel)
    .slice(0, MAX_CHANNELS_PER_STREAM);
  if (channels.length === 0) return new Response("No valid channels", { status: 400 });

  const encoder = new TextEncoder();
  let stop = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const unsubscribe = subscribe(channels, (ch, d, i) => {
        send(`data: ${JSON.stringify({ ch, d, i })}\n\n`);
      });
      const keepalive = setInterval(() => send(": keepalive\n\n"), KEEPALIVE_MS);
      const expiry = setTimeout(() => stop(), MAX_STREAM_MS);
      stop = () => {
        clearInterval(keepalive);
        clearTimeout(expiry);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };
      request.signal.addEventListener("abort", () => stop());
      // Tell the browser how soon to reconnect, and flush headers right away.
      send("retry: 250\n\n");
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform stops the server's gzip from buffering the stream.
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
