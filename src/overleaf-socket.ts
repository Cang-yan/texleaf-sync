import WebSocket from "ws";

import { BackendError } from "./errors.js";

export class OverleafSocketError extends BackendError {}

interface SocketInbox {
  messages: string[];
  failure?: Error;
  pending?: { resolve: (line: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
}

const inboxes = new WeakMap<WebSocket, SocketInbox>();

export function socketIsUsable(socket: WebSocket): boolean {
  return socket.readyState === WebSocket.OPEN && !inboxes.get(socket)?.failure;
}

// Install before the socket opens: several frames can arrive in one event-loop
// turn, including when no caller is currently awaiting a response.
export function bufferSocketMessages(socket: WebSocket): void {
  if (inboxes.has(socket)) return;
  const inbox: SocketInbox = { messages: [] };
  inboxes.set(socket, inbox);
  const fail = (error: Error): void => {
    inbox.failure ??= error;
    if (inbox.pending) {
      const pending = inbox.pending;
      inbox.pending = undefined;
      clearTimeout(pending.timer);
      pending.reject(inbox.failure);
    }
  };
  socket.on("error", fail);
  socket.on("close", () => fail(new OverleafSocketError("Overleaf socket closed unexpectedly.")));
  socket.on("message", (data: WebSocket.RawData) => {
    const line = data.toString("utf8");
    if (line.startsWith("2::")) {
      if (socket.readyState === WebSocket.OPEN)
        socket.send("2::", (error) => {
          if (error) fail(error);
        });
      return;
    }
    if (line === "0::") {
      fail(new OverleafSocketError("Overleaf socket disconnected."));
      socket.close();
      return;
    }
    if (inbox.failure) return;
    if (inbox.pending) {
      const pending = inbox.pending;
      inbox.pending = undefined;
      clearTimeout(pending.timer);
      pending.resolve(line);
    } else {
      inbox.messages.push(line);
    }
  });
}

export async function nextSocketMessage(socket: WebSocket, timeoutMs: number): Promise<string> {
  const inbox = inboxes.get(socket);
  if (!inbox) throw new BackendError("Overleaf socket reader was not initialized.");
  const queued = inbox.messages.shift();
  if (queued !== undefined) return queued;
  if (inbox.failure) throw inbox.failure;
  if (inbox.pending) throw new BackendError("Concurrent Overleaf socket reads are unsupported.");
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      inbox.pending = undefined;
      inbox.failure = new OverleafSocketError("Timed out waiting for Overleaf socket response.");
      reject(inbox.failure);
      socket.terminate();
    }, timeoutMs);
    inbox.pending = { resolve, reject, timer };
  });
}

export function isTransientSocketError(error: unknown): boolean {
  const codes = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "EPIPE",
    "ETIMEDOUT",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT"
  ]);
  let current = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current instanceof OverleafSocketError) return true;
    if ("code" in current && typeof current.code === "string" && codes.has(current.code)) return true;
    current = current.cause;
  }
  return false;
}
