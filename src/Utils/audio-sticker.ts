import { generateWAMessageFromContent, getMediaKeys, proto, WAMessage } from "@whiskeysockets/baileys";
import type { SocketConfig } from "@whiskeysockets/baileys";
import { createCipheriv, createHash, createHmac, randomBytes } from "crypto";
import type { IWAutoStickerAudio } from "../Types/index.js";

/**
 * Stickers with sound ("audio stickers").
 *
 * The protocol has `Message.audioStickerMessage` (field 134, a `FutureProofMessage` wrapper,
 * `{ message }`) and `StickerMessage.audioMessage`. Baileys 7.2.0 handles neither. What WhatsApp
 * sends is `{ audioStickerMessage: { message: { stickerMessage: { ..., audioMessage } } } }` (wire
 * dumps in Baileys issue #2932); the other shapes are still accepted when reading:
 *
 * - `{ audioStickerMessage: { message: { stickerMessage: { ..., audioMessage } } } }` (the real one)
 * - `{ audioStickerMessage: { message: { stickerMessage, audioMessage } } }` (siblings)
 * - `{ stickerMessage: { ..., audioMessage } }` (no wrapper: the "unwrapped" form used inside whatsauto.js)
 */

/** WhatsApp's voice note format, used for the audio part of a sticker we send. */
export const STICKER_AUDIO_MIMETYPE = "audio/ogg; codecs=opus";

/**
 * Longest audio put on a sticker we send, in seconds (also the upper bound of `audioMaxSeconds`).
 * WhatsApp publishes no limit for stickers with sound; people with working sends keep under ~10 s.
 */
export const STICKER_AUDIO_MAX_SECONDS = 10;

/** Largest audio put on a sticker we send, in bytes (~1 MB, reported to be WhatsApp's practical limit). */
export const STICKER_AUDIO_MAX_BYTES = 1024 * 1024;

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  // protobuf Long
  const n =
    typeof (value as { toNumber?: unknown }).toNumber === "function"
      ? (value as { toNumber: () => number }).toNumber()
      : Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Own fields of a message without one key (works for plain objects and protobuf instances). */
const without = (content: proto.IMessage, key: keyof proto.IMessage): proto.IMessage => {
  const copy: Record<string, unknown> = { ...content };
  delete copy[key];
  return copy as proto.IMessage;
};

/**
 * Turn an audio sticker, in any of the shapes above, into a plain sticker message:
 * `{ stickerMessage: { ..., audioMessage }, ...otherTopLevelFields }` (e.g. `messageContextInfo`
 * is kept). Any other content is returned unchanged (same object).
 */
export function unwrapAudioSticker<T extends proto.IMessage | null | undefined>(content: T): T {
  if (!content) return content;
  let result: proto.IMessage = content;

  const inner = content.audioStickerMessage?.message;
  if (inner) result = { ...without(content, "audioStickerMessage"), ...inner };

  const { stickerMessage, audioMessage } = result;
  if (stickerMessage && audioMessage) {
    result = {
      ...without(result, "audioMessage"),
      stickerMessage: stickerMessage.audioMessage ? stickerMessage : { ...stickerMessage, audioMessage },
    };
  }
  return result as T;
}

/** The audio part of an audio sticker (any shape), `null` for every other message. */
export function getStickerAudioMessage(
  content: proto.IMessage | null | undefined
): proto.Message.IAudioMessage | null {
  return unwrapAudioSticker(content)?.stickerMessage?.audioMessage ?? null;
}

/** `stickerAudio` of a parsed message: details of the sticker's sound, `null` without one. */
export function getStickerAudio(msg: Pick<WAMessage, "message"> | null | undefined): IWAutoStickerAudio | null {
  const audio = getStickerAudioMessage(msg?.message);
  if (!audio) return null;
  return {
    mimetype: typeof audio.mimetype === "string" ? audio.mimetype : "",
    fileSize: toNumber(audio.fileLength),
    seconds: toNumber(audio.seconds),
  };
}

/**
 * Content of an audio sticker to send, from an uploaded sticker and an uploaded audio:
 * `{ audioStickerMessage: { message: { stickerMessage: { ...sticker, audioMessage } } }, messageContextInfo }`,
 * the wire form (what WhatsApp sends). A `messageSecret` is added like Baileys does for normal
 * messages.
 */
export function buildAudioStickerContent(
  sticker: proto.Message.IStickerMessage,
  audio: proto.Message.IAudioMessage,
  messageContextInfo: proto.IMessageContextInfo = {}
): proto.IMessage {
  return {
    audioStickerMessage: {
      message: {
        stickerMessage: { ...sticker, audioMessage: { ...audio } },
      },
    },
    messageContextInfo: {
      ...messageContextInfo,
      messageSecret: messageContextInfo.messageSecret ?? randomBytes(32),
    },
  };
}

export interface BuildAudioStickerMessageOptions {
  /** The sender's own jid (for the quoted participant when quoting your own message). */
  userJid: string;
  quoted?: WAMessage;
  mentions?: string[];
  messageId?: string;
  messageContextInfo?: proto.IMessageContextInfo;
}

/**
 * The full message (key, timestamp, content) of an audio sticker, in the unwrapped form
 * `{ stickerMessage: { ..., audioMessage }, messageContextInfo }` (wrap it with `wrapAudioSticker`,
 * or relay `toAudioStickerRelayContent(message)`, or let the `makeAudioStickerPatch` hook do it).
 * Quotes and mentions go on the sticker's `contextInfo`; `stickerSentTs` is set when missing.
 * No network access.
 */
export function buildAudioStickerMessage(
  jid: string,
  sticker: proto.Message.IStickerMessage,
  audio: proto.Message.IAudioMessage,
  { userJid, quoted, mentions, messageId, messageContextInfo }: BuildAudioStickerMessageOptions
): WAMessage {
  const stickerMessage: proto.Message.IStickerMessage = { ...sticker, stickerSentTs: sticker.stickerSentTs ?? Date.now() };
  if (mentions?.length) stickerMessage.contextInfo = { ...stickerMessage.contextInfo, mentionedJid: mentions };

  // let Baileys build the quote on a plain sticker, then add the sound
  const plain = generateWAMessageFromContent(jid, { stickerMessage }, { userJid, quoted, messageId });
  const content = buildAudioStickerContent(plain.message!.stickerMessage!, audio, messageContextInfo);
  plain.message = proto.Message.create(unwrapAudioSticker(content));
  return plain;
}

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

/** `{ stickerMessage: { ..., audioMessage } }` without the 134 wrapper (own field, not inherited). */
const isUnwrappedAudioSticker = (content: proto.IMessage | null | undefined): boolean =>
  !!content &&
  typeof content === "object" &&
  !content.audioStickerMessage &&
  hasOwn(content, "stickerMessage") &&
  !!content.stickerMessage?.audioMessage;

/**
 * The wire form of a sticker with sound: `{ stickerMessage: { ..., audioMessage }, ...rest }` ->
 * `{ audioStickerMessage: { message: { stickerMessage } }, ...rest }` (top-level fields such as
 * `messageContextInfo` stay outside the wrapper). The same inside `deviceSentMessage.message` (the
 * copy for the sender's own devices). Any other content, including an already wrapped one, is
 * returned unchanged (same object).
 */
export function wrapAudioSticker<T extends proto.IMessage | null | undefined>(content: T): T {
  if (!content || typeof content !== "object") return content;
  const message: proto.IMessage = content;
  if (isUnwrappedAudioSticker(message)) {
    return {
      ...without(message, "stickerMessage"),
      audioStickerMessage: { message: { stickerMessage: message.stickerMessage } },
    } as T;
  }
  const dsm = message.deviceSentMessage;
  if (dsm?.message && isUnwrappedAudioSticker(dsm.message)) {
    return { ...message, deviceSentMessage: { ...dsm, message: wrapAudioSticker(dsm.message) } } as T;
  }
  return content;
}

type PatchMessageBeforeSending = SocketConfig["patchMessageBeforeSending"];
type PatchedMessage = Awaited<ReturnType<PatchMessageBeforeSending>>;

/** `wrapAudioSticker` over what a `patchMessageBeforeSending` hook returns (one message or one per recipient). */
function wrapPatched(patched: PatchedMessage): PatchedMessage {
  if (!Array.isArray(patched)) return wrapAudioSticker(patched as proto.IMessage) as PatchedMessage;
  return patched.map((item) => {
    // `{ recipientJid, ...message }` (declared) or `{ recipientJid, message }` (also accepted by Baileys)
    const legacy = (item as { message?: unknown }).message;
    if (legacy && typeof legacy === "object") {
      const wrapped = wrapAudioSticker(legacy as proto.IMessage);
      return wrapped === legacy ? item : { ...item, message: wrapped };
    }
    const { recipientJid, ...rest } = item;
    const wrapped = wrapAudioSticker(rest as proto.IMessage);
    return wrapped === rest ? item : { recipientJid, ...wrapped };
  }) as PatchedMessage;
}

/**
 * A `patchMessageBeforeSending` socket hook that sends stickers with sound in their wire form.
 *
 * Baileys 7.2.0 computes the stanza's `mediatype` and message `type` from the message given to
 * `relayMessage`, but encodes what this hook returns. So a sticker with sound is relayed unwrapped
 * (top-level `stickerMessage`: `<enc mediatype="sticker">`, type `media`, like WhatsApp does) and
 * wrapped into `audioStickerMessage` here. Only an unwrapped sticker that carries an
 * `audioMessage` is changed. `inner` (another hook) runs first; the array-per-recipient form is
 * supported.
 */
export function makeAudioStickerPatch(inner?: PatchMessageBeforeSending): PatchMessageBeforeSending {
  return async (msg, recipientJids) => wrapPatched(inner ? await inner(msg, recipientJids) : msg);
}

/**
 * The content to give `relayMessage` (or keep for retries) for a sticker with sound: its own
 * fields are the wire form (`audioStickerMessage`, what protobuf encodes), and it inherits a
 * `stickerMessage` view (not an own field, so it is never encoded) so that Baileys' `getMediaType`
 * / `getMessageType`, which read the original message, see a sticker. This matters where Baileys
 * encodes the original without calling `patchMessageBeforeSending`: a retry to one device
 * (`participant`), which also reads its own recent-message cache. Other content is returned unchanged.
 */
export function toAudioStickerRelayContent<T extends proto.IMessage | null | undefined>(content: T): T {
  if (!content || typeof content !== "object") return content;
  const message: proto.IMessage = content;
  // already a relay form
  if (hasOwn(message, "audioStickerMessage") && message.stickerMessage && !hasOwn(message, "stickerMessage")) return content;
  const plain = message.audioStickerMessage && hasOwn(message, "audioStickerMessage") ? unwrapAudioSticker(message) : message;
  if (!isUnwrappedAudioSticker(plain)) return content;
  const view = Object.create({ stickerMessage: plain.stickerMessage }) as proto.IMessage;
  return Object.assign(view, wrapAudioSticker(plain)) as T;
}

/** Size of one window of a streaming sidecar (plus the 16 bytes that precede it). */
const SIDECAR_CHUNK = 65536;
const MEDIA_MAC_LENGTH = 10;

/**
 * The `streamingSidecar` of an encrypted media upload (Baileys does not compute it): over
 * `stream = iv || blob` (blob = AES-256-CBC ciphertext || 10-byte file MAC, the uploaded bytes),
 * for every `start = 0, 65536, 131072, ... < blob.length`, the first 10 bytes of
 * `HMAC-SHA256(macKey, stream[start, start + 16 + 65536))`. Same algorithm as whatsmeow's
 * `calculateStreamingSidecar`.
 */
export function streamingSidecar(macKey: Uint8Array, iv: Uint8Array, blob: Uint8Array): Buffer {
  const stream = Buffer.concat([Buffer.from(iv), Buffer.from(blob)]);
  const parts: Buffer[] = [];
  for (let start = 0; start < blob.length; start += SIDECAR_CHUNK) {
    const window = stream.subarray(start, Math.min(start + 16 + SIDECAR_CHUNK, stream.length));
    parts.push(createHmac("sha256", macKey).update(window).digest().subarray(0, MEDIA_MAC_LENGTH));
  }
  return Buffer.concat(parts);
}

/**
 * Encrypt media like WhatsApp (and Baileys' `encryptedStream`) does, deterministically from the
 * plaintext and its media key: AES-256-CBC (PKCS#7) with the key expansion of `mediaType`, then
 * the 10-byte MAC `HMAC-SHA256(macKey, iv || ciphertext)`. Returns the uploaded bytes (`blob`),
 * their SHA-256 (`fileEncSha256`) and the keys needed for a sidecar.
 */
export async function encryptMedia(
  plaintext: Uint8Array,
  mediaKey: Uint8Array,
  mediaType: Parameters<typeof getMediaKeys>[1]
) {
  const keys = await getMediaKeys(mediaKey, mediaType);
  const iv = keys.iv!, cipherKey = keys.cipherKey!, macKey = keys.macKey!;
  const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const mac = createHmac("sha256", macKey).update(iv).update(ciphertext).digest().subarray(0, MEDIA_MAC_LENGTH);
  const blob = Buffer.concat([ciphertext, mac]);
  return { blob, fileEncSha256: createHash("sha256").update(blob).digest(), iv: Buffer.from(iv), macKey: Buffer.from(macKey) };
}

/**
 * The `streamingSidecar` of an uploaded audio: the upload is re-encrypted from `plaintext` and the
 * message's `mediaKey`, and used only when its SHA-256 equals the message's `fileEncSha256`
 * (`null` otherwise, or when the message has no key / hash).
 */
export async function audioStreamingSidecar(
  plaintext: Uint8Array,
  audioMessage: Pick<proto.Message.IAudioMessage, "mediaKey" | "fileEncSha256">
): Promise<Buffer | null> {
  const { mediaKey, fileEncSha256 } = audioMessage;
  if (!mediaKey?.length || !fileEncSha256?.length) return null;
  const enc = await encryptMedia(plaintext, mediaKey, "audio");
  if (!enc.fileEncSha256.equals(Buffer.from(fileEncSha256))) return null;
  return streamingSidecar(enc.macKey, enc.iv, enc.blob);
}

/** Whether a WebP is animated (VP8X header with the animation flag). */
export function isAnimatedWebp(webp: Uint8Array): boolean {
  const buf = Buffer.from(webp.buffer, webp.byteOffset, webp.byteLength);
  return (
    buf.length >= 21 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP" &&
    buf.toString("ascii", 12, 16) === "VP8X" &&
    (buf[20] & 0x02) !== 0
  );
}
