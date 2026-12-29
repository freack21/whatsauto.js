import type { AuthStore } from "../Utils/auth-state.js";
import type { SendQueueOptions } from "../Utils/send-queue.js";
import {
  GroupMetadata,
  GroupParticipant,
  ParticipantAction,
  WAMessage,
  WAMessageKey,
  WAMessageUpdate,
  proto,
} from "@whiskeysockets/baileys";

export interface IWAutoSendMessage {
  to: string | number;
  text?: string;
  isGroup?: boolean;
  answering?: WAMessage;
  mentions?: string[];
}

export interface IWAutoForwardMessage {
  to: string | number;
  msg: WAMessage;
  isGroup?: boolean;
  mentions?: string[];
}

export interface IWAutoPhoneToJid {
  from: string | number;
  isGroup?: boolean;
  reverse?: boolean;
  /** For numbers with a leading 0. Default: `setDefaultCountryCode` ("62"). */
  countryCode?: string;
}

export interface IWAutoSendMedia extends IWAutoSendMessage {
  /**
   * Media you want to send: a Buffer, an http(s) URL or a local file path
   */
  media: string | Buffer;
  sticker?: Buffer;
  /**
   * MIME type of `media`, passed to WhatsApp as is (e.g. `"image/webp"`, `"video/quicktime"`,
   * `"audio/mpeg"`). Omitted: Baileys' default for the kind (`image/jpeg`, `video/mp4`,
   * `audio/ogg; codecs=opus`), except that `sendAudio` detects MP3 / M4A / AAC / WAV / ... from
   * the buffer or the file extension. Nothing is transcoded.
   */
  mimetype?: string;
  /** `sendAudio`: send as a voice note (same as `ptt`). Default `false`. */
  voiceNote?: boolean;
  /** `sendAudio`: send as a voice note (same as `voiceNote`). Default `false`. */
  ptt?: boolean;
  /** `sendVideo`: play the video as a looping GIF (no sound). Default `false`. */
  gifPlayback?: boolean;
  /**
   * `sendVideo`: send as a video note, the round "instant video" recorded by holding the camera
   * button (same as `videoNote`; Baileys' `ptv`). Default `false`. WhatsApp shows no caption on a
   * video note, so `text` is dropped, and `gifPlayback` is ignored. WhatsApp expects a square MP4
   * (H.264 / AAC, e.g. 480x480 or smaller) of up to 60 seconds; nothing is transcoded or cropped,
   * other videos are shown cropped to a circle. To a channel (`@newsletter`) Baileys uploads it
   * through its channel video note path (`ptvMessage` as well).
   */
  ptv?: boolean;
  /** `sendVideo`: send as a video note (same as `ptv`). Default `false`. */
  videoNote?: boolean;
  failMsg?: string;
}

export interface IWAutoSendDocument extends IWAutoSendMedia {
  /**
   * File name the recipient sees, e.g. `"report.pdf"`. Its extension gives the MIME type when
   * `mimetype` is not set. One of `fileName` / `filename` is required.
   */
  fileName?: string;
  /** Same as `fileName` (the original option name). */
  filename?: string;
}

export interface IWAutoSendSticker extends IWAutoSendMessage {
  /**
   * media you want to be sticker
   */
  media?: Buffer | string;
  /**
   * Sticker you want to send, sent as is: a WebP Buffer, or an http(s) URL / local path of a
   * WebP file
   */
  sticker?: Buffer | string | null;
  /** MIME type of `sticker`. Default `image/webp`. */
  mimetype?: string;
  /**
   * Send a sticker with sound: the audio of an audio or video file (Buffer,
   * http(s) URL or local path), or `true` to take it from `media`. It is converted to Ogg/Opus
   * with ffmpeg and cut to `audioMaxSeconds`; a sound over 1 MB is refused. Plays on Android
   * and iPhone (verified since 2.6.1).
   */
  audio?: Buffer | string | true;
  /** Longest audio kept for `audio`, in seconds. Default and maximum 10. */
  audioMaxSeconds?: number;
  hasMedia?: boolean;
  failMsg?: string;
}

export interface IWAutoSendTyping extends IWAutoSendMessage {
  /**
   * callback function for action to take
   */
  callback: () => Promise<void>;
}

export interface IWAutoDownloadMedia {
  /**
   * path of your downloaded media
   */
  path?: string;
  /**
   * return this function as buffer
   */
  asBuffer?: boolean;
}

export interface IRepliable {
  /**
   * reply this message with text
   */
  replyWithText: (text: string, opts?: Partial<IWAutoSendMessage>) => Promise<WAMessage | undefined>;

  /**
   * reply this message with Audio
   */
  replyWithAudio: (media: string | Buffer, data?: Partial<IWAutoSendMedia>) => Promise<WAMessage | undefined>;

  /**
   * reply this message with Video
   */
  replyWithVideo: (media: string | Buffer, data?: Partial<IWAutoSendMedia>) => Promise<WAMessage | undefined>;

  /**
   * reply this message with Image
   */
  replyWithImage: (media: string | Buffer, data?: Partial<IWAutoSendMedia>) => Promise<WAMessage | undefined>;

  /**
   * reply this message with Sticker
   */
  replyWithSticker: (
    sticker: Buffer | string | null,
    data?: Partial<IWAutoSendSticker & IStickerOptions>
  ) => Promise<WAMessage | undefined>;

  /**
   * reply this message with Typing
   */
  replyWithTyping: (callback: () => Promise<void>) => Promise<void>;

  /**
   * reply this message with Recording
   */
  replyWithRecording: (callback: () => Promise<void>) => Promise<void>;
}

export interface IWAutoMessage extends WAMessage, IRepliable {
  /**
   * This Message ID
   */
  key: WAMessageKey;

  /**
   * Your Session ID
   */
  sessionId: string;

  /**
   * Message author Jid
   */
  author: string;

  /**
   * Is this message have media?
   */
  hasMedia: boolean;

  /**
   * Media type of this message
   */
  mediaType: string;

  /**
   * Details of the media in this message (document file name, MIME type, size, voice note,
   * video note, GIF / animated sticker flags), `null` when it has none
   */
  mediaInfo: IWAutoMediaInfo | null;

  /**
   * Text of this message
   */
  text: string;

  /**
   * is this message a story?
   */
  isStory: boolean;

  /**
   * is this message from a group?
   */
  isGroup: boolean;

  /**
   * is this message a reaction?
   */
  isReaction: boolean;

  /**
   * Quoted message by this message
   */
  quotedMessage?: IWAutoMessage | null;

  /**
   * @param path save media location path without extension
   * @example "my_media"
   */
  downloadMedia: (opts?: IWAutoDownloadMedia) => Promise<string | Buffer | null>;

  /**
   * Sound of a sticker with sound ("audio sticker"), `null` for every other message. The message
   * itself reads as a normal sticker (`mediaInfo.type` `"sticker"`, `downloadMedia()` gives the WebP).
   * On `quotedMessage` it comes from `client.soundStickers` (WhatsApp quotes only the sticker), so it
   * is `null` for a sticker with sound the running session hasn't seen within 24 h.
   */
  stickerAudio: IWAutoStickerAudio | null;

  /**
   * Download and decrypt the sound of an audio sticker, like `downloadMedia` (`asBuffer`, or saved
   * as `<path>.<ext>` in the working directory, default `"my_sticker_audio"`). Throws an
   * `AutoWAError` when the message has no sticker audio.
   */
  downloadStickerAudio: (opts?: IWAutoDownloadMedia) => Promise<string | Buffer | null>;

  /**
   * react this message
   */
  react: (reaction: string) => Promise<WAMessage | undefined>;

  /**
   * read this message
   */
  read: () => Promise<void>;

  /**
   * convert this message to sticker
   * @returns [sticker: Buffer, hasMedia: boolean]
   */
  toSticker: (props?: Omit<IStickerOptions, "media">) => Promise<[Buffer | null, boolean]>;

  /**
   * forward this message
   */
  forward: (
    to: string | number,
    props?: Partial<IWAutoForwardMessage>
  ) => Promise<proto.IWebMessageInfo | undefined>;

  /**
   * Message sender Jid
   */
  from: string;

  /**
   * Message sender Jid
   */
  receiver: string;
}

export interface IWAutoMediaInfo {
  /** The WhatsApp message kind (a sticker is `"sticker"` here, while `mediaType` says `"image"`) */
  type: "image" | "video" | "audio" | "document" | "sticker";
  /** MIME type as sent, e.g. `"application/pdf"`, `"audio/ogg; codecs=opus"` */
  mimetype: string;
  /** Document file name as sent (`null` for other kinds or when missing) */
  fileName: string | null;
  /** Size in bytes */
  fileSize: number | null;
  /** Duration of audio / video, in seconds */
  seconds: number | null;
  width: number | null;
  height: number | null;
  /** Audio sent as a voice note */
  ptt: boolean;
  /** Video sent as a GIF */
  gifPlayback: boolean;
  /** Video sent as a video note (round "instant video", `ptvMessage` on the wire); `type` is `"video"` */
  ptv: boolean;
  /** Animated sticker */
  isAnimated: boolean;
}

/** The sound of a sticker with sound (`IWAutoMessage.stickerAudio`). */
export interface IWAutoStickerAudio {
  /** MIME type as sent (usually `"audio/ogg; codecs=opus"`), `""` when missing */
  mimetype: string;
  /** Size in bytes */
  fileSize: number | null;
  /** Duration in seconds */
  seconds: number | null;
}

export type WAutoMessageUpdated = WAMessageUpdate & {
  /**
   * Your Session ID
   */
  sessionId: string;
  /**
   * Message Updated Status
   */
  messageStatus: "error" | "pending" | "server" | "delivered" | "read" | "played" | "unknown";
};

export interface IWAutoSessionConfig {
  /**
   * Print logs into Terminal
   */
  logging?: boolean;
  /**
   * Print QR Code into Terminal
   */
  printQR?: boolean;
  /**
   * Phone number for session with pairing code
   */
  phoneNumber?: string;
  /**
   * Keep the session alive (default `true`): after a logout the old credentials are removed
   * and a new QR code / pairing code is generated, and when reconnect retries run out the
   * client tries again after a pause. `destroy()` and a replaced connection still stop it.
   */
  autoRestart?: boolean;
  /**
   * Where credentials and encryption keys are kept. Default: `FileAuthStore` (one folder per
   * session in the credentials dir). Use a database-backed store to move a session between hosts
   * without a new login.
   */
  authStore?: AuthStore;
  /**
   * Country code for numbers written with a leading 0 ("0812..." -> "62812..."). Default: the
   * global one (`setDefaultCountryCode`, "62").
   */
  defaultCountryCode?: string;
  /** Pace the sends of this session (one at a time, random pause, per-minute cap). Default: off. */
  sendQueue?: SendQueueOptions;
  /** Show "typing..." before a text, for a time proportional to its length. Default `false`. */
  humanize?: boolean;
  /**
   * When an image/video/audio/document/sticker can't be sent: `"reply"` (default, as before) sends
   * the `failMsg` text instead; `"throw"` throws an `AutoWAError` (`MEDIA_FETCH_FAILED`, ...).
   */
  mediaErrors?: "reply" | "throw";
  /** Emit `heartbeat` with `health()` this often while connected (ms). Default 60000, 0 = off. */
  heartbeatMs?: number;
  /**
   * Ask for the full chat history when the number is linked (default `false`: only the recent history
   * WhatsApp sends to every new device). Baileys then also processes `FULL` history syncs, and a new link
   * shows as a desktop app ("Desktop" browser), the kind of device the phone sends its full history to.
   * The history arrives through Baileys' `messaging-history.set` on `client.sock`. A session linked
   * before keeps its browser; link it again to change it.
   */
  syncFullHistory?: boolean;
  /** How long a number checked with WhatsApp stays known to exist (ms). Default 24h. */
  receiverCacheTtlMs?: number;
  /**
   * A pino-compatible logger. When set, whatsauto.js logs through it (with `{ session }`) instead of
   * the console, and Baileys' own warnings go to a child of it.
   */
  logger?: ExternalLogger;
}

/** The part of a pino logger whatsauto.js uses. */
export interface ExternalLogger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child?(bindings: Record<string, unknown>, options?: { level?: string }): any;
}

export type SessionState = "idle" | "connecting" | "qr" | "connected" | "logged-out" | "stopped";

/** `client.health()`: connection state and counters for dashboards. */
export interface IWAutoHealth {
  sessionId: string;
  state: SessionState;
  connected: boolean;
  me: IWAutoMe | null;
  startedAt: number;
  connectedAt: number | null;
  uptimeMs: number;
  sent: number;
  failed: number;
  received: number;
  queued: number;
}

/** The logged-in account. */
export interface IWAutoMe {
  /** Phone-number jid, e.g. "6281234567890@s.whatsapp.net". */
  jid: string;
  lid?: string;
  name?: string;
}

export interface IStickerOptions {
  media: string | Buffer | null;
  pack?: string;
  author?: string;
}

export interface IGroupMemberUpdate extends IRepliable {
  sessionId: string;

  /**
   * group Jid
   */
  id: string;
  author: string;
  participants: GroupParticipant[];
  action: ParticipantAction;
}

export interface IWAutoGroupMemberActionOptions {
  participants: string[];
  to: string;
}

export interface IWAutoDeleteMessage extends IWAutoMessage {
  deletedMessage: IWAutoMessage;
}

export type IWAutoGroupInfo = GroupMetadata;

export interface IWAutoGroupOptions {
  /**
   * Skip the cache and ask WhatsApp again (groups are cached for a few minutes and the cache
   * is dropped whenever a group event arrives).
   */
  refresh?: boolean;
}

/** A group member, normalized so it can be compared however WhatsApp addresses it. */
export interface IWAutoGroupParticipant {
  /** The id WhatsApp uses for this member in this group (a `@lid` or a phone-number jid). */
  id: string;
  /** Phone-number jid (`<number>@s.whatsapp.net`) when it is known, otherwise the same as `id`. */
  jid: string;
  lid?: string;
  phoneNumber?: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
}

/** The person who caused a group event (who added, removed, promoted or demoted someone). */
export interface IWAutoGroupActor {
  id: string;
  /** Phone-number jid when it is known, otherwise the same as `id`. */
  jid: string;
}

export interface IWAutoGroupMemberEvent extends IRepliable {
  sessionId: string;
  /** Group jid. */
  groupId: string;
  action: "add" | "remove" | "promote" | "demote";
  /**
   * Only for `remove`: `"left"` when the member left on their own, `"removed"` when an
   * admin removed them.
   */
  reason?: "left" | "removed";
  /**
   * The members the event is about. For `add` and `remove` the bot itself is never listed
   * (see `group-joined` / `group-left`); for `promote` and `demote` it can be.
   */
  participants: IWAutoGroupParticipant[];
  /** Who did it (the member itself when `reason` is `"left"`), `null` when unknown. */
  author: IWAutoGroupActor | null;
  /** The group right after the change (members already updated), `null` if it could not be fetched. */
  group: IWAutoGroupInfo | null;
}

/** The bot was added to a group (or a new group was created with the bot in it). */
export interface IWAutoGroupJoinedEvent extends IRepliable {
  sessionId: string;
  groupId: string;
  reason: "added" | "created";
  /** Who added the bot (or created the group), `null` when unknown. */
  addedBy: IWAutoGroupActor | null;
  group: IWAutoGroupInfo | null;
}

/** The bot is no longer in a group: it left or was removed. */
export interface IWAutoGroupLeftEvent {
  sessionId: string;
  groupId: string;
  reason: "left" | "removed";
  /** Who removed the bot, `null` when unknown. */
  removedBy: IWAutoGroupActor | null;
  /** Last known group info from the cache, `null` if the group was never cached. */
  group: IWAutoGroupInfo | null;
}

/** `client.fetchMessageHistory()`: older messages of `chat`, before the oldest one you have of it. */
export interface IWAutoFetchHistory {
  /** The chat: a phone number or jid (`@s.whatsapp.net`, `@g.us`, `@lid`), as WhatsApp addresses it. */
  chat: string;
  /** The oldest message you have of the chat: its key and its WhatsApp time (ms or Date). */
  oldest: { id: string; fromMe?: boolean; participant?: string | null; timestamp: number | Date };
  /** How many messages to ask for, 1-50 (default 50). */
  count?: number;
}

/** The `history-messages` event: the phone's answer to `fetchMessageHistory`. */
export interface IWAutoHistoryMessages {
  sessionId: string;
  /** The id `fetchMessageHistory` returned, when WhatsApp sends it back (null otherwise). */
  requestId: string | null;
  /** `proto.HistorySync.HistorySyncType` (6 = on demand). */
  syncType: number;
  /** Parsed like incoming messages (`parseMessage`), oldest first as WhatsApp sends them; may be empty. */
  messages: IWAutoMessage[];
}
