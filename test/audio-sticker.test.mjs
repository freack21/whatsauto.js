import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proto, getAudioDuration } from "@whiskeysockets/baileys";
import {
  AutoWA,
  AutoWAError,
  MemoryAuthStore,
  buildAudioStickerContent,
  buildAudioStickerMessage,
  getMediaInfo,
  getStickerAudio,
  getStickerAudioMessage,
  unwrapAudioSticker,
  STICKER_AUDIO_MIMETYPE,
} from "../dist/index.js";
import { makeStickerAudioBuffer } from "../dist/Utils/make-stiker.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const noFfmpeg = !hasFfmpeg && "ffmpeg not installed";

let n = 0;
const created = [];
afterEach(async () => {
  while (created.length) await created.pop().stop();
});

const TO = "6282222222222";
const JID = "6282222222222@s.whatsapp.net";
const ME = "6281111111111:3@s.whatsapp.net";

function fakeSock() {
  const calls = { sendMessage: [], relayMessage: [], upload: [] };
  return {
    calls,
    ev: new EventEmitter(),
    authState: { creds: { registered: true, me: { id: ME } } },
    user: { id: ME, name: "Bot" },
    end() {},
    logout: async () => {},
    onWhatsApp: async (jid) => [{ exists: true, jid }],
    sendMessage: async (...a) => {
      calls.sendMessage.push(a);
      return { key: { id: `m${calls.sendMessage.length}` } };
    },
    relayMessage: async (jid, message, opts) => {
      calls.relayMessage.push([jid, message, opts]);
      return opts.messageId;
    },
    waUploadToServer: async (path, { mediaType }) => {
      calls.upload.push({ mediaType, size: readFileSync(path).length });
      return { mediaUrl: `https://mmg.whatsapp.net/${mediaType}`, directPath: `/v/t62/${mediaType}-${calls.upload.length}` };
    },
    sendPresenceUpdate: async () => {},
    presenceSubscribe: async () => {},
    readMessages: async () => {},
  };
}

async function client(options = {}) {
  const sock = fakeSock();
  const c = new AutoWA(`audiostk-${process.pid}-${++n}`, { logging: false, authStore: new MemoryAuthStore(), ...options });
  created.push(c);
  c.sock = sock;
  await c.setupWASocket(async () => {});
  sock.ev.emit("connection.update", { connection: "open" });
  await new Promise((r) => setImmediate(r));
  return { c, sock };
}

async function receive(message) {
  const { c, sock } = await client();
  const got = [];
  c.on("message", (m) => got.push(m));
  sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [{ key: { remoteJid: JID, fromMe: false, id: `i${++n}` }, message }],
  });
  await new Promise((r) => setImmediate(r));
  return { m: got[0], c, sock };
}

const STICKER = {
  url: "https://mmg.whatsapp.net/sticker",
  directPath: "/v/t62/sticker",
  mediaKey: Buffer.alloc(32, 1),
  mimetype: "image/webp",
  isAnimated: true,
  fileLength: 2048,
};
const AUDIO = {
  url: "https://mmg.whatsapp.net/audio",
  directPath: "/v/t62/audio",
  mediaKey: Buffer.alloc(32, 2),
  mimetype: "audio/ogg; codecs=opus",
  seconds: 4,
  fileLength: { toNumber: () => 9000 },
};

const nested = { audioStickerMessage: { message: { stickerMessage: { ...STICKER, audioMessage: AUDIO } } } };
const siblings = { audioStickerMessage: { message: { stickerMessage: STICKER, audioMessage: AUDIO } } };
const bare = { stickerMessage: { ...STICKER, audioMessage: AUDIO } };

const EXPECTED_AUDIO = { mimetype: "audio/ogg; codecs=opus", fileSize: 9000, seconds: 4 };

/** A mono 16-bit PCM WAV with a tone, `seconds` long. */
function makeWav(seconds = 1, rate = 8000) {
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 8000), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);

describe("audio stickers: helpers", () => {
  for (const [name, content] of Object.entries({ nested, siblings, bare })) {
    test(`unwrapAudioSticker / getStickerAudio: ${name}`, () => {
      const plain = unwrapAudioSticker(content);
      assert.equal(plain.audioStickerMessage, undefined);
      assert.equal(plain.audioMessage, undefined);
      assert.equal(plain.stickerMessage.mimetype, "image/webp");
      assert.equal(plain.stickerMessage.audioMessage.directPath, "/v/t62/audio");
      assert.equal(getStickerAudioMessage(content).directPath, "/v/t62/audio");
      assert.deepEqual(getStickerAudio({ message: content }), EXPECTED_AUDIO);
      // the sticker wins over its sound in mediaInfo
      assert.equal(getMediaInfo({ message: content }).type, "sticker");
      assert.equal(getMediaInfo({ message: content }).isAnimated, true);
    });
  }

  test("other messages are unchanged and have no sticker audio", () => {
    const sticker = { stickerMessage: STICKER };
    assert.equal(unwrapAudioSticker(sticker), sticker);
    const voice = { audioMessage: AUDIO };
    assert.equal(unwrapAudioSticker(voice), voice);
    assert.equal(getStickerAudio({ message: sticker }), null);
    assert.equal(getStickerAudio({ message: voice }), null);
    assert.equal(getStickerAudio({ message: { conversation: "x" } }), null);
    assert.equal(getStickerAudio({}), null);
    assert.equal(unwrapAudioSticker(null), null);
  });

  test("top-level fields next to the wrapper are kept", () => {
    const secret = Buffer.alloc(32, 7);
    const plain = unwrapAudioSticker({ ...nested, messageContextInfo: { messageSecret: secret } });
    assert.deepEqual(plain.messageContextInfo.messageSecret, secret);
  });

  test("a decoded protobuf audio sticker is recognised", () => {
    const bytes = proto.Message.encode(proto.Message.fromObject(nested)).finish();
    const decoded = proto.Message.decode(bytes);
    assert.equal(getStickerAudio({ message: decoded }).seconds, 4);
    assert.equal(unwrapAudioSticker(decoded).stickerMessage.isAnimated, true);
  });
});

describe("audio stickers: incoming", () => {
  for (const [name, content] of Object.entries({ nested, siblings, bare })) {
    test(`reads as a sticker with stickerAudio: ${name}`, async () => {
      const { m } = await receive(content);
      assert.equal(m.hasMedia, true);
      assert.equal(m.mediaType, "image"); // same as every sticker
      assert.equal(m.mediaInfo.type, "sticker");
      assert.equal(m.mediaInfo.mimetype, "image/webp");
      assert.equal(m.mediaInfo.isAnimated, true);
      assert.ok(m.message.stickerMessage);
      assert.equal(m.message.audioStickerMessage, undefined);
      assert.deepEqual(m.stickerAudio, EXPECTED_AUDIO);
      assert.equal(typeof m.downloadStickerAudio, "function");
    });
  }

  test("inside an ephemeral message", async () => {
    const { m } = await receive({ ephemeralMessage: { message: nested } });
    assert.equal(m.mediaInfo.type, "sticker");
    assert.deepEqual(m.stickerAudio, EXPECTED_AUDIO);
  });

  test("other messages: stickerAudio null, downloadStickerAudio throws", async () => {
    for (const message of [{ stickerMessage: STICKER }, { audioMessage: AUDIO }, { conversation: "hi" }]) {
      const { m } = await receive(message);
      assert.equal(m.stickerAudio, null);
      await assert.rejects(m.downloadStickerAudio({ asBuffer: true }), (e) => e instanceof AutoWAError && /no sticker audio/.test(e.message));
    }
  });

  test("downloadStickerAudio keeps downloadMedia's path check", async () => {
    const { m } = await receive(nested);
    await assert.rejects(m.downloadStickerAudio({ path: "../outside" }), /outside the working directory/);
  });

  test("quoted audio sticker", async () => {
    const { m } = await receive({
      extendedTextMessage: {
        text: "nice",
        contextInfo: { stanzaId: "q1", participant: JID, quotedMessage: nested },
      },
    });
    assert.equal(m.stickerAudio, null);
    const q = m.quotedMessage;
    assert.equal(q.hasMedia, true);
    assert.equal(q.mediaInfo.type, "sticker");
    assert.ok(q.message.stickerMessage);
    assert.deepEqual(q.stickerAudio, EXPECTED_AUDIO);
  });

  test("forward keeps the audioStickerMessage wrapper", async () => {
    const { m, sock } = await receive(nested);
    await m.forward(TO);
    const content = sock.calls.sendMessage.at(-1)[1];
    assert.ok(content.forward.message.audioStickerMessage);
  });
});

describe("audio stickers: sending (experimental)", () => {
  test("buildAudioStickerContent", () => {
    const content = buildAudioStickerContent(STICKER, AUDIO);
    assert.deepEqual(Object.keys(content), ["audioStickerMessage", "messageContextInfo"]);
    const inner = content.audioStickerMessage.message;
    assert.deepEqual(Object.keys(inner), ["stickerMessage"]);
    assert.equal(inner.stickerMessage.audioMessage.directPath, "/v/t62/audio");
    assert.equal(inner.stickerMessage.directPath, "/v/t62/sticker");
    assert.equal(content.messageContextInfo.messageSecret.length, 32);

    const secret = Buffer.alloc(32, 9);
    assert.equal(buildAudioStickerContent(STICKER, AUDIO, { messageSecret: secret }).messageContextInfo.messageSecret, secret);

    // survives protobuf encoding and is read back by the parser
    const decoded = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(content)).finish());
    assert.equal(decoded.audioStickerMessage.message.stickerMessage.audioMessage.mimetype, AUDIO.mimetype);
    assert.equal(getStickerAudio({ message: decoded }).seconds, 4);
  });

  test("buildAudioStickerMessage: quote and mentions on the inner sticker", () => {
    const quoted = { key: { remoteJid: JID, id: "Q1", fromMe: false }, message: { conversation: "hey" } };
    const msg = buildAudioStickerMessage(JID, STICKER, AUDIO, {
      userJid: ME,
      quoted,
      mentions: [JID],
      messageId: "ABC",
    });
    assert.equal(msg.key.id, "ABC");
    assert.equal(msg.key.remoteJid, JID);
    assert.equal(msg.key.fromMe, true);
    const sticker = msg.message.audioStickerMessage.message.stickerMessage;
    assert.equal(sticker.contextInfo.stanzaId, "Q1");
    assert.equal(sticker.contextInfo.quotedMessage.conversation, "hey");
    assert.deepEqual(sticker.contextInfo.mentionedJid, [JID]);
    assert.equal(sticker.audioMessage.directPath, "/v/t62/audio");
    assert.equal(msg.message.messageContextInfo.messageSecret.length, 32);
    assert.ok(!msg.message.stickerMessage);
    // encodable
    assert.ok(proto.Message.encode(msg.message).finish().length > 0);
  });

  test("makeStickerAudioBuffer: unreadable input -> null", async () => {
    assert.equal(await makeStickerAudioBuffer(null), null);
    assert.equal(await makeStickerAudioBuffer(Buffer.alloc(0)), null);
    assert.equal(await makeStickerAudioBuffer(join(tmpdir(), `missing-${Date.now()}.wav`)), null);
  });

  test("makeStickerAudioBuffer: WAV -> Ogg/Opus, capped", { skip: noFfmpeg }, async () => {
    const out = await makeStickerAudioBuffer(makeWav(3), { maxSeconds: 1 });
    assert.ok(Buffer.isBuffer(out));
    assert.equal(out.subarray(0, 4).toString("ascii"), "OggS");
    assert.ok(out.includes(Buffer.from("OpusHead")));
    const seconds = await getAudioDuration(out);
    assert.ok(seconds > 0.5 && seconds <= 1.1, `duration ${seconds}`);
    // no audio track
    assert.equal(await makeStickerAudioBuffer(Buffer.from("not media at all")), null);
  });

  test("makeStickerAudioBuffer: audio track of a video", { skip: noFfmpeg }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "audiostk-"));
    try {
      const video = join(dir, "clip.mp4");
      execFileSync(
        "ffmpeg",
        ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-f", "lavfi", "-i", "sine=frequency=440",
          "-t", "2", "-c:v", "mpeg4", "-c:a", "aac", "-shortest", video],
        { stdio: "ignore" }
      );
      const out = await makeStickerAudioBuffer(video);
      assert.ok(out && out.includes(Buffer.from("OpusHead")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sendSticker({ audio }) uploads both parts and relays an audioStickerMessage", { skip: noFfmpeg }, async () => {
    const { c, sock } = await client();
    const quoted = { key: { remoteJid: JID, id: "Q9", fromMe: false }, message: { conversation: "yo" } };
    const sent = await c.sendSticker({ to: TO, sticker: WEBP, audio: makeWav(1), answering: quoted });

    assert.equal(sock.calls.sendMessage.length, 0);
    assert.deepEqual(sock.calls.upload.map((u) => u.mediaType).sort(), ["audio", "sticker"]);
    assert.equal(sock.calls.relayMessage.length, 1);
    const [jid, message, opts] = sock.calls.relayMessage[0];
    assert.equal(jid, JID);
    assert.equal(opts.messageId, sent.key.id);
    const sticker = message.audioStickerMessage.message.stickerMessage;
    assert.equal(sticker.mimetype, "image/webp");
    assert.equal(sticker.directPath.startsWith("/v/t62/sticker"), true);
    assert.equal(sticker.mediaKey.length, 32);
    assert.equal(sticker.audioMessage.mimetype, STICKER_AUDIO_MIMETYPE);
    assert.equal(sticker.audioMessage.directPath.startsWith("/v/t62/audio"), true);
    assert.equal(sticker.audioMessage.mediaKey.length, 32);
    assert.equal(sticker.contextInfo.stanzaId, "Q9");
    assert.equal(message.messageContextInfo.messageSecret.length, 32);
    assert.equal(c.health().sent, 1);
    // kept for retries
    assert.ok(await c.sentMessages.get({ id: sent.key.id }));
  });

  test("sendSticker({ audio: true }) takes the sound from `media`", { skip: noFfmpeg }, async () => {
    const { c, sock } = await client();
    const dir = mkdtempSync(join(tmpdir(), "audiostk-"));
    try {
      const video = join(dir, "clip.mp4");
      execFileSync(
        "ffmpeg",
        ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-f", "lavfi", "-i", "sine=frequency=440",
          "-t", "1", "-c:v", "mpeg4", "-c:a", "aac", "-shortest", video],
        { stdio: "ignore" }
      );
      await c.sendSticker({ to: TO, media: video, audio: true });
      assert.equal(sock.calls.relayMessage.length, 1);
      const sticker = sock.calls.relayMessage[0][1].audioStickerMessage.message.stickerMessage;
      assert.ok(sticker.audioMessage);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unusable audio: failMsg by default, AutoWAError with mediaErrors: throw", async () => {
    let { c, sock } = await client();
    await c.sendSticker({ to: TO, sticker: WEBP, audio: Buffer.from("garbage"), failMsg: "nope" });
    assert.equal(sock.calls.relayMessage.length, 0);
    assert.equal(sock.calls.sendMessage.at(-1)[1].text, "nope");

    ({ c, sock } = await client({ mediaErrors: "throw" }));
    await assert.rejects(c.sendSticker({ to: TO, sticker: WEBP, audio: Buffer.from("garbage") }), AutoWAError);
    assert.equal(sock.calls.relayMessage.length, 0);
  });

  test("without audio the sticker payload is unchanged", async () => {
    const { c, sock } = await client();
    await c.sendSticker({ to: TO, sticker: WEBP });
    assert.deepEqual(sock.calls.sendMessage.at(-1)[1], { sticker: WEBP, mentions: undefined });
    assert.equal(sock.calls.relayMessage.length, 0);
  });
});
