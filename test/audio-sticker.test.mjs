import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proto, getAudioDuration, getMediaKeys, encryptedStream, normalizeMessageContent } from "@whiskeysockets/baileys";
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
  wrapAudioSticker,
  makeAudioStickerPatch,
  toAudioStickerRelayContent,
  streamingSidecar,
  encryptMedia,
  audioStreamingSidecar,
  isAnimatedWebp,
  SoundStickerCache,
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
      const data = readFileSync(path);
      calls.upload.push({ mediaType, size: data.length, data });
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

/** Deliver `message` to an existing client; resolves to the parsed message. */
async function deliver(c, sock, message, id = `i${++n}`) {
  const got = [];
  const listener = (m) => got.push(m);
  c.on("message", listener);
  sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [{ key: { remoteJid: JID, fromMe: false, id }, message }],
  });
  await new Promise((r) => setImmediate(r));
  c.off("message", listener);
  return got.at(-1);
}

async function receive(message) {
  const { c, sock } = await client();
  const m = await deliver(c, sock, message);
  return { m, c, sock };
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

  test("forward sends the unwrapped sticker (mediatype sticker), the socket hook wraps it", async () => {
    const { m, sock } = await receive(nested);
    await m.forward(TO);
    const forwarded = sock.calls.sendMessage.at(-1)[1].forward.message;
    assert.equal(forwarded.audioStickerMessage, undefined);
    assert.equal(forwarded.stickerMessage.audioMessage.directPath, "/v/t62/audio");
    const wire = await makeAudioStickerPatch()(forwarded, [JID]);
    assert.equal(wire.audioStickerMessage.message.stickerMessage.audioMessage.directPath, "/v/t62/audio");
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
    // unwrapped form: the hook / toAudioStickerRelayContent wraps it for the wire
    assert.equal(msg.message.audioStickerMessage, null);
    const sticker = msg.message.stickerMessage;
    assert.equal(typeof sticker.stickerSentTs, "number");
    assert.equal(sticker.contextInfo.stanzaId, "Q1");
    assert.equal(sticker.contextInfo.quotedMessage.conversation, "hey");
    assert.deepEqual(sticker.contextInfo.mentionedJid, [JID]);
    assert.equal(sticker.audioMessage.directPath, "/v/t62/audio");
    assert.equal(msg.message.messageContextInfo.messageSecret.length, 32);
    assert.ok(wrapAudioSticker(msg.message).audioStickerMessage.message.stickerMessage.audioMessage);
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

    // relayed so that Baileys' getMediaType sees a sticker while the wrapper is encoded
    assert.ok(message.stickerMessage, "stickerMessage visible to getMediaType");
    assert.equal(Object.hasOwn(message, "stickerMessage"), false);
    // Baileys >= 7.2.1 unwraps audioStickerMessage itself: still a sticker carrying the sound
    assert.ok(normalizeMessageContent(message).stickerMessage.audioMessage);
    const wire = proto.Message.decode(proto.Message.encode(message).finish());
    assert.equal(wire.stickerMessage, null);
    assert.ok(wire.audioStickerMessage.message.stickerMessage.audioMessage);
    // the socket hook leaves it alone
    assert.equal(await makeAudioStickerPatch()(message, [JID]), message);

    // the audio part as WhatsApp wants it
    const audio = sticker.audioMessage;
    assert.equal(audio.mimetype, "audio/ogg; codecs=opus");
    assert.ok(Number.isInteger(audio.seconds) && audio.seconds >= 1, `seconds ${audio.seconds}`);
    assert.ok(!audio.ptt);
    assert.equal(Object.hasOwn(audio, "ptt"), false);
    assert.equal(sticker.isAnimated, false);
    assert.ok(Math.abs(Number(sticker.stickerSentTs) - Date.now()) < 60_000);

    // streamingSidecar matches the uploaded encrypted audio
    const uploaded = sock.calls.upload.find((u) => u.mediaType === "audio").data;
    assert.deepEqual(createHash("sha256").update(uploaded).digest(), Buffer.from(audio.fileEncSha256));
    const { iv, macKey } = await getMediaKeys(audio.mediaKey, "audio");
    assert.ok(audio.streamingSidecar?.length);
    assert.equal(audio.streamingSidecar.length, Math.ceil(uploaded.length / 65536) * 10);
    assert.deepEqual(Buffer.from(audio.streamingSidecar), streamingSidecar(macKey, iv, uploaded));

    // the returned message is the plain (unwrapped) form
    assert.ok(sent.message.stickerMessage.audioMessage);
    // kept for retries in the wire form
    const kept = await c.sentMessages.get({ id: sent.key.id });
    assert.ok(kept.audioStickerMessage);
    assert.ok(kept.stickerMessage);

    // a reply that quotes only the sticker gets its sound back (by id)
    const visual = { ...sent.message.stickerMessage, audioMessage: undefined };
    const reply = await deliver(c, sock, {
      extendedTextMessage: { text: "lol", contextInfo: { stanzaId: sent.key.id, participant: ME, quotedMessage: { stickerMessage: visual } } },
    });
    assert.equal(reply.quotedMessage.stickerAudio.mimetype, "audio/ogg; codecs=opus");
  });

  test("sendSticker({ audio }): an animated WebP is sent with isAnimated, audioMaxSeconds is capped at 10", { skip: noFfmpeg }, async () => {
    const { c, sock } = await client();
    const animated = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8X"), Buffer.from([10, 0, 0, 0, 0x12]), Buffer.alloc(32)]);
    assert.equal(isAnimatedWebp(animated), true);
    await c.sendSticker({ to: TO, sticker: animated, audio: makeWav(12), audioMaxSeconds: 60 });
    const sticker = sock.calls.relayMessage[0][1].stickerMessage;
    assert.equal(sticker.isAnimated, true);
    assert.ok(sticker.audioMessage.seconds <= 10, `seconds ${sticker.audioMessage.seconds}`);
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

// Reference vectors of whatsmeow's TestCalculateStreamingSidecarReferenceVectors
const sha256 = (b) => createHash("sha256").update(b).digest();
const SIDE_MAC_KEY = sha256("mac");
const SIDE_IV = sha256("iv").subarray(0, 16);
function sideBlob(size) {
  const parts = [];
  for (let i = 0, len = 0; len < size; i++, len += 32) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(i);
    parts.push(sha256(b));
  }
  return Buffer.concat(parts).subarray(0, size);
}
const SIDE_VECTORS = {
  26: "6d7bda0ec448b55517af16edce74a1ce2622759d089be6fda84bfc1b41de739d",
  65526: "143d9765e3eb1bc9fcb8f2ee5ffc1bc6b09c738b0801956501ed309d832caa1e",
  65536: "293d7606ea1cb4d108c0afb74754c2e1e418ab4a3dea623b374535c43fb68e09",
  65542: "e75f8e6867aadf2833eedb6ba6bca59f2af49c8db69957ccbb1a0f78bb117b58",
  131072: "0a7926741a8f1eb305d587ed128ffe07f138bed0e26bb999b40b006a8076c1ed",
  200010: "e5376c5cd504bdad62028bb5e61a2e5602cc3c3f6a2fd77f23ee6622b7337fc2",
};

describe("audio stickers: streamingSidecar", () => {
  for (const [size, expected] of Object.entries(SIDE_VECTORS)) {
    test(`reference vector, ${size} bytes`, () => {
      const sidecar = streamingSidecar(SIDE_MAC_KEY, SIDE_IV, sideBlob(Number(size)));
      assert.equal(sidecar.length, Math.ceil(Number(size) / 65536) * 10);
      assert.equal(sha256(sidecar).toString("hex"), expected);
    });
  }

  test("encryptMedia reproduces Baileys' upload; audioStreamingSidecar checks fileEncSha256", async () => {
    const plain = Buffer.concat([Buffer.from("OggS"), sideBlob(70000)]);
    const enc = await encryptedStream(plain, "audio");
    try {
      const uploaded = readFileSync(enc.encFilePath);
      const mine = await encryptMedia(plain, enc.mediaKey, "audio");
      assert.deepEqual(mine.blob, uploaded);
      assert.deepEqual(mine.fileEncSha256, Buffer.from(enc.fileEncSha256));

      const sidecar = await audioStreamingSidecar(plain, { mediaKey: enc.mediaKey, fileEncSha256: enc.fileEncSha256 });
      assert.deepEqual(sidecar, streamingSidecar(mine.macKey, mine.iv, uploaded));
      assert.equal(sidecar.length, 20);

      // other bytes than the upload, wrong hash, missing key: no sidecar
      assert.equal(await audioStreamingSidecar(Buffer.concat([plain, Buffer.from("x")]), { mediaKey: enc.mediaKey, fileEncSha256: enc.fileEncSha256 }), null);
      assert.equal(await audioStreamingSidecar(plain, { mediaKey: enc.mediaKey, fileEncSha256: Buffer.alloc(32) }), null);
      assert.equal(await audioStreamingSidecar(plain, { fileEncSha256: enc.fileEncSha256 }), null);
    } finally {
      rmSync(enc.encFilePath, { force: true });
    }
  });

  test("isAnimatedWebp", () => {
    assert.equal(isAnimatedWebp(WEBP), false);
    const vp8x = (flags) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8X"), Buffer.from([10, 0, 0, 0, flags]), Buffer.alloc(16)]);
    assert.equal(isAnimatedWebp(vp8x(0x02)), true);
    assert.equal(isAnimatedWebp(vp8x(0x08)), false); // EXIF only
    assert.equal(isAnimatedWebp(Buffer.from("nope")), false);
  });
});

describe("audio stickers: wire form (patchMessageBeforeSending)", () => {
  const secret = { messageSecret: Buffer.alloc(32, 3) };
  const unwrapped = () => ({ stickerMessage: { ...STICKER, audioMessage: AUDIO }, messageContextInfo: secret });

  test("wrapAudioSticker: only unwrapped stickers with sound", () => {
    const wrapped = wrapAudioSticker(unwrapped());
    assert.deepEqual(Object.keys(wrapped).sort(), ["audioStickerMessage", "messageContextInfo"]);
    assert.equal(wrapped.audioStickerMessage.message.stickerMessage.audioMessage, AUDIO);
    assert.equal(wrapped.messageContextInfo, secret);

    for (const content of [{ stickerMessage: STICKER }, { audioMessage: AUDIO }, { conversation: "x" }, nested, siblings]) {
      assert.equal(wrapAudioSticker(content), content);
    }
    assert.equal(wrapAudioSticker(null), null);
  });

  test("hook: wraps sound stickers, leaves others and wrapped ones untouched", async () => {
    const hook = makeAudioStickerPatch();
    const out = await hook(unwrapped(), [JID]);
    assert.ok(out.audioStickerMessage.message.stickerMessage.audioMessage);
    assert.equal(out.stickerMessage, undefined);

    for (const content of [{ stickerMessage: STICKER }, { conversation: "hi" }, nested, { imageMessage: { url: "x" } }]) {
      assert.equal(await hook(content, [JID]), content);
    }
    // a decoded protobuf (fields own, defaults on the prototype)
    const decoded = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(unwrapped())).finish());
    const wire = proto.Message.decode(proto.Message.encode(await hook(decoded)).finish());
    assert.ok(wire.audioStickerMessage.message.stickerMessage.audioMessage);
    assert.equal(wire.stickerMessage, null);
    assert.deepEqual(Buffer.from(wire.messageContextInfo.messageSecret), secret.messageSecret);
  });

  test("hook: the copy for own devices (deviceSentMessage) is wrapped too", async () => {
    const dsm = { deviceSentMessage: { destinationJid: JID, message: unwrapped() }, messageContextInfo: secret };
    const out = await makeAudioStickerPatch()(dsm, [ME]);
    assert.equal(out.deviceSentMessage.destinationJid, JID);
    assert.ok(out.deviceSentMessage.message.audioStickerMessage.message.stickerMessage.audioMessage);
  });

  test("hook: array-per-recipient form (both shapes) and a chained inner hook", async () => {
    const inner = async (msg, jids) => [
      { recipientJid: jids[0], ...msg },
      { recipientJid: jids[1], message: msg },
      { recipientJid: jids[2], conversation: "other" },
    ];
    const out = await makeAudioStickerPatch(inner)(unwrapped(), ["a@s.whatsapp.net", "b@s.whatsapp.net", "c@s.whatsapp.net"]);
    assert.equal(out[0].recipientJid, "a@s.whatsapp.net");
    assert.ok(out[0].audioStickerMessage.message.stickerMessage.audioMessage);
    assert.equal(out[0].stickerMessage, undefined);
    assert.equal(out[1].recipientJid, "b@s.whatsapp.net");
    assert.ok(out[1].message.audioStickerMessage.message.stickerMessage.audioMessage);
    assert.deepEqual(out[2], { recipientJid: "c@s.whatsapp.net", conversation: "other" });

    // a single-message inner hook
    const single = await makeAudioStickerPatch((m) => ({ ...m, extra: true }))(unwrapped(), [JID]);
    assert.equal(single.extra, true);
    assert.ok(single.audioStickerMessage);
  });

  test("toAudioStickerRelayContent: getMediaType sees a sticker, protobuf encodes the wrapper", () => {
    for (const source of [unwrapped(), { ...nested, messageContextInfo: secret }]) {
      const relay = toAudioStickerRelayContent(source);
      // what Baileys reads to set <enc mediatype> and the stanza type
      assert.ok(relay.stickerMessage.audioMessage);
      assert.ok(normalizeMessageContent(relay).stickerMessage.audioMessage);
      // what it encrypts
      assert.equal(Object.hasOwn(relay, "stickerMessage"), false);
      const bytes = proto.Message.encode(relay).finish();
      const expected = proto.Message.encode(wrapAudioSticker(unwrapped())).finish();
      assert.deepEqual(Buffer.from(bytes), Buffer.from(expected));
      // idempotent, and parsed back as a sticker with sound
      assert.equal(toAudioStickerRelayContent(relay), relay);
      assert.equal(getStickerAudioMessage(relay).directPath, "/v/t62/audio");
    }
    const plain = { stickerMessage: STICKER };
    assert.equal(toAudioStickerRelayContent(plain), plain);
    assert.equal(toAudioStickerRelayContent(undefined), undefined);
  });
});

describe("audio stickers: quoted (sound cache)", () => {
  const SHA = Buffer.alloc(32, 5);
  const soundSticker = { ...STICKER, fileSha256: SHA, audioMessage: AUDIO };
  const visual = { ...STICKER, fileSha256: SHA };
  const replyTo = (stanzaId, sticker = visual) => ({
    extendedTextMessage: { text: "haha", contextInfo: { stanzaId, participant: JID, quotedMessage: { stickerMessage: sticker } } },
  });

  test("SoundStickerCache: by id, by fileSha256, ids with another sticker ignored", () => {
    const cache = new SoundStickerCache();
    cache.remember("S1", { ...soundSticker, audioMessage: { ...AUDIO, contextInfo: { stanzaId: "x" } } });
    assert.equal(cache.lookup("S1", null).directPath, "/v/t62/audio");
    assert.equal(cache.lookup("S1", null).contextInfo, undefined);
    assert.equal(cache.lookup("other", SHA).directPath, "/v/t62/audio");
    assert.equal(cache.lookup(null, SHA.toString("base64")).directPath, "/v/t62/audio");
    assert.equal(cache.lookup("S1", Buffer.alloc(32, 6)), null);
    assert.equal(cache.lookup("nope", Buffer.alloc(32, 6)), null);
    // no sound: not kept
    cache.remember("S2", visual);
    assert.equal(cache.lookup("S2", null), null);
    assert.equal(cache.size, 2);
  });

  test("SoundStickerCache: expiry and eviction of the oldest", () => {
    const cache = new SoundStickerCache(2, 1000);
    cache.remember("old", { ...soundSticker, fileSha256: Buffer.alloc(32, 1) }, Date.now() - 2000);
    assert.equal(cache.lookup("old", null), null);
    assert.equal(cache.lookup(null, Buffer.alloc(32, 1)), null);

    const c2 = new SoundStickerCache(2);
    for (const i of [1, 2, 3]) c2.remember(`id${i}`, { ...soundSticker, fileSha256: Buffer.alloc(32, i) });
    assert.equal(c2.lookup("id1", null), null);
    assert.equal(c2.lookup(null, Buffer.alloc(32, 1)), null);
    assert.ok(c2.lookup("id2", null));
    assert.ok(c2.lookup(null, Buffer.alloc(32, 3)));
    assert.equal(c2.size, 4);
  });

  test("a reply to a seen sound sticker gets its sound back (by stanzaId, then fileSha256)", async () => {
    const { c, sock } = await client();
    const first = await deliver(c, sock, { audioStickerMessage: { message: { stickerMessage: soundSticker } } }, "S1");
    assert.ok(first.stickerAudio);

    const byId = await deliver(c, sock, replyTo("S1", { ...STICKER })); // no fileSha256 in the quote
    assert.deepEqual(byId.quotedMessage.stickerAudio, EXPECTED_AUDIO);
    assert.equal(byId.quotedMessage.message.stickerMessage.audioMessage.directPath, "/v/t62/audio");

    const bySha = await deliver(c, sock, replyTo("unknown-id"));
    assert.deepEqual(bySha.quotedMessage.stickerAudio, EXPECTED_AUDIO);
    assert.equal(typeof bySha.quotedMessage.downloadStickerAudio, "function");

    // forwarding the quoted sticker carries its sound
    await bySha.quotedMessage.forward(TO);
    assert.ok(sock.calls.sendMessage.at(-1)[1].forward.message.stickerMessage.audioMessage);

    // unknown sticker: stays a plain sticker
    const unknown = await deliver(c, sock, replyTo("S9", { ...STICKER, fileSha256: Buffer.alloc(32, 8) }));
    assert.equal(unknown.quotedMessage.stickerAudio, null);
    assert.equal(unknown.quotedMessage.mediaInfo.type, "sticker");
  });

  test("a quoted sound sticker that still carries its sound is remembered too; sessions don't share", async () => {
    const { c, sock } = await client();
    await deliver(c, sock, replyTo("Q7", soundSticker));
    const later = await deliver(c, sock, replyTo("Q7"));
    assert.ok(later.quotedMessage.stickerAudio);

    const other = await client();
    const elsewhere = await deliver(other.c, other.sock, replyTo("Q7"));
    assert.equal(elsewhere.quotedMessage.stickerAudio, null);
  });

  test("soundStickers.remember seeds the cache", async () => {
    const { c, sock } = await client();
    c.soundStickers.remember("SEED", soundSticker);
    const m = await deliver(c, sock, replyTo("SEED"));
    assert.ok(m.quotedMessage.stickerAudio);
  });
});
