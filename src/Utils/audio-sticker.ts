import { generateWAMessageFromContent, proto, WAMessage } from "@whiskeysockets/baileys";
import { randomBytes } from "crypto";
import type { IWAutoStickerAudio } from "../Types/index.js";

/**
 * Stickers with sound ("audio stickers").
 *
 * The protocol has `Message.audioStickerMessage` (a `FutureProofMessage` wrapper, `{ message }`)
 * and `StickerMessage.audioMessage`. Baileys 7.2.0 handles neither. The live structure has not
 * been observed yet, so every plausible shape is accepted:
 *
 * - `{ audioStickerMessage: { message: { stickerMessage: { ..., audioMessage } } } }`
 * - `{ audioStickerMessage: { message: { stickerMessage, audioMessage } } }` (siblings)
 * - `{ stickerMessage: { ..., audioMessage } }` (no wrapper)
 */

/** WhatsApp's voice note format, used for the audio part of a sticker we send. */
export const STICKER_AUDIO_MIMETYPE = "audio/ogg; codecs=opus";

/**
 * Longest audio put on a sticker we send, in seconds. WhatsApp publishes no limit for stickers
 * with sound; 10 s is its documented limit for animated stickers, so the same cap is used here.
 */
export const STICKER_AUDIO_MAX_SECONDS = 10;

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
 * `{ audioStickerMessage: { message: { stickerMessage: { ...sticker, audioMessage } } }, messageContextInfo }`.
 * A `messageSecret` is added like Baileys does for normal messages. Experimental: the shape is
 * the one the protocol defines, not one seen from a real client.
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
 * The full message (key, timestamp, content) of an audio sticker, ready for `sock.relayMessage`.
 * Quotes and mentions go on the inner sticker's `contextInfo` (Baileys would put them on the
 * wrapper, where they are lost). No network access.
 */
export function buildAudioStickerMessage(
  jid: string,
  sticker: proto.Message.IStickerMessage,
  audio: proto.Message.IAudioMessage,
  { userJid, quoted, mentions, messageId, messageContextInfo }: BuildAudioStickerMessageOptions
): WAMessage {
  const stickerMessage: proto.Message.IStickerMessage = { ...sticker };
  if (mentions?.length) stickerMessage.contextInfo = { ...stickerMessage.contextInfo, mentionedJid: mentions };

  // let Baileys build the quote on a plain sticker, then wrap the result
  const plain = generateWAMessageFromContent(jid, { stickerMessage }, { userJid, quoted, messageId });
  const content = buildAudioStickerContent(plain.message!.stickerMessage!, audio, messageContextInfo);
  plain.message = proto.Message.create(content);
  return plain;
}
