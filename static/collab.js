/*!
 * go-draw collab.js
 * E2E encrypted real-time collaboration via WebSocket.
 * Loaded only when GODRAW_CONFIG.collabEnabled = true (standalone app).
 *
 * Encryption: AES-256-GCM via Web Crypto API.
 * Key is shared via URL fragment (#key=base64url) — never sent to server.
 * Server only relays opaque encrypted blobs.
 */
(function () {
  "use strict";

  const CFG = window.GODRAW_CONFIG || {};
  if (!CFG.collabEnabled) return;

  const CURSOR_THROTTLE_MS = 50;
  const COLORS = [
    "#6366f1", "#ec4899", "#f59e0b", "#10b981", "#3b82f6",
    "#8b5cf6", "#ef4444", "#14b8a6", "#f97316", "#06b6d4",
  ];

  // ── State ───────────────────────────────────────────────────────────────
  // LOTR-inspired display names. We pick one at random for users who don't
  // set their own, so peers always see something memorable instead of
  // "Anonymous".
  const LOTR_NAMES = [
    "Aragorn", "Gandalf", "Frodo", "Samwise", "Legolas", "Gimli",
    "Boromir", "Faramir", "Eowyn", "Arwen", "Galadriel", "Elrond",
    "Bilbo", "Pippin", "Merry", "Theoden", "Eomer", "Treebeard",
    "Thranduil", "Tauriel", "Celeborn", "Glorfindel", "Radagast",
    "Beorn", "Bard", "Thorin", "Balin", "Dwalin", "Kili", "Fili",
    "Bombur", "Bifur", "Bofur", "Oin", "Gloin", "Ori", "Nori", "Dori",
    "Shadowfax", "Goldberry", "Tom Bombadil", "Halbarad", "Imrahil",
    "Beregond", "Erestor", "Cirdan", "Earendil", "Elendil", "Isildur",
  ];
  function randomLotrName() {
    return LOTR_NAMES[Math.floor(Math.random() * LOTR_NAMES.length)];
  }

  let ws = null;
  let myPeerId = "";
  let myName = localStorage.getItem("godraw-collab-name") || "";
  if (!myName) {
    myName = randomLotrName();
    localStorage.setItem("godraw-collab-name", myName);
  }
  let cryptoKey = null;
  let peers = new Map(); // id -> { name, color, cursor: {x, y} }
  let lastCursorSend = 0;
  let reconnectTimer = null;
  let reconnectDelay = 1000;

  // ── Encryption ─────────────────────────────────────────────────────────
  async function getOrCreateKey() {
    // Key from URL fragment: #key=base64url
    const hash = window.location.hash;
    const match = hash.match(/key=([A-Za-z0-9_-]+)/);
    if (match) {
      const rawKey = base64urlDecode(match[1]);
      return await crypto.subtle.importKey("raw", rawKey, "AES-GCM", true, ["encrypt", "decrypt"]);
    }
    // Generate new key and add to URL
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const exported = await crypto.subtle.exportKey("raw", key);
    const b64 = base64urlEncode(new Uint8Array(exported));
    const newHash = hash ? hash + "&key=" + b64 : "#key=" + b64;
    history.replaceState(null, "", window.location.pathname + window.location.search + newHash);
    return key;
  }

  async function encrypt(plaintext) {
    if (!cryptoKey) return plaintext;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(plaintext));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, encoded);
    // Prefix IV to ciphertext
    const combined = new Uint8Array(iv.length + cipher.byteLength);
    combined.set(iv);
    combined.set(new Uint8Array(cipher), iv.length);
    return base64urlEncode(combined);
  }

  async function decrypt(data) {
    if (!cryptoKey || typeof data !== "string") return data;
    try {
      const combined = base64urlDecode(data);
      const iv = combined.slice(0, 12);
      const cipher = combined.slice(12);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, cipher);
      return JSON.parse(new TextDecoder().decode(plain));
    } catch {
      return null;
    }
  }

  function base64urlEncode(bytes) {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64urlDecode(str) {
    str = str.replace(/-/g, "+").replace(/_/g, "/");
    while (str.length % 4) str += "=";
    const binary = atob(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // ── WebSocket ──────────────────────────────────────────────────────────
  async function connect() {
    if (ws && ws.readyState <= 1) return;

    cryptoKey = await getOrCreateKey();

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const roomId = CFG.id || "default";
    const url = `${proto}//${window.location.host}/ws/${roomId}?name=${encodeURIComponent(myName)}`;

    ws = new WebSocket(url);

    ws.onopen = () => {
      reconnectDelay = 1000;
      updatePresenceBar();
    };

    // Messages are decrypted and applied one at a time, in arrival order: a
    // slow decrypt of an add must not let a later delete apply first.
    ws.onmessage = (e) => { inbox = inbox.then(() => handleMessage(e)).catch(() => {}); };
    const handleMessage = async (e) => {
      const msg = JSON.parse(e.data);
      switch (msg.type) {
        case "welcome":
          myPeerId = msg.peerId;
          // Clear any stale peers from a previous connection so reconnects
          // don't accumulate duplicate pills.
          peers.clear();
          for (const p of msg.peers || []) {
            if (p.id !== myPeerId) {
              peers.set(p.id, { name: p.name, color: peerColor(p.id), cursor: null });
            }
          }
          updatePresenceBar();
          // Send full scene to sync new peers
          sendSceneSync();
          // Deletions made while offline go out now: ones a dropped update
          // could not send, and ones the canvas never sent (it skips updates
          // while disconnected), found by the baseline.
          {
            const local = window._godrawGetScene && window._godrawGetScene();
            const elements = (local && local.elements) || [];
            const now = new Set(elements.map((el) => el.id));
            if (unsent.size || [...baseline].some((id) => !now.has(id))) sendElementUpdate(elements);
          }
          break;

        case "peer_joined":
          if (msg.peerId !== myPeerId) {
            peers.set(msg.peerId, { name: msg.name, color: peerColor(msg.peerId), cursor: null });
            updatePresenceBar();
            // Send scene to the new peer
            sendSceneSync();
          }
          break;

        case "peer_left":
          peers.delete(msg.peerId);
          updatePresenceBar();
          renderCursors();
          break;

        case "cursor": {
          const payload = await decrypt(msg.payload);
          if (payload && peers.has(msg.from)) {
            peers.get(msg.from).cursor = { x: payload.x, y: payload.y };
            renderCursors();
          }
          break;
        }

        case "element_update": {
          const payload = await decrypt(msg.payload);
          if (payload && window._godrawCollabReceive) {
            noteRemote(payload);
            window._godrawCollabReceive("element_update", payload);
          }
          break;
        }

        case "scene_sync": {
          const payload = await decrypt(msg.payload);
          if (payload && window._godrawCollabReceive) {
            // A peer that missed our deletions may send those elements back.
            if (Array.isArray(payload.elements)) payload.elements = payload.elements.filter((el) => !deletedIds.has(el.id) && !unsent.has(el.id));
            if (window._godrawCollabReceive("scene_sync", payload)) noteRemote(payload);
          }
          break;
        }
      }
    };

    ws.onclose = () => {
      // Drop stale peers so the presence bar doesn't linger with ghosts
      // while we're disconnected.
      peers.clear();
      updatePresenceBar();
      scheduleReconnect();
    };

    ws.onerror = () => {
      ws.close();
    };

    // Heartbeat: the server closes idle sockets after a grace period, so we
    // send a ping every 25s to keep our own socket alive. This also lets
    // the server detect dead peers quickly and clean them up.
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: "ping" })); } catch (_) {}
      }
    }, 25000);
  }

  let heartbeatTimer = null;

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelay = Math.min(reconnectDelay * 1.5, 30000);
      connect();
    }, reconnectDelay);
  }

  // send returns false when the socket is not open and the message is dropped.
  function send(type, payload) {
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify({ type, payload }));
    return true;
  }

  async function sendEncrypted(type, data) {
    const encrypted = await encrypt(data);
    return send(type, encrypted);
  }

  // ── Public API (called from canvas.js via hooks) ──────────────────────
  async function sendCursorPosition(x, y) {
    const now = Date.now();
    if (now - lastCursorSend < CURSOR_THROTTLE_MS) return;
    lastCursorSend = now;
    await sendEncrypted("cursor", { x, y });
  }

  // Deletions in live collaboration. A receiver only merges elements, so a
  // peer must name the elements it deleted, or the others keep them and save
  // them back.
  //
  // baseline: the element IDs in the local scene at the last sync point (the
  // loaded drawing, the last update sent, each remote change this canvas
  // applied, each scene sent). An ID that leaves the local scene after that is
  // sent as deleted. The list is computed before any await, and updates leave
  // one at a time in order, so overlapping edits cannot reorder or lose it.
  // unsent: deletions of updates that a closed socket dropped; the next update
  // sends them. A remote scene that the canvas ignores adds nothing.
  // Known limit: elements carry no version, so a peer that was offline when
  // another peer deleted x, and then sends an update that still holds x,
  // restores x everywhere. Fixing that needs per-element versions.
  let baseline = new Set();
  let unsent = new Set();
  let outbox = Promise.resolve();
  let inbox = Promise.resolve();
  // IDs deleted by this peer or by others; a full scene from a peer that missed
  // the deletion cannot restore them.
  const deletedIds = new Set();
  // A loaded drawing starts a new generation; older dropped deletions are void.
  let generation = 0;
  function sceneIds() {
    const local = window._godrawGetScene && window._godrawGetScene();
    return ((local && local.elements) || []).map((e) => e.id);
  }
  function noteRemote(payload) {
    for (const e of (payload && payload.elements) || []) { baseline.add(e.id); unsent.delete(e.id); deletedIds.delete(e.id); }
    // A deletion from any peer is remembered, so a peer that missed it cannot restore it with a full scene.
    for (const id of (payload && payload.deleted) || []) { baseline.delete(id); unsent.delete(id); deletedIds.add(id); }
  }
  function noteLocalScene() {
    for (const id of sceneIds()) baseline.add(id);
  }
  // The drawing loaded from the server replaced the scene: it is the baseline.
  function noteLoadedScene() {
    baseline = new Set(sceneIds());
    unsent = new Set();
    deletedIds.clear();
    generation++;
  }

  // Every outgoing scene and update goes through this queue, in call order.
  function enqueue(step) {
    outbox = outbox.then(step).catch(() => {});
    return outbox;
  }

  function sendElementUpdate(elements) {
    // A copy: the caller's array keeps changing while the update waits.
    const snapshot = JSON.parse(JSON.stringify(elements));
    const ids = new Set(snapshot.map((e) => e.id));
    const removed = [...baseline].filter((id) => !ids.has(id));
    baseline = ids;
    // Recorded now, not after encryption: a full scene that arrives meanwhile must not restore them.
    for (const id of removed) deletedIds.add(id);
    for (const id of ids) deletedIds.delete(id); // re-added here, for example by undo
    const gen = generation;
    return enqueue(async () => {
      // Deletions that an earlier, dropped update could not send go with this one.
      const deleted = [...new Set([...removed, ...[...unsent].filter((id) => !ids.has(id))])];
      unsent = new Set();
      let sent = false;
      try {
        sent = await sendEncrypted("element_update", { elements: snapshot, deleted });
      } finally {
        if (!sent && gen === generation) for (const id of deleted) unsent.add(id);
      }
    });
  }

  function sendSceneSync() {
    if (!window._godrawGetScene) return Promise.resolve();
    const scene = window._godrawGetScene(); // already a copy
    if (!scene) return Promise.resolve();
    noteLocalScene();
    return enqueue(() => sendEncrypted("scene_sync", scene));
  }

  // ── Cursor rendering ──────────────────────────────────────────────────
  function renderCursors() {
    let container = document.getElementById("godraw-cursors");
    if (!container) {
      container = document.createElement("div");
      container.id = "godraw-cursors";
      container.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:50;overflow:hidden;";
      const wrap = document.getElementById("canvas-wrap");
      if (wrap) wrap.appendChild(container);
    }

    // Get viewport from canvas.js global
    const vp = window._godrawGetViewport ? window._godrawGetViewport() : { x: 0, y: 0, scale: 1 };

    container.innerHTML = "";
    for (const [id, p] of peers) {
      if (!p.cursor) continue;
      const sx = p.cursor.x * vp.scale + vp.x;
      const sy = p.cursor.y * vp.scale + vp.y;
      const cursor = document.createElement("div");
      cursor.style.cssText = `position:absolute;left:${sx}px;top:${sy}px;pointer-events:none;transition:left 50ms linear,top 50ms linear;`;
      cursor.innerHTML = `
        <svg width="16" height="20" viewBox="0 0 16 20" fill="${p.color}" style="filter:drop-shadow(0 1px 2px rgba(0,0,0,0.3))">
          <path d="M0 0L12 10L5.5 10.5L3 18Z"/>
        </svg>
        <span style="position:absolute;left:14px;top:12px;background:${p.color};color:#fff;font-size:10px;padding:1px 5px;border-radius:3px;white-space:nowrap;font-family:sans-serif;">${escHtml(p.name)}</span>
      `;
      container.appendChild(cursor);
    }
  }

  // ── Presence bar ──────────────────────────────────────────────────────
  function updatePresenceBar() {
    let bar = document.getElementById("godraw-presence");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "godraw-presence";
      bar.style.cssText = "position:absolute;top:8px;right:8px;display:flex;gap:4px;z-index:30;align-items:center;";
      const wrap = document.getElementById("canvas-wrap");
      if (wrap) wrap.appendChild(bar);
    }
    bar.innerHTML = "";
    // My pill — clickable to change name.
    const myLabel = (myName ? myName + " (you)" : "You");
    const mePill = makePill(myLabel, peerColor(myPeerId), true);
    mePill.title = "Click to change your name";
    mePill.addEventListener("click", async () => {
      await promptForName();
      updatePresenceBar();
      // Reconnect so peers see the new name on the WebSocket query string.
      if (ws && ws.readyState <= 1) { try { ws.close(); } catch (_) {} ws = null; }
      connect();
    });
    bar.appendChild(mePill);
    for (const [, p] of peers) {
      bar.appendChild(makePill(p.name, p.color, false));
    }
  }

  function makePill(name, color, clickable) {
    const pill = document.createElement("div");
    pill.style.cssText = `display:flex;align-items:center;gap:4px;background:${color};color:#fff;padding:3px 8px;border-radius:12px;font-size:11px;font-family:sans-serif;box-shadow:0 1px 3px rgba(0,0,0,0.15);${clickable ? "cursor:pointer;" : ""}`;
    pill.textContent = name;
    return pill;
  }

  function peerColor(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
    return COLORS[Math.abs(hash) % COLORS.length];
  }

  function escHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // ── Expose API ────────────────────────────────────────────────────────
  window.GodrawCollab = {
    connect,
    sendCursorPosition,
    sendElementUpdate,
    sendSceneSync,
    noteScene: noteLoadedScene,
    setName(name) {
      myName = name;
      localStorage.setItem("godraw-collab-name", name);
      // If we already have a connection, drop and reconnect with the new name.
      if (ws && ws.readyState <= 1) {
        try { ws.close(); } catch (_) {}
        ws = null;
        connect();
      }
    },
    getName() { return myName; },
    promptForName() { return promptForName(); },
    getPeers() { return peers; },
    isConnected() { return ws && ws.readyState === 1; },
  };

  // First-run name prompt — uses a small in-page modal so the user picks
  // a display name before joining the collab session. The name is then
  // persisted in localStorage and used for the WebSocket query string.
  function promptForName() {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.45);z-index:10000;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;";
      const modal = document.createElement("div");
      modal.style.cssText = "background:#fff;border-radius:12px;padding:24px;min-width:320px;max-width:90vw;box-shadow:0 12px 40px rgba(0,0,0,0.25);";
      modal.innerHTML =
        '<h3 style="margin:0 0 8px;font-size:1.05rem;color:#1e1e2e;">What\u2019s your name?</h3>' +
        '<p style="margin:0 0 14px;font-size:.85rem;color:#666;line-height:1.4;">Other people in this drawing will see this name next to your cursor and changes.</p>' +
        '<input id="godraw-name-input" type="text" placeholder="e.g. Alex" maxlength="40" ' +
          'style="width:100%;padding:9px 12px;border:1px solid #ddd;border-radius:8px;font-size:.95rem;outline:none;box-sizing:border-box;" />' +
        '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">' +
          '<button id="godraw-name-save" style="background:#1e1e2e;color:#fff;border:none;border-radius:8px;padding:9px 18px;cursor:pointer;font-size:.9rem;font-weight:500;">Join</button>' +
        '</div>';
      // Dark host pages get a dark modal.
      if (document.documentElement.classList.contains("dark") || document.documentElement.classList.contains("godraw-dark")) {
        modal.style.background = "#1e1e2e";
        modal.style.color = "#e0e0e0";
        modal.querySelector("h3").style.color = "#e0e0e0";
        modal.querySelector("p").style.color = "#aaa";
        const input = modal.querySelector("#godraw-name-input");
        input.style.background = "#2a2a3e"; input.style.color = "#e0e0e0"; input.style.borderColor = "#444";
      }
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
      const input = modal.querySelector("#godraw-name-input");
      input.value = myName || "";
      setTimeout(() => input.focus(), 0);
      function commit() {
        const v = input.value.trim();
        if (!v) { input.focus(); return; }
        myName = v;
        localStorage.setItem("godraw-collab-name", v);
        document.body.removeChild(overlay);
        resolve(v);
      }
      modal.querySelector("#godraw-name-save").addEventListener("click", commit);
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } });
    });
  }

  // Auto-connect if collab is enabled. We already assigned a random LOTR
  // name above, so the user is never forced through a prompt — they can
  // click their pill in the corner if they want to rename themselves.
  connect();
})();
