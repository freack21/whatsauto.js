import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { proto } from "@whiskeysockets/baileys";
import { AutoWA, AutoWAError, MemoryAuthStore, ValidationError, HISTORY_MAX_COUNT } from "../dist/index.js";

const ME = "6281111111111:1@s.whatsapp.net";
const CHAT = "6282222222222@s.whatsapp.net";
const ON_DEMAND = proto.HistorySync.HistorySyncType.ON_DEMAND;
let n = 0;
const created = [];
afterEach(async () => {
  while (created.length) await created.pop().destroy().catch(() => {});
});

function fakeSock() {
  const calls = { fetchMessageHistory: [] };
  return {
    calls,
    ev: new EventEmitter(),
    authState: { creds: { registered: true, me: { id: ME } } },
    user: { id: ME, name: "Bot" },
    end() {},
    logout: async () => {},
    onWhatsApp: async (jid) => [{ exists: true, jid }],
    sendMessage: async () => ({ key: { id: "x" } }),
    sendPresenceUpdate: async () => {},
    readMessages: async () => {},
    fetchMessageHistory: async (...args) => {
      calls.fetchMessageHistory.push(args);
      return "req-1";
    },
  };
}

async function client() {
  const sock = fakeSock();
  const c = new AutoWA(`history-${process.pid}-${++n}`, { logging: false, authStore: new MemoryAuthStore() });
  created.push(c);
  c.sock = sock;
  await c.setupWASocket(async () => {});
  sock.ev.emit("connection.update", { connection: "open" });
  await new Promise((r) => setImmediate(r));
  return { c, sock };
}

const raw = (id, text, extra = {}) => ({ key: { remoteJid: CHAT, fromMe: false, id }, messageTimestamp: 1_700_000_000, message: { conversation: text }, ...extra });

test("fetchMessageHistory asks Baileys for older messages before the given one and returns its request id", async () => {
  const { c, sock } = await client();
  const id = await c.fetchMessageHistory({ chat: "082222222222", oldest: { id: "OLD1", fromMe: true, timestamp: new Date(1_700_000_000_000) }, count: 20 });
  assert.equal(id, "req-1");
  const [count, key, timestamp] = sock.calls.fetchMessageHistory[0];
  assert.equal(count, 20);
  assert.deepEqual(key, { remoteJid: "6282222222222@s.whatsapp.net", id: "OLD1", fromMe: true });
  assert.equal(timestamp, 1_700_000_000_000);

  // groups: the author of the anchor; counts clamped to WhatsApp's limit
  await c.fetchMessageHistory({ chat: "120363000000000001@g.us", oldest: { id: "G1", participant: CHAT, timestamp: 5 }, count: 500 });
  const [groupCount, groupKey] = sock.calls.fetchMessageHistory[1];
  assert.equal(groupCount, HISTORY_MAX_COUNT);
  assert.deepEqual(groupKey, { remoteJid: "120363000000000001@g.us", id: "G1", fromMe: false, participant: CHAT });
  // @lid chats stay @lid
  await c.fetchMessageHistory({ chat: "123456789012345@lid", oldest: { id: "L1", timestamp: 5 } });
  assert.equal(sock.calls.fetchMessageHistory[2][1].remoteJid, "123456789012345@lid");
  assert.equal(sock.calls.fetchMessageHistory[2][0], HISTORY_MAX_COUNT, "default count");
});

test("fetchMessageHistory validates its input and needs a connection", async () => {
  const { c } = await client();
  await assert.rejects(c.fetchMessageHistory({ chat: CHAT, oldest: { timestamp: 1 } }), ValidationError);
  await assert.rejects(c.fetchMessageHistory({ chat: "", oldest: { id: "x", timestamp: 1 } }), ValidationError);
  await assert.rejects(c.fetchMessageHistory({ chat: CHAT, oldest: { id: "x", timestamp: 0 } }), ValidationError);
  const offline = new AutoWA(`history-off-${process.pid}-${++n}`, { logging: false, authStore: new MemoryAuthStore() });
  created.push(offline);
  await assert.rejects(offline.fetchMessageHistory({ chat: CHAT, oldest: { id: "x", timestamp: 1 } }), AutoWAError);
  assert.throws(() => offline.parseMessage(raw("a", "hi")), AutoWAError);
});

test("on-demand answers come as history-messages, parsed like incoming messages and never as live events", async () => {
  const { c, sock } = await client();
  const history = [];
  const live = [];
  c.on("history-messages", (event) => history.push(event));
  for (const name of ["message", "message-received", "message-sent", "private-message", "private-message-sent"]) c.on(name, (m) => live.push([name, m]));

  sock.ev.emit("messaging-history.set", {
    chats: [],
    contacts: [],
    syncType: ON_DEMAND,
    peerDataRequestSessionId: "req-1",
    messages: [
      raw("H1", "halo dulu"),
      raw("H2", "dari saya", { key: { remoteJid: CHAT, fromMe: true, id: "H2" } }),
      raw("H3", "", { message: { extendedTextMessage: { text: "balas", contextInfo: { stanzaId: "H1", participant: CHAT, quotedMessage: { conversation: "halo dulu" } } } } }),
    ],
  });
  await new Promise((r) => setImmediate(r));

  assert.equal(live.length, 0, "history never shows up as live messages");
  assert.equal(history.length, 1);
  const [event] = history;
  assert.equal(event.requestId, "req-1");
  assert.equal(event.syncType, ON_DEMAND);
  assert.equal(event.sessionId, c.sessionId);
  assert.deepEqual(event.messages.map((m) => m.text), ["halo dulu", "dari saya", "balas"]);
  assert.equal(event.messages[0].from, CHAT);
  assert.equal(event.messages[0].author, CHAT);
  assert.equal(event.messages[1].key.fromMe, true);
  assert.equal(event.messages[1].author, "6281111111111@s.whatsapp.net");
  assert.equal(event.messages[2].quotedMessage.text, "halo dulu");
  assert.equal(typeof event.messages[0].replyWithText, "function");
  assert.equal(c.health().received, 0, "history doesn't count as received");
});

test("the history WhatsApp sends on linking (and any other sync type) is not emitted", async () => {
  const { c, sock } = await client();
  const history = [];
  c.on("history-messages", (event) => history.push(event));
  for (const type of ["INITIAL_BOOTSTRAP", "RECENT", "FULL", "PUSH_NAME", "INITIAL_STATUS_V3"]) {
    sock.ev.emit("messaging-history.set", { chats: [], contacts: [], syncType: proto.HistorySync.HistorySyncType[type], messages: [raw(type, "x")] });
  }
  sock.ev.emit("messaging-history.set", { chats: [], contacts: [], messages: [raw("none", "x")] });
  await new Promise((r) => setImmediate(r));
  assert.equal(history.length, 0);

  // an empty on-demand answer still arrives (the phone had nothing older), without a request id
  sock.ev.emit("messaging-history.set", { chats: [], contacts: [], syncType: ON_DEMAND, messages: [] });
  await new Promise((r) => setImmediate(r));
  assert.equal(history.length, 1);
  assert.equal(history[0].requestId, null);
  assert.deepEqual(history[0].messages, []);
});

test("parseMessage parses a raw Baileys message without emitting anything", async () => {
  const { c } = await client();
  const live = [];
  c.on("message", (m) => live.push(m));
  const m = c.parseMessage(raw("P1", "", { message: { imageMessage: { mimetype: "image/jpeg", caption: "foto", url: "https://mmg.whatsapp.net/x", mediaKey: Buffer.alloc(32, 1), directPath: "/v/x" } } }));
  assert.equal(m.text, "foto");
  assert.equal(m.hasMedia, true);
  assert.equal(m.mediaType, "image");
  assert.equal(typeof m.downloadMedia, "function");
  await new Promise((r) => setImmediate(r));
  assert.equal(live.length, 0);
});
