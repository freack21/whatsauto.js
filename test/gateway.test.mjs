import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  AutoWA,
  AutoWAError,
  MemoryAuthStore,
  SendQueue,
  loadSessionNames,
  phoneToJid,
  setDefaultCountryCode,
  toAutoWAError,
} from "../dist/index.js";

let n = 0;
const created = [];
afterEach(async () => {
  while (created.length) await created.pop().stop();
});

function fakeSock(overrides = {}) {
  const calls = { sendMessage: [], presence: [], logout: 0 };
  return {
    calls,
    ev: new EventEmitter(),
    authState: { creds: { registered: true } },
    user: { id: "6281111111111:3@s.whatsapp.net", lid: "999:3@lid", name: "Bot" },
    end() {},
    logout: async () => {
      calls.logout++;
    },
    onWhatsApp: async (jid) => [{ exists: !jid.startsWith("6280000"), jid }],
    sendMessage: async (...a) => {
      calls.sendMessage.push([Date.now(), ...a]);
      return { key: { id: `m${calls.sendMessage.length}` } };
    },
    sendPresenceUpdate: async (...a) => {
      calls.presence.push(a);
    },
    presenceSubscribe: async () => {},
    ...overrides,
  };
}

/** A client on a fake socket, through the real connection handler. */
async function client(options = {}, sock = fakeSock(), { connect = true } = {}) {
  const c = new AutoWA(`gw-${process.pid}-${++n}`, { logging: false, authStore: new MemoryAuthStore(), ...options });
  created.push(c);
  c.sock = sock;
  await c.setupWASocket(async () => {});
  if (connect) sock.ev.emit("connection.update", { connection: "open" });
  await new Promise((r) => setImmediate(r));
  return { c, sock };
}

describe("structured errors", () => {
  test("codes and retryable", () => {
    assert.equal(new AutoWAError("x").code, "UNKNOWN");
    assert.equal(new AutoWAError("x", "NOT_CONNECTED").retryable, true);
    assert.equal(new AutoWAError("x", "NOT_ON_WHATSAPP").retryable, false);
    assert.equal(toAutoWAError({ message: "rate-overlimit", output: { statusCode: 429 } }).code, "RATE_LIMITED");
    assert.equal(toAutoWAError(new Error("Connection Closed")).code, "NOT_CONNECTED");
    assert.equal(toAutoWAError(new Error("getaddrinfo ENOTFOUND cdn.example"), { media: true }).code, "MEDIA_FETCH_FAILED");
    assert.equal(toAutoWAError(new Error("weird")).code, "UNKNOWN");
  });

  test("not connected, invalid number, not on WhatsApp, rate limited", async () => {
    const offline = await client({}, fakeSock(), { connect: false });
    await assert.rejects(offline.c.sendText({ to: "6281234567890", text: "x" }), { code: "NOT_CONNECTED" });

    const { c } = await client();
    await assert.rejects(c.sendText({ to: "123", text: "x" }), { code: "INVALID_NUMBER" });
    await assert.rejects(c.sendText({ to: "6280000111222", text: "x" }), { code: "NOT_ON_WHATSAPP" });

    const limited = await client({}, fakeSock({ sendMessage: async () => Promise.reject(Object.assign(new Error("rate-overlimit"), { output: { statusCode: 429 } })) }));
    await assert.rejects(limited.c.sendText({ to: "6281234567890", text: "x" }), { code: "RATE_LIMITED" });
    assert.equal(limited.c.health().failed, 1);
  });

  test("media errors: reply failMsg by default, throw with mediaErrors: 'throw'", async () => {
    const failing = () => {
      let first = true;
      return fakeSock({
        sendMessage: async (...a) => {
          if (first) {
            first = false;
            throw new Error("Failed to fetch stream from https://x/y.png");
          }
          return { key: { id: "fallback" }, args: a };
        },
      });
    };
    const legacy = await client({}, failing());
    const sent = await legacy.c.sendImage({ to: "6281234567890", media: "https://x/y.png", failMsg: "maaf" });
    assert.equal(sent.key.id, "fallback");

    const strict = await client({ mediaErrors: "throw" }, failing());
    await assert.rejects(strict.c.sendImage({ to: "6281234567890", media: "https://x/y.png" }), { code: "MEDIA_FETCH_FAILED" });
  });
});

describe("state, me, health", () => {
  test("qr -> connected -> logged out; lastQR and me", async () => {
    const { c, sock } = await client({ autoRestart: false }, fakeSock(), { connect: false });
    const states = [];
    c.on("state", (s) => states.push(s));
    sock.ev.emit("connection.update", { qr: "QR-1" });
    assert.equal(c.state, "qr");
    assert.equal(c.lastQR, "QR-1");
    assert.equal(c.me, null);
    sock.ev.emit("connection.update", { connection: "open" });
    assert.equal(c.state, "connected");
    assert.equal(c.lastQR, null);
    assert.deepEqual(c.me, { jid: "6281111111111@s.whatsapp.net", lid: "999@lid", name: "Bot" });
    sock.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(c.state, "stopped", "without autoRestart a logout ends the session");
    assert.deepEqual(states.slice(0, 3), ["qr", "connected", "logged-out"]);
  });

  test("health counts sends and received messages; heartbeat while connected", async () => {
    const { c } = await client({ heartbeatMs: 20 });
    await c.sendText({ to: "6281234567890", text: "a" });
    const beats = [];
    c.on("heartbeat", (h) => beats.push(h));
    await new Promise((r) => setTimeout(r, 60));
    const h = c.health();
    assert.equal(h.state, "connected");
    assert.equal(h.sent, 1);
    assert.ok(h.uptimeMs >= 0 && h.connectedAt);
    assert.ok(beats.length >= 1 && beats[0].sent === 1);
  });

  test("stop() keeps the device linked; logout() unlinks and deletes credentials", async () => {
    const store = new MemoryAuthStore();
    const a = await client({ authStore: store });
    await store.write(a.c.sessionId, "creds", "{}");
    await a.c.stop();
    assert.equal(a.sock.calls.logout, 0);
    assert.equal(a.c.state, "stopped");
    assert.equal(await store.read(a.c.sessionId, "creds"), "{}");

    const b = await client({ authStore: store });
    await store.write(b.c.sessionId, "creds", "{}");
    await b.c.logout();
    assert.equal(b.sock.calls.logout, 1);
    assert.equal(b.c.state, "logged-out");
    assert.equal(await store.read(b.c.sessionId, "creds"), null);
  });
});

describe("numbers", () => {
  test("Indonesian local numbers become 62...", () => {
    assert.equal(phoneToJid({ from: "081234567890" }), "6281234567890@s.whatsapp.net");
    assert.equal(phoneToJid({ from: "0812-3456-7890" }), "6281234567890@s.whatsapp.net");
    assert.equal(phoneToJid({ from: "(0812) 3456 7890" }), "6281234567890@s.whatsapp.net");
    assert.equal(phoneToJid({ from: "+62 812-3456-7890" }), "6281234567890@s.whatsapp.net");
    assert.equal(phoneToJid({ from: "62-812-3456-7890" }), "6281234567890@s.whatsapp.net");
    assert.equal(phoneToJid({ from: "006281234567890" }), "6281234567890@s.whatsapp.net");
    assert.equal(phoneToJid({ from: "0123456789", countryCode: "60" }), "60123456789@s.whatsapp.net");
    setDefaultCountryCode("1");
    try {
      assert.equal(phoneToJid({ from: "0555123456" }), "1555123456@s.whatsapp.net");
    } finally {
      setDefaultCountryCode("62");
    }
  });

  test("the session option applies to sends", async () => {
    const { c, sock } = await client({ defaultCountryCode: "60" });
    await c.sendText({ to: "0123456789", text: "x" });
    assert.equal(sock.calls.sendMessage[0][1], "60123456789@s.whatsapp.net");
  });

  test("a checked number is cached for 24h (one onWhatsApp per number)", async () => {
    let checks = 0;
    const { c } = await client({}, fakeSock({ onWhatsApp: async (jid) => (checks++, [{ exists: true, jid }]) }));
    for (let i = 0; i < 3; i++) await c.sendText({ to: "081234567890", text: "x" });
    assert.equal(checks, 1);
  });
});

describe("anti-ban", () => {
  test("the browser is chosen once per session and kept in the auth store", async () => {
    const store = new MemoryAuthStore();
    const { c } = await client({ authStore: store });
    const first = await c.browserFor();
    for (let i = 0; i < 5; i++) assert.deepEqual(await c.browserFor(), first);
    assert.deepEqual(JSON.parse(await store.read(c.sessionId, "whatsauto-meta")).browser, first);
  });

  test("syncFullHistory: a new link shows as a desktop app", async () => {
    const { c } = await client({ authStore: new MemoryAuthStore(), syncFullHistory: true });
    const browser = await c.browserFor();
    assert.equal(browser[1], "Desktop");
    const { c: plain } = await client({ authStore: new MemoryAuthStore() });
    assert.notEqual((await plain.browserFor())[1], "Desktop");
  });

  test("sendQueue paces sends and caps them per minute", async () => {
    const q = new SendQueue({ minDelayMs: 40, maxDelayMs: 40 });
    const times = [];
    await Promise.all([1, 2, 3].map(() => q.run(async () => times.push(Date.now()))));
    assert.ok(times[1] - times[0] >= 35 && times[2] - times[1] >= 35, JSON.stringify(times));

    const { c, sock } = await client({ sendQueue: { minDelayMs: 30, maxDelayMs: 30 } });
    await Promise.all([c.sendText({ to: "6281234567890", text: "a" }), c.sendText({ to: "6281234567890", text: "b" })]);
    const [[t1], [t2]] = sock.calls.sendMessage;
    assert.ok(t2 - t1 >= 25);
  });

  test("humanize shows typing before a text", async () => {
    const { c, sock } = await client({ humanize: true });
    await c.sendText({ to: "6281234567890", text: "hi" });
    assert.deepEqual(sock.calls.presence.map((p) => p[0]), ["composing", "paused"]);
  });
});

describe("integration", () => {
  test("an injected logger receives the logs with the session id", async () => {
    const lines = [];
    const logger = { debug() {}, info: (o, m) => lines.push(["info", o, m]), warn: (o, m) => lines.push(["warn", o, m]), error: (o, m) => lines.push(["error", o, m]) };
    const { c } = await client({ logger });
    assert.ok(lines.some(([lvl, o, m]) => lvl === "info" && o.session === c.sessionId && /Connected/.test(m)));
  });

  test("loadSessionNames reads any auth store", async () => {
    const store = new MemoryAuthStore();
    await store.write("tenant-1", "creds", "{}");
    await store.write("tenant-2", "creds", "{}");
    assert.deepEqual((await loadSessionNames(store)).sort(), ["tenant-1", "tenant-2"]);
  });
});
