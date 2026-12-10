import { normalizeMessageContent, proto, WAMessage } from "@whiskeysockets/baileys";
import { IWAutoMediaInfo, IWAutoMessage, IWAutoPhoneToJid, WAutoMessageUpdated } from "../Types/index.js";
import { ValidationError } from "../Error/index.js";
import * as fs from "fs";
import path from "path";
import { CREDENTIALS } from "../Defaults/index.js";
import axios from "axios";
import mime from "mime";
import { fileTypeFromBuffer } from "file-type";
import { unwrapAudioSticker } from "./audio-sticker.js";

const unwrapMessage = (m: proto.IMessage | null | undefined): proto.IMessage | null | undefined => {
  // unwrap nested wrapper messages (ephemeral / viewOnce / documentWithCaption / audioSticker)
  for (let i = 0; i < 5 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ??
      m.viewOnceMessage?.message ??
      m.viewOnceMessageV2?.message ??
      m.documentWithCaptionMessage?.message ??
      m.audioStickerMessage?.message;
    if (!inner) break;
    m = inner;
  }
  // a sticker with its sound as a sibling reads as one sticker
  return unwrapAudioSticker(m);
};

/** MIME type of a video note (`ptvMessage`) that carries none. */
const VIDEO_NOTE_MIMETYPE = "video/mp4";

export const getMediaMimeType = (msg: IWAutoMessage): string => {
  const message = unwrapMessage(msg?.message);
  if (!message) return "";

  const { imageMessage, stickerMessage, videoMessage, ptvMessage, documentMessage, audioMessage } = message;

  return to.string(
    imageMessage?.mimetype ??
      stickerMessage?.mimetype ??
      audioMessage?.mimetype ??
      videoMessage?.mimetype ??
      // a video note (round "instant video") is an MP4 even when it names no type
      (ptvMessage ? ptvMessage.mimetype || VIDEO_NOTE_MIMETYPE : undefined) ??
      documentMessage?.mimetype
  );
};

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  // protobuf Long
  const n = typeof (value as { toNumber?: unknown }).toNumber === "function"
    ? (value as { toNumber: () => number }).toNumber()
    : Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * Details of the media in a message (kind, MIME type, document file name, size, duration,
 * dimensions, voice note / video note / GIF / animated sticker flags), `null` when it carries no media.
 * A video note (`ptvMessage`) reads as a `"video"` with `ptv: true`.
 */
export const getMediaInfo = (msg: Pick<WAMessage, "message"> | null | undefined): IWAutoMediaInfo | null => {
  const message = unwrapMessage(msg?.message);
  if (!message) return null;

  const { imageMessage, videoMessage, ptvMessage, audioMessage, documentMessage, stickerMessage } = message;
  const found =
    (imageMessage && (["image", imageMessage] as const)) ||
    (videoMessage && (["video", videoMessage] as const)) ||
    (ptvMessage && (["video", ptvMessage] as const)) ||
    (audioMessage && (["audio", audioMessage] as const)) ||
    (documentMessage && (["document", documentMessage] as const)) ||
    (stickerMessage && (["sticker", stickerMessage] as const)) ||
    null;
  if (!found) return null;

  const [type, media] = found;
  const m = media as Partial<
    proto.Message.IImageMessage &
      proto.Message.IVideoMessage &
      proto.Message.IAudioMessage &
      proto.Message.IDocumentMessage &
      proto.Message.IStickerMessage
  >;
  const ptv = !!ptvMessage && media === ptvMessage;
  return {
    type,
    mimetype: ptv ? m.mimetype || VIDEO_NOTE_MIMETYPE : to.string(m.mimetype),
    fileName: type === "document" && typeof m.fileName === "string" && m.fileName ? m.fileName : null,
    fileSize: toNumber(m.fileLength),
    seconds: toNumber(m.seconds),
    width: toNumber(m.width),
    height: toNumber(m.height),
    ptt: type === "audio" && m.ptt === true,
    gifPlayback: type === "video" && !ptv && m.gifPlayback === true,
    ptv,
    isAnimated: type === "sticker" && m.isAnimated === true,
  };
};

/** MIME types WhatsApp plays as an audio message, keyed by what detection may report. */
const AUDIO_MIMETYPES: Record<string, string> = {
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/mp4": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "video/mp4": "audio/mp4",
  "audio/aac": "audio/aac",
  "audio/x-aac": "audio/aac",
  "audio/amr": "audio/amr",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/webm": "audio/webm",
  "audio/flac": "audio/flac",
  "audio/x-flac": "audio/flac",
};

/**
 * MIME type for an audio send without an explicit `mimetype`: detected from the buffer, or from
 * the extension of a file path / URL path. `undefined` for Ogg (and anything unknown), so Baileys
 * keeps its default `audio/ogg; codecs=opus`.
 */
export const detectAudioMimetype = async (media: string | Buffer): Promise<string | undefined> => {
  let detected: string | null | undefined;
  try {
    if (Buffer.isBuffer(media)) {
      detected = (await fileTypeFromBuffer(media))?.mime;
    } else if (typeof media === "string") {
      let pathname = media;
      if (/^https?:\/\//i.test(media)) {
        try {
          pathname = new URL(media).pathname;
        } catch {
          // keep the raw string
        }
      }
      detected = mime.getType(pathname);
    }
  } catch {
    return undefined;
  }
  return detected ? AUDIO_MIMETYPES[detected.toLowerCase()] : undefined;
};

export const parseMessageStatusCodeToReadable = (
  code: proto.WebMessageInfo.Status
): Exclude<WAutoMessageUpdated["messageStatus"], "unknown"> => {
  switch (code) {
    case proto.WebMessageInfo.Status.PENDING:
      return "pending";
    case proto.WebMessageInfo.Status.SERVER_ACK:
      return "server";
    case proto.WebMessageInfo.Status.DELIVERY_ACK:
      return "delivered";
    case proto.WebMessageInfo.Status.READ:
      return "read";
    case proto.WebMessageInfo.Status.PLAYED:
      return "played";
    default:
      return "error";
  }
};

let defaultCountryCode = "62";

/** Country code for numbers written with a leading 0 ("0812..." -> "62812..."). Default "62". */
export const setDefaultCountryCode = (code: string) => {
  const digits = String(code).replace(/\D/g, "");
  if (!digits) throw new ValidationError("Country code must contain digits, e.g. \"62\"");
  defaultCountryCode = digits;
};

export const getDefaultCountryCode = () => defaultCountryCode;

export const phoneToJid = ({
  from,
  isGroup = false,
  reverse = false,
  countryCode,
}: IWAutoPhoneToJid): string => {
  if (!from) throw new ValidationError('"from" parameter is required!');
  const number = from.toString();
  if (number.includes("@broadcast")) return number;
  if (number.endsWith("@newsletter")) return number;

  // keep jids on other servers (hosted, hosted.lid, bot, ...) unchanged
  const server = number.includes("@") ? number.split("@")[1] : "";
  if (server && !["s.whatsapp.net", "c.us", "g.us", "lid"].includes(server)) return number;

  // local part without domain and device suffix (e.g. "123:4@lid" -> "123")
  const user = number.split("@")[0].replace(/:\d+$/, "");

  if (number.endsWith("@lid")) {
    const lid = user.replace(/\D/g, "");
    return reverse ? lid : lid + "@lid";
  }

  if (isGroup || number.endsWith("@g.us")) {
    // keep "-" for old-style group ids like "6281234-1600000000@g.us"
    const groupId = user.replace(/[^\d-]/g, "");
    return reverse ? groupId : groupId + "@g.us";
  }

  let formatted = user.replace(/\D/g, "");
  // a local number ("0812...", "(0812) ..."): replace the trunk 0 with the country code
  if (!number.includes("@") && /^[\s(]*0/.test(user) && !/^[\s(]*00/.test(user)) {
    formatted = (countryCode ? countryCode.replace(/\D/g, "") : defaultCountryCode) + formatted.slice(1);
  } else if (!number.includes("@") && /^[\s(]*00/.test(user)) {
    // international prefix "00": "0062812..." -> "62812..."
    formatted = formatted.slice(2);
  }
  return reverse ? formatted : formatted + "@s.whatsapp.net";
};

export const createDelay = async (duration: number = 1000) => {
  return await new Promise((resolve) =>
    setTimeout(() => {
      resolve(true);
    }, duration)
  );
};

export const is = {
  array: (array: any): boolean => {
    return typeof array === "object" && array != null && array.length > 0;
  },
  undefined: (elem: any): boolean => {
    return typeof elem === "undefined";
  },
  file: (file: any): boolean => {
    return typeof File !== "undefined" && file instanceof File;
  },
  object: (object: any): boolean => {
    return typeof object === "object" && object != null && Object.keys(object).length > 0;
  },
  string: (str: any): boolean => {
    return typeof str === "string";
  },
};

export const to = {
  string: (str: any): string => {
    if (typeof str === "string") return str;
    return "";
  },
  undefined: (str: any, defaultValue: any = undefined): string | number | undefined => {
    if ((typeof str === "string" || typeof str === "number") && str !== "") return str;
    return defaultValue;
  },
};

export const isSessionExist = function (sessionId: string) {
  if (
    fs.existsSync(path.resolve(CREDENTIALS.DIR_NAME)) &&
    fs.existsSync(path.resolve(CREDENTIALS.DIR_NAME, sessionId + CREDENTIALS.PREFIX)) &&
    fs.readdirSync(path.resolve(CREDENTIALS.DIR_NAME, sessionId + CREDENTIALS.PREFIX)).length
  ) {
    return true;
  }
  return false;
};

export const setCredentialsDir = (dirname: string) => {
  if (typeof dirname !== "string") {
    throw new ValidationError("Parameter dirname must be a string!");
  } else if (dirname === "") {
    throw new ValidationError("Parameter dirname must not be empty!");
  }
  CREDENTIALS.DIR_NAME = dirname;
};

/**
 * Download a URL into a Buffer. Resolves to `null` if the request fails.
 */
export const getBuffer = async (url: string): Promise<Buffer | null> => {
  try {
    const response = await axios.get(url, {
      responseType: "arraybuffer",
    });

    return Buffer.from(response.data);
  } catch {
    return null;
  }
};

export function getRandomFromArrays<T extends unknown[][]>(
  ...arrays: T
): {
  [K in keyof T]: T[K] extends (infer U)[] ? U : never;
} {
  return arrays.map((arr) => {
    const randomIndex = Math.floor(Math.random() * arr.length);
    return arr[randomIndex];
  }) as any;
}

export function getContextInfo(msg: WAMessage): proto.IContextInfo | null {
  const m = unwrapMessage(msg?.message);
  if (!m) return null;

  // pick the first content key that carries a contextInfo
  // (the first key may be e.g. "messageContextInfo")
  for (const value of Object.values(m)) {
    if (value && typeof value === "object" && "contextInfo" in value && value.contextInfo) {
      return value.contextInfo as proto.IContextInfo;
    }
  }
  return null;
}

/** Not a real media host: some messages carry a `url` on it, but their `directPath` is valid. */
const PLACEHOLDER_MEDIA_HOST = "a.whatsapp.net";

/**
 * Baileys rc14 rebuilds a download URL from the message's `url` host and `directPath`; a `url` on
 * `a.whatsapp.net` doesn't resolve (ENOTFOUND). Without that `url` the default media host is
 * used (backport of Baileys master #2900). Other messages are returned unchanged.
 */
export function withoutPlaceholderMediaUrl<T extends { message?: Record<string, any> | null }>(msg: T): T {
  const content = msg.message;
  if (!content) return msg;
  for (const [key, value] of Object.entries(content)) {
    if (!value || typeof value !== "object" || typeof value.url !== "string") continue;
    let host = "";
    try {
      host = new URL(value.url).host;
    } catch {
      continue;
    }
    if (host === PLACEHOLDER_MEDIA_HOST && value.directPath) {
      return { ...msg, message: { ...content, [key]: { ...value, url: undefined } } };
    }
  }
  return msg;
}

/**
 * The message to hand to Baileys' `forward` for a video note: just its `ptvMessage` (and no
 * `messageContextInfo`). Baileys marks the first field of the re-encoded message as forwarded,
 * and `messageContextInfo` (field 35) comes before `ptvMessage` (field 66): the video note would
 * keep the original `contextInfo` (quote, mentions) and lose the "Forwarded" label. It stays a
 * `ptvMessage`, so the recipient gets a video note. Other messages are returned unchanged.
 */
export function forwardableVideoNote<T extends Pick<WAMessage, "message">>(msg: T): T {
  const content = normalizeMessageContent(msg?.message);
  const ptvMessage = content?.ptvMessage;
  if (!ptvMessage) return msg;
  return { ...msg, message: { ptvMessage } };
}
