import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, unlinkSync } from "node:fs";
import { encryptedStream, generateForwardMessageContent, generateWAMessageContent } from "@whiskeysockets/baileys";
import { AutoWA, MemoryAuthStore, forwardableVideoNote, getMediaInfo, getMediaMimeType } from "../dist/index.js";

let n = 0;
const created = [];
afterEach(async () => {
  while (created.length) await created.pop().stop();
});

const TO = "6282222222222";
const JID = "6282222222222@s.whatsapp.net";
const CHANNEL = "120363000000000000@newsletter";

function fakeSock() {
  const calls = { sendMessage: [] };
  return {
    calls,
    ev: new EventEmitter(),
    authState: { creds: { registered: true } },
    user: { id: "6281111111111:3@s.whatsapp.net", name: "Bot" },
    end() {},
    logout: async () => {},
    onWhatsApp: async (jid) => [{ exists: true, jid }],
    sendMessage: async (...a) => {
      calls.sendMessage.push(a);
      return { key: { id: `m${calls.sendMessage.length}` } };
    },
    sendPresenceUpdate: async () => {},
    presenceSubscribe: async () => {},
    readMessages: async () => {},
  };
}

async function client() {
  const sock = fakeSock();
  const c = new AutoWA(`ptv-${process.pid}-${++n}`, { logging: false, authStore: new MemoryAuthStore() });
  created.push(c);
  c.sock = sock;
  await c.setupWASocket(async () => {});
  sock.ev.emit("connection.update", { connection: "open" });
  await new Promise((r) => setImmediate(r));
  return { c, sock };
}

async function receive(message, c, sock) {
  if (!c) ({ c, sock } = await client());
  const got = [];
  c.on("message", (m) => got.push(m));
  sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [{ key: { remoteJid: JID, fromMe: false, id: `i${++n}` }, message }],
  });
  await new Promise((r) => setImmediate(r));
  return got[0];
}

const lastContent = (sock) => sock.calls.sendMessage.at(-1)[1];

const PTV = { mimetype: "video/mp4", seconds: 12, width: 480, height: 480, fileLength: 98765, caption: "hey" };

describe("incoming video notes (ptvMessage)", () => {
  test("a direct ptvMessage reads as a video with mediaInfo.ptv", async () => {
    const m = await receive({ ptvMessage: PTV });
    assert.equal(m.hasMedia, true);
    assert.equal(m.mediaType, "video");
    assert.equal(m.text, "hey");
    assert.deepEqual(m.mediaInfo, {
      type: "video",
      mimetype: "video/mp4",
      fileName: null,
      fileSize: 98765,
      seconds: 12,
      width: 480,
      height: 480,
      ptt: false,
      gifPlayback: false,
      ptv: true,
      isAnimated: false,
    });
    assert.equal(typeof m.downloadMedia, "function");
  });

  test("inside an ephemeral / view once message", async () => {
    let m = await receive({ ephemeralMessage: { message: { ptvMessage: PTV } } });
    assert.equal(m.hasMedia, true);
    assert.equal(m.mediaType, "video");
    assert.equal(m.mediaInfo.ptv, true);
    assert.equal(m.text, "hey");

    m = await receive({ viewOnceMessageV2: { message: { ptvMessage: PTV } } });
    assert.equal(m.mediaType, "video");
    assert.equal(m.mediaInfo.ptv, true);
  });

  test("quoted video note", async () => {
    const m = await receive({
      extendedTextMessage: {
        text: "nice",
        contextInfo: { stanzaId: "q1", participant: JID, quotedMessage: { ptvMessage: { mimetype: "video/mp4", seconds: 3 } } },
      },
    });
    assert.equal(m.hasMedia, false);
    assert.equal(m.mediaInfo, null);
    assert.equal(m.quotedMessage.hasMedia, true);
    assert.equal(m.quotedMessage.mediaType, "video");
    assert.equal(m.quotedMessage.mediaInfo.ptv, true);
    assert.equal(typeof m.quotedMessage.downloadMedia, "function");
  });

  test("video/mp4 when the video note names no MIME type; ptv false for everything else", async () => {
    const m = await receive({ ptvMessage: { seconds: 5 } });
    assert.equal(m.hasMedia, true);
    assert.equal(m.mediaType, "video");
    assert.equal(m.mediaInfo.mimetype, "video/mp4");
    assert.equal(getMediaMimeType({ message: { ptvMessage: {} } }), "video/mp4");

    for (const message of [
      { videoMessage: { mimetype: "video/mp4" } },
      { videoMessage: { mimetype: "video/mp4", gifPlayback: true } },
      { imageMessage: { mimetype: "image/jpeg" } },
      { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true } },
      { documentMessage: { mimetype: "application/pdf" } },
      { stickerMessage: { mimetype: "image/webp" } },
    ]) {
      assert.equal(getMediaInfo({ message }).ptv, false, JSON.stringify(message));
    }
    // a normal video without a MIME type is unchanged (no media)
    assert.equal(getMediaMimeType({ message: { videoMessage: {} } }), "");
  });

  test("downloadMedia decrypts it with the video keys and gives the MP4", async () => {
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(200, 7)]);
    const enc = await encryptedStream(mp4, "ptv");
    const encrypted = readFileSync(enc.encFilePath);
    unlinkSync(enc.encFilePath);

    const realFetch = globalThis.fetch;
    const fetched = [];
    globalThis.fetch = async (url) => {
      fetched.push(String(url));
      return new Response(encrypted);
    };
    try {
      const m = await receive({
        ptvMessage: {
          mimetype: "video/mp4",
          mediaKey: enc.mediaKey,
          directPath: "/v/t62.7161-24/ptv-test",
          url: "https://mmg.whatsapp.net/v/t62.7161-24/ptv-test",
          fileSha256: enc.fileSha256,
          fileEncSha256: enc.fileEncSha256,
          fileLength: mp4.length,
        },
      });
      const buf = await m.downloadMedia({ asBuffer: true });
      assert.deepEqual(buf, mp4);
      assert.equal(fetched.length, 1);
      assert.match(fetched[0], /whatsapp\.net\/v\/t62\.7161-24\/ptv-test/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("toSticker downloads the video note (direct and quoted)", async () => {
    const m = await receive({ ptvMessage: PTV });
    let calls = 0;
    m.downloadMedia = async () => {
      calls++;
      return null;
    };
    assert.deepEqual(await m.toSticker(), [null, false]);
    assert.equal(calls, 1);

    const r = await receive({
      extendedTextMessage: { text: "sticker", contextInfo: { stanzaId: "q2", participant: JID, quotedMessage: { ptvMessage: PTV } } },
    });
    r.quotedMessage.downloadMedia = async () => {
      calls++;
      return null;
    };
    assert.deepEqual(await r.toSticker(), [null, false]);
    assert.equal(calls, 2);
  });
});

describe("sending video notes", () => {
  test("sendVideo({ ptv }) / ({ videoNote }) sends Baileys' ptv flag without caption or gifPlayback", async () => {
    const { c, sock } = await client();

    await c.sendVideo({ to: TO, media: Buffer.from("v"), ptv: true, text: "dropped" });
    assert.deepEqual(lastContent(sock), { video: Buffer.from("v"), ptv: true, mentions: undefined });

    await c.sendVideo({ to: TO, media: "https://x/round.mp4", videoNote: true, gifPlayback: true, mimetype: "video/mp4" });
    assert.deepEqual(lastContent(sock), { video: { url: "https://x/round.mp4" }, ptv: true, mimetype: "video/mp4", mentions: undefined });

    // without the option nothing changes
    await c.sendVideo({ to: TO, media: Buffer.from("v"), text: "cap" });
    assert.deepEqual(lastContent(sock), { video: Buffer.from("v"), caption: "cap", mentions: undefined });
    await c.sendVideo({ to: TO, media: Buffer.from("v"), ptv: false, videoNote: false, gifPlayback: true });
    assert.deepEqual(lastContent(sock), { video: Buffer.from("v"), caption: "", gifPlayback: true, mentions: undefined });
  });

  test("replyWithVideo(media, { videoNote: true }) quotes and sends a video note", async () => {
    const { c, sock } = await client();
    const m = await receive({ conversation: "send me a video note" }, c, sock);
    await m.replyWithVideo(Buffer.from("v"), { videoNote: true });
    const [jid, content, opts] = sock.calls.sendMessage.at(-1);
    assert.equal(jid, JID);
    assert.deepEqual(content, { video: Buffer.from("v"), ptv: true, mentions: undefined });
    assert.equal(opts.quoted, m);
  });

  test("a channel jid gets the same content (Baileys handles channel video notes)", async () => {
    const { c, sock } = await client();
    await c.sendVideo({ to: CHANNEL, media: Buffer.from("v"), ptv: true, text: "x" });
    const [jid, content] = sock.calls.sendMessage.at(-1);
    assert.equal(jid, CHANNEL);
    assert.deepEqual(content, { video: Buffer.from("v"), ptv: true, mentions: undefined });
  });

  test("Baileys builds a ptvMessage from it, for chats and channels", async () => {
    const video = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(64)]);
    const uploads = [];
    const upload = async (_path, opts) => {
      uploads.push(opts);
      return { mediaUrl: "https://mmg.whatsapp.net/x", directPath: "/v/t62/x", handle: "h" };
    };
    const silent = { info() {}, debug() {}, warn() {}, error() {}, trace() {}, child() { return silent; }, level: "silent" };

    const chat = await generateWAMessageContent({ video, ptv: true }, { upload, jid: JID, logger: silent });
    assert.ok(chat.ptvMessage, "ptvMessage for a chat");
    assert.ok(!chat.videoMessage);
    assert.equal(chat.ptvMessage.mimetype, "video/mp4");
    assert.equal(chat.ptvMessage.caption ?? "", "");

    const channel = await generateWAMessageContent({ video, ptv: true }, { upload, jid: CHANNEL, logger: silent });
    assert.ok(channel.ptvMessage, "ptvMessage for a channel");
    assert.ok(!channel.videoMessage);
    assert.equal(uploads.at(-1).mediaType, "ptv");
    assert.equal(uploads.at(-1).newsletter, true);
  });
});

describe("forwarding video notes", () => {
  test("forward keeps a video note and labels it forwarded", async () => {
    const { c, sock } = await client();
    const m = await receive(
      {
        messageContextInfo: { messageSecret: Buffer.alloc(32, 1) },
        ptvMessage: { ...PTV, url: "https://mmg.whatsapp.net/x", contextInfo: { stanzaId: "orig", participant: JID } },
      },
      c,
      sock
    );
    await m.forward("6283333333333");
    const content = lastContent(sock);
    assert.deepEqual(Object.keys(content.forward.message), ["ptvMessage"]);

    const wire = generateForwardMessageContent(content.forward, true);
    assert.ok(wire.ptvMessage);
    assert.equal(wire.videoMessage, null);
    assert.equal(wire.ptvMessage.contextInfo.isForwarded, true);
    assert.equal(wire.ptvMessage.contextInfo.forwardingScore, 1);
    assert.equal(wire.ptvMessage.contextInfo.stanzaId, undefined);
  });

  test("forwardableVideoNote leaves other messages alone, unwraps ephemeral video notes", () => {
    const video = { key: { id: "a" }, message: { messageContextInfo: {}, videoMessage: { mimetype: "video/mp4" } } };
    assert.equal(forwardableVideoNote(video), video);
    const eph = { key: { id: "b" }, message: { ephemeralMessage: { message: { ptvMessage: PTV } } } };
    assert.deepEqual(forwardableVideoNote(eph), { key: { id: "b" }, message: { ptvMessage: PTV } });
  });
});
