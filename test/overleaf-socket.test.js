import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";

import { OverleafBackend } from "../dist/backend.js";
import { defaultConfig } from "../dist/config.js";
import { BackendError } from "../dist/errors.js";
import { bufferSocketMessages, nextSocketMessage, OverleafSocketError } from "../dist/overleaf-socket.js";

class FakeSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  sent = [];
  terminated = false;
  send(line, callback) {
    this.sent.push(line);
    callback?.();
  }
  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
  terminate() {
    this.terminated = true;
    this.close();
  }
  message(line) {
    this.emit("message", Buffer.from(line));
  }
}

test("buffers burst frames even before a caller begins reading", async () => {
  const socket = new FakeSocket();
  bufferSocketMessages(socket);
  socket.message('5:::{"name":"joinProjectResponse"}');
  socket.message('6:::1+[null,["text"],7]');
  socket.message("6:::2+[null]");
  assert.match(await nextSocketMessage(socket, 100), /joinProjectResponse/);
  assert.match(await nextSocketMessage(socket, 100), /text/);
  assert.equal(await nextSocketMessage(socket, 100), "6:::2+[null]");
  socket.close();
});

test("answers heartbeats during HTTP work without a pending socket read", async () => {
  const socket = new FakeSocket();
  bufferSocketMessages(socket);
  socket.message("2::");
  assert.deepEqual(socket.sent, ["2::"]);
  socket.message("response");
  assert.equal(await nextSocketMessage(socket, 100), "response");
  socket.close();
});

test("retains an acknowledgement immediately followed by a disconnect", async () => {
  const socket = new FakeSocket();
  bufferSocketMessages(socket);
  socket.message("ack");
  socket.close();
  assert.equal(await nextSocketMessage(socket, 100), "ack");
  await assert.rejects(nextSocketMessage(socket, 100), OverleafSocketError);
});

test("rejects a waiting read on close and handles late error events", async () => {
  const socket = new FakeSocket();
  bufferSocketMessages(socket);
  const pending = assert.rejects(nextSocketMessage(socket, 100), OverleafSocketError);
  socket.close();
  socket.emit("error", new Error("late network error"));
  await pending;
});

test("bounds a stalled read and terminates the unusable socket", async () => {
  const socket = new FakeSocket();
  bufferSocketMessages(socket);
  await assert.rejects(nextSocketMessage(socket, 10), /Timed out/);
  assert.equal(socket.terminated, true);
});

function makeBackend() {
  const config = defaultConfig({
    repoRoot: "/tmp",
    host: "https://www.overleaf.com",
    projectId: "test",
    projectName: "test"
  });
  return new OverleafBackend("/tmp", config);
}
const entity = { id: "doc-id", name: "main.tex", type: "doc", path: "main.tex", children: [] };

test("rejoins after a lost acknowledgement and does not apply the update twice", async () => {
  const backend = makeBackend();
  let current = "before";
  let joins = 0;
  let writes = 0;
  backend.openJoinedSocketOnce = async () => {
    joins++;
    return { socket: new FakeSocket() };
  };
  backend.socketRpc = async (_socket, _ack, event, args) => {
    if (event === "leaveDoc") return [];
    if (event === "joinDoc") return [null, [current], 1];
    writes++;
    assert.equal(args[1].doc, entity.id);
    current = "after"; // Server applied the operation, but the ack was lost.
    throw new OverleafSocketError("Overleaf socket closed unexpectedly.");
  };
  await backend.writeTextDocViaOt("test", entity, "after");
  assert.equal(joins, 2);
  assert.equal(writes, 1);
  assert.equal(current, "after");
});

test("reconnects before an update and computes a new operation", async () => {
  const backend = makeBackend();
  let joins = 0;
  let writes = 0;
  backend.openJoinedSocketOnce = async () => {
    if (++joins === 1) throw new OverleafSocketError("Overleaf socket closed unexpectedly.");
    return { socket: new FakeSocket() };
  };
  backend.socketRpc = async (_socket, _ack, event, args) => {
    if (event === "leaveDoc") return [];
    if (event === "joinDoc") return [null, ["before"], 9];
    writes++;
    assert.deepEqual(args[1], {
      doc: entity.id,
      v: 9,
      op: [
        { d: "before", p: 0 },
        { i: "after", p: 0 }
      ]
    });
    return [null];
  };
  backend.waitForTextContent = async () => {};
  await backend.writeTextDocViaOt("test", entity, "after");
  assert.equal(joins, 2);
  assert.equal(writes, 1);
});

test("does not retry protocol rejections", async () => {
  const backend = makeBackend();
  let joins = 0;
  backend.openJoinedSocketOnce = async () => {
    joins++;
    return { socket: new FakeSocket() };
  };
  backend.socketRpc = async () => ["not authorized"];
  await assert.rejects(backend.writeTextDocViaOt("test", entity, "after"), BackendError);
  assert.equal(joins, 1);
});

test("stops if another edit appeared while recovering a lost acknowledgement", async () => {
  const backend = makeBackend();
  let current = "before";
  let writes = 0;
  backend.openJoinedSocketOnce = async () => ({ socket: new FakeSocket() });
  backend.socketRpc = async (_socket, _ack, event) => {
    if (event === "leaveDoc") return [];
    if (event === "joinDoc") return [null, [current], 1];
    writes++;
    current = "another collaborator's edit";
    throw new OverleafSocketError("closed after update");
  };
  await assert.rejects(backend.writeTextDocViaOt("test", entity, "after"), /Remote text changed/);
  assert.equal(writes, 1);
  assert.equal(current, "another collaborator's edit");
});

test("stops retrying after three failed connections", async () => {
  const backend = makeBackend();
  let joins = 0;
  backend.openJoinedSocketOnce = async () => {
    joins++;
    throw new OverleafSocketError("closed");
  };
  await assert.rejects(backend.openJoinedSocket("test"), OverleafSocketError);
  assert.equal(joins, 3);
});

test("reuses one project connection and releases it explicitly", async () => {
  const backend = makeBackend();
  const socket = new FakeSocket();
  let connections = 0;
  backend.openSocket = async () => {
    connections++;
    return socket;
  };
  backend.receiveSocketEvent = async () => ({ args: [] });
  for (let i = 0; i < 100; i++) assert.equal((await backend.openJoinedSocketOnce("test")).socket, socket);
  assert.equal(connections, 1);
  backend.close();
  assert.equal(socket.terminated, true);
});

test("assigns distinct acknowledgement IDs on a reused socket", async () => {
  const backend = makeBackend();
  const socket = new FakeSocket();
  bufferSocketMessages(socket);
  socket.send = (line) => {
    socket.sent.push(line);
    const ack = line.match(/^5:(\d+)\+/)[1];
    socket.message(`6:::${ack}+[null]`);
  };
  await backend.socketRpc(socket, 1, "joinDoc", ["first"]);
  await backend.socketRpc(socket, 1, "joinDoc", ["second"]);
  assert.match(socket.sent[0], /^5:1\+/);
  assert.match(socket.sent[1], /^5:2\+/);
  socket.close();
});

test("maintains the file tree across folder creation, renaming, editing and deletion", async () => {
  const backend = makeBackend();
  backend.tree = { id: "root", name: "", path: "", type: "folder", children: [{ ...entity }] };
  backend.request = async (_method, route, options) =>
    new Response(JSON.stringify(route.endsWith("/folder") ? { _id: "folder-id", name: options.json.name } : {}));
  let edited;
  backend.writeTextDocViaOt = async (_project, file) => {
    edited = file;
  };
  await backend.movePath("test", "main.tex", "nested/renamed.tex");
  await backend.writeTextFile("test", "nested/renamed.tex", "new text");
  assert.equal(edited.id, entity.id);
  assert.equal(edited.path, "nested/renamed.tex");
  assert.equal(await backend.findEntity("test", "main.tex"), undefined);
  await backend.deletePath("test", "nested/renamed.tex");
  assert.equal(await backend.findEntity("test", "nested/renamed.tex"), undefined);
  assert.equal((await backend.findEntity("test", "nested")).children.length, 0);
});
