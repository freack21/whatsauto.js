import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AutoWA, MemoryAuthStore, detectAudioMimetype, getMediaInfo } from "../dist/index.js";

let n = 0;
const created = [];
afterEach(async () => {
  while (created.length) await created.pop().stop();
});

const TO = "6282222222222";
const JID = "6282222222222@s.whatsapp.net";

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
  const c = new AutoWA(`media-${process.pid}-${++n}`, { logging: false, authStore: new MemoryAuthStore() });
  created.push(c);
  c.sock = sock;
  await c.setupWASocket(async () => {});
  sock.ev.emit("connection.update", { connection: "open" });
  await new Promise((r) => setImmediate(r));
  return { c, sock };
}

/** The content (2nd argument) of the last sendMessage call. */
const lastContent = (sock) => sock.calls.sendMessage.at(-1)[1];

// minimal file signatures for detection
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(400)]);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.from([0, 2]), Buffer.alloc(64)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);

describe("send: default payloads are unchanged", () => {
  test("image / video / audio / sticker without the new options", async () => {
    const { c, sock } = await client();
    const quoted = { key: { id: "q", remoteJid: JID } };

    await c.sendImage({ to: TO, media: "https://x/y.jpg", text: "hi", answering: quoted });
    assert.deepEqual(sock.calls.sendMessage.at(-1), [
      JID,
      { image: { url: "https://x/y.jpg" }, caption: "hi", mentions: undefined },
      { quoted },
    ]);

    await c.sendVideo({ to: TO, media: Buffer.from("v") });
    assert.deepEqual(lastContent(sock), { video: Buffer.from("v"), caption: "", mentions: undefined });

    await c.sendAudio({ to: TO, media: OGG, voiceNote: true });
    assert.deepEqual(lastContent(sock), { audio: OGG, ptt: true, mentions: undefined });

    await c.sendAudio({ to: TO, media: "https://x/voice.ogg" });
    assert.deepEqual(lastContent(sock), { audio: { url: "https://x/voice.ogg" }, ptt: false, mentions: undefined });

    await c.sendSticker({ to: TO, sticker: WEBP });
    assert.deepEqual(lastContent(sock), { sticker: WEBP, mentions: undefined });
  });

  test("document with the original `filename` option", async () => {
    const { c, sock } = await client();
    await c.sendDocument({ to: TO, media: Buffer.from("%PDF"), filename: "a.pdf" });
    assert.deepEqual(lastContent(sock), {
      fileName: "a.pdf",
      document: Buffer.from("%PDF"),
      mimetype: "application/pdf",
      caption: "",
      mentions: undefined,
    });
  });
});

describe("send: mimetype and file details", () => {
  test("image / video mimetype, gifPlayback", async () => {
    const { c, sock } = await client();

    await c.sendImage({ to: TO, media: WEBP, mimetype: "image/webp" });
    assert.equal(lastContent(sock).mimetype, "image/webp");

    await c.sendVideo({ to: TO, media: "https://x/clip.mov", mimetype: "video/quicktime" });
    assert.equal(lastContent(sock).mimetype, "video/quicktime");
    assert.equal("gifPlayback" in lastContent(sock), false);

    await c.sendVideo({ to: TO, media: "https://x/loop.mp4", gifPlayback: true });
    assert.equal(lastContent(sock).gifPlayback, true);
    assert.equal("mimetype" in lastContent(sock), false);
  });

  test("audio: explicit mimetype, ptt alias, detection without transcoding", async () => {
    const { c, sock } = await client();

    await c.sendAudio({ to: TO, media: Buffer.from("aac"), mimetype: "audio/aac" });
    assert.deepEqual(lastContent(sock), { audio: Buffer.from("aac"), ptt: false, mimetype: "audio/aac", mentions: undefined });

    await c.sendAudio({ to: TO, media: OGG, ptt: true });
    assert.equal(lastContent(sock).ptt, true);
    assert.equal("mimetype" in lastContent(sock), false);

    await c.sendAudio({ to: TO, media: MP3 });
    assert.equal(lastContent(sock).mimetype, "audio/mpeg");
    assert.equal(lastContent(sock).audio, MP3);

    await c.sendAudio({ to: TO, media: "https://x/song.m4a?sig=1" });
    assert.equal(lastContent(sock).mimetype, "audio/mp4");

    await c.sendAudio({ to: TO, media: "./music/track.mp3", ptt: false });
    assert.deepEqual(lastContent(sock).audio, { url: "./music/track.mp3" });
    assert.equal(lastContent(sock).mimetype, "audio/mpeg");
  });

  test("detectAudioMimetype", async () => {
    assert.equal(await detectAudioMimetype(MP3), "audio/mpeg");
    assert.equal(await detectAudioMimetype(OGG), undefined);
    assert.equal(await detectAudioMimetype("https://x/a.aac"), "audio/aac");
    assert.equal(await detectAudioMimetype("https://x/a.opus"), undefined);
    assert.equal(await detectAudioMimetype("https://x/noext"), undefined);
    assert.equal(await detectAudioMimetype(Buffer.from("garbage")), undefined);
  });

  test("document: fileName and mimetype", async () => {
    const { c, sock } = await client();

    await c.sendDocument({ to: TO, media: "https://x/blob", fileName: "Report March.xlsx" });
    assert.equal(lastContent(sock).fileName, "Report March.xlsx");
    assert.equal(lastContent(sock).mimetype, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

    await c.sendDocument({ to: TO, media: Buffer.from("x"), fileName: "notes", mimetype: "text/plain", text: "cap" });
    assert.equal(lastContent(sock).fileName, "notes");
    assert.equal(lastContent(sock).mimetype, "text/plain");
    assert.equal(lastContent(sock).caption, "cap");

    await assert.rejects(c.sendDocument({ to: TO, media: Buffer.from("x") }), /fileName/);
    await assert.rejects(c.sendDocument({ to: TO, media: Buffer.from("x"), fileName: "noext" }), /extension/);
  });

  test("sticker: WebP URL / path sent as is, with mimetype", async () => {
    const { c, sock } = await client();

    await c.sendSticker({ to: TO, sticker: "https://x/s.webp" });
    assert.deepEqual(lastContent(sock), { sticker: { url: "https://x/s.webp" }, mentions: undefined });

    await c.sendSticker({ to: TO, sticker: WEBP, mimetype: "image/webp" });
    assert.deepEqual(lastContent(sock), { sticker: WEBP, mimetype: "image/webp", mentions: undefined });
  });

  test("replyWith* passes the options through", async () => {
    const { c, sock } = await client();
    const got = [];
    c.on("message", (m) => got.push(m));
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: JID, fromMe: false, id: "a" }, message: { conversation: "hi" } }],
    });
    await new Promise((r) => setImmediate(r));
    await got[0].replyWithAudio(MP3, { ptt: true, mimetype: "audio/mpeg" });
    assert.equal(lastContent(sock).ptt, true);
    assert.equal(lastContent(sock).mimetype, "audio/mpeg");
    assert.equal(sock.calls.sendMessage.at(-1)[2].quoted.key.id, "a");
    await got[0].replyWithSticker("https://x/s.webp");
    assert.deepEqual(lastContent(sock).sticker, { url: "https://x/s.webp" });
  });
});

describe("incoming: mediaInfo", () => {
  async function receive(message) {
    const { c, sock } = await client();
    const got = [];
    c.on("message", (m) => got.push(m));
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: JID, fromMe: false, id: `i${++n}` }, message }],
    });
    await new Promise((r) => setImmediate(r));
    return got[0];
  }

  test("document (also inside documentWithCaptionMessage)", async () => {
    const doc = { mimetype: "application/pdf", fileName: "Invoice.pdf", fileLength: 2048, caption: "here" };
    let m = await receive({ documentMessage: doc });
    assert.deepEqual(m.mediaInfo, {
      type: "document",
      mimetype: "application/pdf",
      fileName: "Invoice.pdf",
      fileSize: 2048,
      seconds: null,
      width: null,
      height: null,
      ptt: false,
      gifPlayback: false,
      ptv: false,
      isAnimated: false,
    });
    assert.equal(m.mediaType, "document");

    m = await receive({ documentWithCaptionMessage: { message: { documentMessage: doc } } });
    assert.equal(m.mediaInfo.fileName, "Invoice.pdf");
    assert.equal(m.text, "here");
  });

  test("voice note, GIF, animated sticker, Long sizes", async () => {
    const long = { toNumber: () => 123456 };
    let m = await receive({ audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true, seconds: 7, fileLength: long } });
    assert.equal(m.mediaInfo.type, "audio");
    assert.equal(m.mediaInfo.ptt, true);
    assert.equal(m.mediaInfo.seconds, 7);
    assert.equal(m.mediaInfo.fileSize, 123456);
    assert.equal(m.mediaInfo.fileName, null);

    m = await receive({ videoMessage: { mimetype: "video/mp4", gifPlayback: true, width: 320, height: 240 } });
    assert.equal(m.mediaInfo.type, "video");
    assert.equal(m.mediaInfo.gifPlayback, true);
    assert.equal(m.mediaInfo.width, 320);

    m = await receive({ stickerMessage: { mimetype: "image/webp", isAnimated: true } });
    assert.equal(m.mediaInfo.type, "sticker");
    assert.equal(m.mediaInfo.isAnimated, true);
    assert.equal(m.mediaType, "image"); // unchanged
  });

  test("no media -> null; quoted message gets mediaInfo too", async () => {
    const m = await receive({
      extendedTextMessage: {
        text: "see this",
        contextInfo: {
          stanzaId: "q1",
          participant: JID,
          quotedMessage: { documentMessage: { mimetype: "application/zip", fileName: "a.zip" } },
        },
      },
    });
    assert.equal(m.mediaInfo, null);
    assert.equal(m.quotedMessage.mediaInfo.fileName, "a.zip");
    assert.equal(getMediaInfo({ message: { conversation: "x" } }), null);
    assert.equal(getMediaInfo({ message: { imageMessage: { mimetype: "image/png" } } }).type, "image");
  });
});
