import type { ServerWebSocket } from "bun";
import { ATTEMPT_HEADER, DEVICE_PLAN_HEADER, issueAttempt } from "../link/device_attempt.js";

export type RelayFrame = { type: string; id?: string; [key: string]: unknown };

/**
 * A stand-in for the Dari Link relay: it accepts a computer's WebSocket,
 * records its handshake headers and every frame it sends, and sends frames
 * back as the real relay forwards a Link request.
 */
export function fakeRelay() {
  const frames: RelayFrame[] = [];
  const handshakes: Headers[] = [];
  let socket: ServerWebSocket<unknown> | null = null;
  let refuse: number | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, bun) {
      handshakes.push(request.headers);
      if (refuse !== null) return new Response("no", { status: refuse });
      return bun.upgrade(request) ? undefined : new Response("expected a WebSocket", { status: 400 });
    },
    websocket: {
      open(ws) {
        socket = ws;
      },
      message(_ws, message) {
        frames.push(JSON.parse(String(message)) as RelayFrame);
      },
      close(ws) {
        if (socket === ws) socket = null;
      },
    },
  });
  const until = async <T>(read: () => T | undefined | false): Promise<T> => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const found = read();
      if (found !== undefined && found !== false) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`The relay never saw what the test waited for; frames: ${JSON.stringify(frames)}`);
  };
  return {
    url: `ws://127.0.0.1:${server.port}`,
    frames,
    handshakes,
    connected: () => socket !== null,
    send: (frame: RelayFrame) => {
      if (socket === null) throw new Error("No computer is connected.");
      socket.send(JSON.stringify(frame));
    },
    /** Close the computer's connection, as the relay does when it restarts or revokes it. */
    close: (code: number) => socket?.close(code),
    /** Answer the next handshakes with this status, until `null`. */
    refuse: (status: number | null) => {
      refuse = status;
    },
    until,
    /** The latest `plans` frame. */
    plans: () => [...frames].reverse().find((frame) => frame.type === "plans")?.plans as Array<Record<string, unknown>> | undefined,
    /** A request's whole answer once it has ended: status, headers, and body text. */
    answer: async (id: string) => {
      const end = await until(() => frames.find((frame) => frame.type === "end" && frame.id === id));
      const response = frames.find((frame) => frame.type === "response" && frame.id === id);
      const body = frames
        .filter((frame) => frame.type === "data" && frame.id === id)
        .map((frame) => Buffer.from(String(frame.data), "base64").toString())
        .join("");
      return { status: response?.status as number | undefined, headers: response?.headers as Record<string, string> | undefined, body, error: end.error as string | undefined };
    },
    inference(id: string, path: string, headers: Record<string, string>, body = { model: "dari/model/anthropic/claude-sonnet-5-5" }) {
      const plan = new Headers(headers).get(DEVICE_PLAN_HEADER)!;
      const bytes = Buffer.from(JSON.stringify(body));
      const attempt = issueAttempt("gw_ada", plan, body.model.slice("dari/model/".length), path, bytes);
      return this.request(id, "POST", path, { ...headers, [ATTEMPT_HEADER]: attempt }, body);
    },
    request: (id: string, method: string, path: string, headers: Record<string, string>, body: unknown = null) =>
      ({ type: "request", id, method, path, headers, body: body === null ? null : Buffer.from(JSON.stringify(body)).toString("base64") }) satisfies RelayFrame,
    stop: () => server.stop(true),
  };
}
