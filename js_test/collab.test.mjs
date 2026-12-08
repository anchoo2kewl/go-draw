// Run: node --test js_test/collab.test.mjs
// Two copies of collab.js talk through a fake relay. Each has a small stand-in
// for canvas.js's receive hook (merge updates, remove deleted IDs, apply a
// scene sync only to an empty scene), so the tests check the deletion IDs that
// collab.js sends.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../static/collab.js", import.meta.url), "utf8");
const tick = () => new Promise((r) => setTimeout(r, 20));
const KEY = "#key=" + Buffer.alloc(32, 7).toString("base64url");

function room() {
  const peers = [];
  let next = 0;
  function deliver(from, raw) {
    const msg = JSON.parse(raw);
    if (msg.type === "ping") return;
    msg.from = from.id;
    for (const p of peers) if (p !== from && p.open) p.ws.onmessage({ data: JSON.stringify(msg) });
  }
  function peer(elements, encryptDelays = [], decryptDelays = []) {
    const self = { id: "p" + next++, open: false, sent: [] };
    let scene = { version: 1, elements: elements.map((e) => ({ ...e })) };
    class FakeSocket {
      constructor() { self.ws = this; this.readyState = 0; setTimeout(() => this.start(), 0); }
      start() {
        this.readyState = 1; self.open = true;
        this.onopen && this.onopen();
        const others = peers.filter((p) => p !== self && p.open).map((p) => ({ id: p.id, name: p.id }));
        this.onmessage({ data: JSON.stringify({ type: "welcome", peerId: self.id, peers: others }) });
        for (const p of peers) if (p !== self && p.open) p.ws.onmessage({ data: JSON.stringify({ type: "peer_joined", peerId: self.id, name: self.id }) });
      }
      send(raw) { self.sent.push(JSON.parse(raw)); deliver(self, raw); }
      close() {}
    }
    const el = () => ({ style: {}, appendChild() {}, removeChild() {}, addEventListener() {}, querySelector: () => el(), classList: { contains: () => false }, set innerHTML(_) {} });
    const window = {
      GODRAW_CONFIG: { collabEnabled: true, id: "board" },
      location: { hash: KEY, protocol: "http:", host: "test", pathname: "/draw/board/edit", search: "" },
      _godrawGetScene: () => JSON.parse(JSON.stringify(scene)),
      _godrawCollabReceive(type, payload) {
        if (type === "element_update") {
          const gone = new Set(payload.deleted || []);
          scene.elements = scene.elements.filter((e) => !gone.has(e.id));
          for (const e of payload.elements || []) {
            const i = scene.elements.findIndex((x) => x.id === e.id);
            if (i >= 0) scene.elements[i] = e; else scene.elements.push(e);
          }
          return true;
        }
        if (type === "scene_sync" && payload.elements && scene.elements.length === 0) { scene = payload; return true; }
        return false;
      },
    };
    runInNewContext(source, {
      window, WebSocket: FakeSocket, crypto: slowCrypto(encryptDelays, decryptDelays), TextEncoder, TextDecoder, atob, btoa, Math, JSON, Date, Map, Set, Array, Uint8Array, Promise,
      setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
      localStorage: { getItem: () => "tester", setItem() {} },
      history: { replaceState() {} },
      document: { getElementById: () => null, createElement: el, body: el(), documentElement: { classList: { contains: () => false } } },
      encodeURIComponent, console,
    });
    self.collab = window.GodrawCollab;
    self.ids = () => scene.elements.map((e) => e.id).sort();
    // A local edit: change the scene, then send it the way canvas.js does.
    self.edit = async (fn) => { scene.elements = fn(scene.elements); await self.collab.sendElementUpdate(scene.elements); await tick(); };
    // The drawing loads from the server after the socket opened, as canvas.js does.
    self.load = (els) => { scene = { version: 1, elements: els.map((e) => ({ ...e })) }; self.collab.noteScene(); };
    self.setScene = (fn) => { scene.elements = fn(scene.elements); };
    self.drop = () => { self.ws.readyState = 3; self.open = false; };
    self.reconnect = () => { self.ws.readyState = 1; self.open = true; };
    // The relay's welcome after a reconnect.
    self.rejoin = () => { self.reconnect(); self.ws.onmessage({ data: JSON.stringify({ type: "welcome", peerId: self.id, peers: [] }) }); };
    peers.push(self);
    return self;
  }
  return { peer };
}

// Web Crypto whose encrypt calls wait the given milliseconds, in order.
function slowCrypto(delays, decryptDelays = []) {
  const subtle = globalThis.crypto.subtle;
  return {
    getRandomValues: (a) => globalThis.crypto.getRandomValues(a),
    subtle: {
      importKey: (...a) => subtle.importKey(...a),
      generateKey: (...a) => subtle.generateKey(...a),
      exportKey: (...a) => subtle.exportKey(...a),
      decrypt: async (...a) => { await new Promise((r) => setTimeout(r, decryptDelays.shift() || 0)); return subtle.decrypt(...a); },
      encrypt: async (...a) => { await new Promise((r) => setTimeout(r, delays.shift() || 0)); return subtle.encrypt(...a); },
    },
  };
}

const rect = (id) => ({ id, type: "rect", x: 0, y: 0, w: 1, h: 1 });

test("a deletion as the first edit of a loaded element reaches the other peer", async () => {
  const r = room();
  const a = r.peer([rect("x")]);
  await tick();
  const b = r.peer([]); // b opens later with an empty scene and gets x from a's scene sync
  await tick();
  assert.deepEqual(b.ids(), ["x"]);
  await a.edit((els) => els.filter((e) => e.id !== "x"));
  assert.deepEqual(b.ids(), [], "b still shows the element that a deleted");
});

test("a peer deletes an element that it only received, and the sender removes it", async () => {
  const r = room();
  const a = r.peer([]);
  const b = r.peer([]);
  await tick();
  await a.edit((els) => [...els, rect("y")]);
  assert.deepEqual(b.ids(), ["y"]);
  await b.edit((els) => els.filter((e) => e.id !== "y"));
  assert.deepEqual(a.ids(), []);
});

test("a scene sync that the canvas ignores never makes its elements deleted", async () => {
  const r = room();
  const a = r.peer([rect("mine")]);
  const b = r.peer([rect("theirs")]); // both scenes are not empty, so neither applies the other
  await tick();
  assert.deepEqual(a.ids(), ["mine"]);
  await a.edit((els) => [...els, rect("new")]);
  const update = a.sent.filter((m) => m.type === "element_update").at(-1);
  assert.ok(update, "a sent no update");
  assert.deepEqual(b.ids(), ["mine", "new", "theirs"], "a's edit removed b's own element");
});

test("adding and changing elements still merges on the other peer", async () => {
  const r = room();
  const a = r.peer([]);
  const b = r.peer([]);
  await tick();
  await a.edit((els) => [...els, rect("one")]);
  await b.edit((els) => [...els, rect("two")]);
  assert.deepEqual(a.ids(), ["one", "two"]);
  assert.deepEqual(b.ids(), ["one", "two"]);
});

test("both peers load the same drawing; the second deletes first and the first peer removes it", async () => {
  const r = room();
  const a = r.peer([rect("x")]);
  const b = r.peer([rect("x")]);
  await tick();
  await b.edit((els) => els.filter((e) => e.id !== "x"));
  assert.deepEqual(a.ids(), []);
});

test("a drawing that loads after the socket opened is the deletion baseline", async () => {
  const r = room();
  const a = r.peer([]);
  const b = r.peer([]);
  await tick(); // both are connected with empty scenes
  a.load([rect("x")]);
  b.load([rect("x")]);
  await a.edit((els) => els.filter((e) => e.id !== "x"));
  assert.deepEqual(b.ids(), []);
});

test("a deletion made while the socket is closed is sent after the reconnect", async () => {
  const r = room();
  const a = r.peer([rect("x"), rect("y")]);
  const b = r.peer([rect("x"), rect("y")]);
  await tick();
  a.drop();
  await a.edit((els) => els.filter((e) => e.id !== "x")); // dropped: the relay never gets it
  assert.deepEqual(b.ids(), ["x", "y"]);
  a.reconnect();
  await a.edit((els) => [...els, rect("z")]);
  assert.deepEqual(b.ids(), ["y", "z"]);
});

test("an add and a delete sent close together arrive in order, even when the first encrypts slowly", async () => {
  const r = room();
  const a = r.peer([], [0, 0, 120, 0]); // welcome scene sync, peer_joined scene sync, the add, the delete
  const b = r.peer([]);
  await tick();
  a.collab.sendElementUpdate([rect("x")]);
  await a.collab.sendElementUpdate([]); // the delete, while the add still encrypts
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(b.ids(), []);
});

test("a live element that the late load replaced is not sent as deleted", async () => {
  const r = room();
  const a = r.peer([]);
  const b = r.peer([]);
  await tick();
  await a.edit((els) => [...els, rect("live")]); // b gets it before its own load finishes
  assert.deepEqual(b.ids(), ["live"]);
  b.load([rect("saved")]); // an older saved scene replaces b's scene
  await b.edit((els) => [...els, rect("new")]);
  assert.ok(a.ids().includes("live"), "b's next edit deleted a's live element");
});


test("a scene sync still encrypting cannot arrive after a later deletion", async () => {
  const r = room();
  const a = r.peer([rect("x")], [0, 150]); // the scene sync for b encrypts slowly
  const b = r.peer([]);
  await tick();
  await a.edit((els) => els.filter((e) => e.id !== "x"));
  await new Promise((res) => setTimeout(res, 250));
  assert.deepEqual(b.ids(), []);
});

test("an update sends the elements it was given, not later changes to the same array", async () => {
  const r = room();
  const a = r.peer([], [0, 0, 120]); // the first update encrypts slowly
  const b = r.peer([]);
  await tick();
  const live = [];
  a.collab.sendElementUpdate(live);
  live.push(rect("y")); // the canvas adds y while the update waits
  await a.collab.sendElementUpdate(live.filter((e) => e.id !== "y"));
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(b.ids(), []);
});

test("deletions of a dropped update go with an update that was already queued", async () => {
  const r = room();
  const a = r.peer([rect("x")], [0, 0, 50, 50]);
  const b = r.peer([rect("x")]);
  await tick();
  a.drop();
  a.collab.sendElementUpdate([]); // deletes x; dropped after 50 ms
  const second = a.collab.sendElementUpdate([rect("z")]); // queued before the drop is known
  setTimeout(() => a.reconnect(), 70);
  await second;
  await tick();
  assert.deepEqual(b.ids(), ["z"]);
});

test("deletions dropped while offline go out on reconnect without another edit", async () => {
  const r = room();
  const a = r.peer([rect("x"), rect("y")]);
  const b = r.peer([rect("x"), rect("y")]);
  await tick();
  a.drop();
  await a.edit((els) => els.filter((e) => e.id !== "x"));
  a.rejoin();
  await tick(); await tick();
  assert.deepEqual(b.ids(), ["y"]);
});

test("a full scene from a peer that missed a deletion does not bring the element back", async () => {
  const r = room();
  const a = r.peer([rect("x")]);
  const b = r.peer([rect("x")]);
  await tick();
  a.drop();
  await a.edit(() => []); // a deleted its last element while offline
  a.reconnect();
  await b.collab.sendSceneSync(); // b still has x and sends it to the now empty a
  await tick();
  assert.deepEqual(a.ids(), []);
});

test("messages apply in arrival order even when an earlier one decrypts slowly", async () => {
  const r = room();
  const a = r.peer([]);
  const b = r.peer([], [], [0, 0, 120]); // b decrypts a's add slowly
  await tick();
  await a.edit((els) => [...els, rect("x")]);
  await a.edit((els) => els.filter((e) => e.id !== "x"));
  await new Promise((res) => setTimeout(res, 250));
  assert.deepEqual(b.ids(), []);
});

test("a deletion the canvas never sent while offline goes out on reconnect", async () => {
  const r = room();
  const a = r.peer([rect("x"), rect("y")]);
  const b = r.peer([rect("x"), rect("y")]);
  await tick();
  a.drop();
  a.setScene((els) => els.filter((e) => e.id !== "x")); // canvas.js skips the update while disconnected
  a.rejoin();
  await tick(); await tick();
  assert.deepEqual(b.ids(), ["y"]);
});

test("a third peer that missed a deletion cannot restore it on the others", async () => {
  const r = room();
  const a = r.peer([rect("x"), rect("y")]);
  const b = r.peer([rect("x"), rect("y")]);
  const c = r.peer([rect("x"), rect("y")]);
  await tick();
  c.drop();
  await a.edit((els) => els.filter((e) => e.id !== "x"));
  assert.deepEqual(b.ids(), ["y"]);
  b.setScene(() => []); // b's scene is empty, so it applies the next full scene
  c.reconnect();
  await c.collab.sendSceneSync(); // c still has x
  await tick();
  assert.ok(!b.ids().includes("x"), "c restored x on b");
});


test("a full scene arriving while a deletion still encrypts does not restore it", async () => {
  const r = room();
  const a = r.peer([rect("x")], [0, 0, 150]); // a's deletion encrypts slowly
  const b = r.peer([rect("x")]);
  await tick();
  const pending = a.edit(() => []); // a deletes its last element
  await b.collab.sendSceneSync(); // b's full scene with x reaches the now empty a meanwhile
  await pending;
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(a.ids(), []);
});
