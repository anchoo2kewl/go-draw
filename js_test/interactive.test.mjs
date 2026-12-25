// Run: node --test js_test/interactive.test.mjs
// Needs Playwright with Chromium. A host page shows canvas.js in a frame, sends a scene and gets the clicks and moves.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const canvas = readFileSync(new URL("../static/canvas.js", import.meta.url), "utf8");
const frame = `<!doctype html><style>html,body,#app{margin:0;width:100%;height:100%}</style><div id="app"></div>
<script>window.GODRAW_CONFIG={mode:"view",id:"",basePath:"/draw",interactive:true}</script><script src="/canvas.js"></script>`;
const host = `<!doctype html><style>body{margin:0}iframe{width:800px;height:400px;border:0}</style><script>
window.got=[];addEventListener("message",e=>{if(e.data.source==="go-draw")got.push(e.data)})</script><iframe src="/frame"></iframe>`;
const scene = { version: 1, elements: [
  { id: "l", type: "arrow", x: 100, y: 50, x2: 300, y2: 50, from: "a", to: "b" },
  { id: "a", type: "rect", x: 0, y: 0, w: 100, h: 100, groupId: "a" },
  { id: "c", type: "rect", x: 20, y: 60, w: 60, h: 30, groupId: "c", parentId: "a" },
  { id: "b", type: "rect", x: 300, y: 0, w: 100, h: 100, groupId: "b" },
  { id: "p", type: "line", pts: [{ x: 100, y: 90 }, { x: 200, y: 90 }, { x: 300, y: 90 }], groupId: "p", from: "a", to: "b" },
  { id: "x", type: "rect", x: 150, y: 0, w: 20, h: 20 },
] };

test("a host page can send a scene, and gets clicks and moves of groups", async () => {
  const server = createServer((q, s) => {
    s.setHeader("Content-Type", q.url === "/canvas.js" ? "text/javascript" : "text/html");
    s.end({ "/canvas.js": canvas, "/frame": frame, "/": host }[q.url] ?? "");
  }).listen(0).unref();
  const browser = await chromium.launch({ channel: process.env.CHANNEL });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => got.some((m) => m.type === "ready"));
    const send = (scene, fit) => page.evaluate(([scene, fit]) => frames[0].postMessage({ source: "go-draw-host", type: "set-scene", scene, fit }, "*"), [scene, fit]);
    const last = async () => { await page.waitForTimeout(50); return page.evaluate(() => got.at(-1)); };
    await send(scene, true);
    await page.waitForTimeout(100);
    // Fit: 400 x 100 in 800 x 400 with a border of 20 gives the scale 1.9 and the origin 20, 105.
    const at = (x, y) => [20 + x * 1.9, 105 + y * 1.9];
    await page.mouse.click(...at(350, 50));
    assert.deepEqual(await last(), { source: "go-draw", type: "click", group: "b" });
    await page.mouse.click(...at(50, 75));
    assert.equal((await last()).group, "c", "the element on top gets the click");
    await page.mouse.move(...at(50, 20));
    await page.mouse.down();
    await page.mouse.move(...at(50, 60), { steps: 4 });
    await page.mouse.up();
    const moved = await last();
    assert.equal(moved.type, "moved");
    assert.equal(moved.group, "a");
    assert.ok(Math.abs(moved.dy - 40) < 1 && Math.abs(moved.dx) < 1, JSON.stringify(moved));
    await page.mouse.click(...at(50, 115));
    assert.equal((await last()).group, "c", "a child moves with its parent");
    // The first end of the line went from (100, 90) to (100, 130), and its middle point stayed.
    await page.mouse.click(...at(150, 110));
    assert.equal((await last()).group, "p", "a click near a line selects it");
    await page.mouse.click(...at(50, 115));
    const cancel = (type) => page.frames()[1].evaluate(([type, x, y]) => document.getElementById("canvas").dispatchEvent(
      new PointerEvent(type, { pointerId: 9, pointerType: "touch", clientX: x, clientY: y, cancelable: true })), [type, ...at(350, type === "pointerdown" ? 50 : 90)]);
    for (const type of ["pointerdown", "pointermove", "pointercancel"]) await cancel(type);
    assert.equal((await last()).group, "c", "a cancelled drag tells nothing");
    await page.mouse.click(...at(350, 5));
    assert.equal((await last()).group, "b", "a cancelled drag puts the group back");
    await page.mouse.click(...at(50, 115));
    for (const bad of [null, undefined, {}]) await send({ version: 1, elements: [bad] });
    await page.mouse.click(...at(350, 5));
    assert.equal((await last()).group, "b", "a wrong scene changes nothing");
    await page.mouse.click(...at(50, 115));
    await page.mouse.click(...at(200, 20));
    assert.equal((await last()).group, "c", "a click on the background tells nothing");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
