import path from "path";
import fs from "fs";
import { Boom } from "@hapi/boom";
import makeWASocket, {
  WASocket,
  DisconnectReason,
  downloadMediaMessage,
  generateMessageIDV2,
  prepareWAMessageMedia,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  getAudioDuration,
  WAMessage,
  WAVersion,
  proto,
} from "@whiskeysockets/baileys";
import { AuthStore, FileAuthStore, useStoreAuthState } from "../Utils/auth-state.js";
import { SendQueue } from "../Utils/send-queue.js";
import { SentMessages } from "../Utils/sent-messages.js";
import { AutoWAEvents, Messages } from "../Defaults/index.js";
import { ValidationError, AutoWAError, AutoWAErrorCode } from "../Error/index.js";
import {
  IRepliable,
  IWAutoGroupInfo,
  IWAutoGroupOptions,
  IWAutoGroupParticipant,
  WAutoMessageUpdated,
  IWAutoSendMessage,
  IWAutoSendTyping,
  IWAutoSessionConfig,
  IWAutoMessage,
  IGroupMemberUpdate,
  IWAutoGroupMemberActionOptions,
  IWAutoSendMedia,
  IWAutoPhoneToJid,
  IWAutoDownloadMedia,
  IWAutoForwardMessage,
  IWAutoSendSticker,
  IWAutoSendDocument,
  IStickerOptions,
  IWAutoDeleteMessage,
  SessionState,
  IWAutoHealth,
  IWAutoMe,
  IWAutoFetchHistory,
} from "../Types/index.js";
import {
  parseMessageStatusCodeToReadable,
  getMediaMimeType,
  getMediaInfo,
  detectAudioMimetype,
  phoneToJid,
  createDelay,
  getRandomFromArrays,
  getContextInfo,
  withoutPlaceholderMediaUrl,
  forwardableVideoNote,
} from "../Utils/helper.js";
import AutoWAEvent from "./AutoWAEvent.js";
import { GroupManager } from "./Groups.js";
import mime from "mime";
import Logger from "../Logger/index.js";
import { loadMedia, makeStickerAudioBuffer, makeWebpBuffer } from "../Utils/make-stiker.js";
import {
  audioStreamingSidecar,
  buildAudioStickerMessage,
  getStickerAudio,
  getStickerAudioMessage,
  isAnimatedWebp,
  makeAudioStickerPatch,
  STICKER_AUDIO_MAX_BYTES,
  STICKER_AUDIO_MAX_SECONDS,
  STICKER_AUDIO_MIMETYPE,
  toAudioStickerRelayContent,
  unwrapAudioSticker,
} from "../Utils/audio-sticker.js";
import { SoundStickerCache } from "../Utils/sound-sticker-cache.js";
import { sessions } from "./index.js";
import pino from "pino";
import qrcode from "qrcode-terminal";

const P = pino({
  level: "silent",
});

const MAX_RETRY = 10;
const RECEIVER_CACHE_TTL = 24 * 60 * 60 * 1000;
const RECEIVER_CACHE_MAX = 5000;
/** Key in the auth store for whatsauto.js's own per-session data (the browser fingerprint). */
const META_KEY = "whatsauto-meta";

/** A Baileys / network error -> a coded AutoWAError. */
export function toAutoWAError(error: unknown, context: { media?: boolean } = {}): AutoWAError {
  if (error instanceof AutoWAError) return error;
  const e = error as { message?: string; output?: { statusCode?: number }; data?: unknown; code?: string };
  const message = String(e?.message ?? error);
  const status = e?.output?.statusCode;
  let code: AutoWAErrorCode = "UNKNOWN";
  if (status === 429 || /rate-overlimit|rate limit|too many/i.test(message)) code = "RATE_LIMITED";
  else if (status === 401 || /logged ?out/i.test(message)) code = "LOGGED_OUT";
  else if (status === 428 || status === 408 || /connection (closed|lost)|not connected|socket/i.test(message)) code = "NOT_CONNECTED";
  else if (context.media && /fetch|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|status code|hang up|media|upload|stream/i.test(message + (e?.code ?? "")))
    code = "MEDIA_FETCH_FAILED";
  return new AutoWAError(message, code);
}

/** Most messages one `fetchMessageHistory` request asks for (WhatsApp's own limit). */
export const HISTORY_MAX_COUNT = 50;

export class AutoWA {
  public logger: Logger;
  /** Cached group access and the group events; most callers want the `getGroup*` methods below. */
  public readonly groups: GroupManager;
  private retryCount: number;
  public sock!: WASocket;
  public sessionId: string;
  public options: IWAutoSessionConfig;
  public events = new AutoWAEvent<AutoWAEvents>();
  private pairingCode?: string;
  private connected = false;
  private retryDelayMs = 5000;
  private restartDelayMs = 30000;
  private restartTimer?: NodeJS.Timeout;
  private destroyed = false;
  private version?: WAVersion;
  private receiverCache: Map<string, number> = new Map();
  /** Recently sent messages, answered to `getMessage` when a device asks for a message again. */
  private sentMessages = new SentMessages();
  /**
   * The sound of stickers with sound seen recently (received and sent), by message id and by the
   * sticker's `fileSha256`: a reply quotes only the sticker, so `quotedMessage.stickerAudio` comes
   * from here. In memory, 1000 entries, 24 h; `remember()` seeds it.
   */
  public readonly soundStickers = new SoundStickerCache();
  /** Where this session's credentials live (`options.authStore`, default `FileAuthStore`). */
  public readonly authStore: AuthStore;
  /** Connection state, also emitted as the `state` event. */
  public state: SessionState = "idle";
  /** The last QR code (null once connected). */
  public lastQR: string | null = null;
  /** The last pairing code (null once connected). */
  public lastPairingCode: string | null = null;
  private sendQueue?: SendQueue;
  private heartbeatTimer?: NodeJS.Timeout;
  private stats = { startedAt: Date.now(), connectedAt: null as number | null, sent: 0, failed: 0, received: 0 };
  defaultStickerProps: IStickerOptions = {
    pack: "whatsauto.js",
    author: "freack21",
    media: null,
  };

  constructor(sessionId: string, options?: IWAutoSessionConfig) {
    if (sessions.get(sessionId)) throw new ValidationError(Messages.sessionAlreadyExist(sessionId));

    const defaultOptions: IWAutoSessionConfig = {
      printQR: true,
      logging: true,
      autoRestart: true,
    };

    this.sessionId = sessionId;
    this.options = { ...defaultOptions, ...options };
    this.retryCount = 0;
    this.logger = new Logger(sessionId, this);
    this.authStore = this.options.authStore ?? new FileAuthStore(undefined, (m) => this.logger.warn(`[auth] ${m}`));
    if (this.options.sendQueue) this.sendQueue = new SendQueue(this.options.sendQueue);
    this.groups = new GroupManager({
      sessionId,
      logger: this.logger,
      sock: () => this.sock,
      emit: (event, ...args) => this.events.emit(event, ...args),
      replyHelpers: (to) => this.replyHelpers(to),
      forgetChat: (jid) => this.receiverCache.delete(jid),
    });

    sessions.set(sessionId, this);

    this.logger.info("Created!");
  }

  public async setLogging(logging: boolean) {
    this.options.logging = logging;
  }

  public async initialize() {
    this.logger.info("Initializing...");
    this.destroyed = false;
    if (!sessions.has(this.sessionId)) sessions.set(this.sessionId, this);
    await this.startWhatsApp(this.sessionId, this.options);
  }

  private async startWhatsApp(
    sessionId = "mySession",
    options: IWAutoSessionConfig = { printQR: true }
  ): Promise<WASocket> {
    if (typeof options.phoneNumber == "string") {
      if (options.phoneNumber === "")
        throw new ValidationError(Messages.paremetersNotValid("phoneNumber"));

      options.printQR = false;
      options.phoneNumber = phoneToJid({
        from: options.phoneNumber,
      });
    }

    return this.startSocket(sessionId, options);
  }

  private cleanupSocket() {
    if (!this.sock) return;

    const events = [
      "connection.update",
      "creds.update",
      "messages.update",
      "messages.upsert",
      "groups.upsert",
      "groups.update",
      "group-participants.update",
    ] as const;
    for (const event of events) {
      try {
        this.sock.ev.removeAllListeners(event);
      } catch (error) { }
    }

    try {
      this.sock.end(undefined);
    } catch (error) { }
  }

  private async restartSocket() {
    if (this.destroyed) return;
    try {
      return await this.startSocket(this.sessionId, this.options);
    } catch (error) {
      this.retryCount = 0;
      this.pairingCode = undefined;
      this.logger.warn("Disconnected!");
      this.events.emit("disconnected");
      this.cleanupSocket();
      this.scheduleRestart();
    }
  }

  /** With `autoRestart`, try to connect again after a pause instead of giving up. */
  private scheduleRestart() {
    if (!this.options.autoRestart || this.destroyed) return;
    clearTimeout(this.restartTimer);
    this.logger.info(`Reconnecting in ${Math.round(this.restartDelayMs / 1000)}s...`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.restartSocket();
    }, this.restartDelayMs);
  }

  /**
   * The WhatsApp Web version to connect with. WhatsApp closes the connection (405, before any QR
   * code) for versions it no longer accepts, and the version Baileys ships or publishes lags
   * behind, so the current one is read from web.whatsapp.com first.
   */
  private async latestWaVersion(): Promise<WAVersion> {
    try {
      const web = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) });
      if (web.isLatest) return web.version as WAVersion;
      this.logger.warn(`Could not read the WhatsApp Web version: ${(web.error as { message?: string } | undefined)?.message ?? "unknown"}`);
    } catch (error) {
      this.logger.warn(`Could not read the WhatsApp Web version: ${(error as Error).message}`);
    }
    const { version } = await fetchLatestBaileysVersion();
    return version;
  }

  private async removeCredentials() {
    await this.authStore.remove(this.sessionId).catch((error) => this.logger.warn(`Failed remove credentials: ${(error as Error).message}`));
  }

  private setState(state: SessionState) {
    if (this.state === state) return;
    this.state = state;
    this.events.emit("state", state);
  }

  /** The logged-in account, or null when not connected. */
  get me(): IWAutoMe | null {
    const user = this.connected ? this.sock?.user : undefined;
    if (!user) return null;
    return {
      jid: phoneToJid({ from: user.id }),
      ...(user.lid ? { lid: phoneToJid({ from: user.lid }) } : {}),
      ...(user.name || user.notify ? { name: user.name || user.notify } : {}),
    };
  }

  /** Connection state and counters (also sent as the `heartbeat` event). */
  public health(): IWAutoHealth {
    return {
      sessionId: this.sessionId,
      state: this.state,
      connected: this.connected,
      me: this.me,
      startedAt: this.stats.startedAt,
      connectedAt: this.stats.connectedAt,
      uptimeMs: this.stats.connectedAt ? Date.now() - this.stats.connectedAt : 0,
      sent: this.stats.sent,
      failed: this.stats.failed,
      received: this.stats.received,
      queued: this.sendQueue?.pending ?? 0,
    };
  }

  private startHeartbeat() {
    clearInterval(this.heartbeatTimer);
    const every = this.options.heartbeatMs ?? 60_000;
    if (every <= 0) return;
    this.heartbeatTimer = setInterval(() => this.events.emit("heartbeat", this.health()), every);
    this.heartbeatTimer.unref?.();
  }

  /**
   * The browser this session shows on the phone's "Linked devices", chosen once and kept with
   * the credentials, so a reconnect doesn't look like a different device.
   */
  private async browserFor(): Promise<[string, string, string]> {
    try {
      const meta = JSON.parse((await this.authStore.read(this.sessionId, META_KEY)) ?? "null");
      if (Array.isArray(meta?.browser) && meta.browser.length === 3) return meta.browser;
    } catch {
      // unreadable meta: choose again
    }
    // the full history goes to desktop apps only
    const [platform, name] = getRandomFromArrays(
      [Browsers.macOS, Browsers.ubuntu, Browsers.windows],
      this.options.syncFullHistory ? ["Desktop"] : ["Chrome", "Firefox", "Safari"]
    );
    const browser = platform(name) as [string, string, string];
    await this.authStore
      .write(this.sessionId, META_KEY, JSON.stringify({ browser }))
      .catch((error) => this.logger.warn(`Failed save browser: ${(error as Error).message}`));
    return browser;
  }

  private async startSocket(sessionId: string, options: IWAutoSessionConfig) {
    try {
      if (!this.version) {
        this.version = await this.latestWaVersion();
      }
      const version = this.version;

      if (this.destroyed) throw new AutoWAError("Session was destroyed");

      const { state, saveCreds } = await useStoreAuthState(this.authStore, sessionId, (message) =>
        this.logger.warn(`[auth] ${message}`)
      );
      if (this.destroyed) throw new AutoWAError("Session was destroyed");

      const browser = await this.browserFor();

      this.cleanupSocket();

      this.sock = makeWASocket({
        version,
        auth: state,
        logger: this.options.logger?.child?.({ session: sessionId, module: "baileys" }, { level: "warn" }) ?? P,
        markOnlineOnConnect: false,
        browser,
        // Baileys skips FULL history syncs by default
        ...(this.options.syncFullHistory ? { shouldSyncHistoryMessage: () => true } : {}),
        // a retry to one device encodes this without patchMessageBeforeSending: keep the wire form
        getMessage: async (key) => toAudioStickerRelayContent(await this.sentMessages.get(key)),
        // stickers with sound are relayed unwrapped (mediatype "sticker") and wrapped on the wire
        patchMessageBeforeSending: makeAudioStickerPatch(),
      });
      this.sock.ev.on("messages.upsert", ({ messages }) => {
        for (const msg of messages) this.sentMessages.remember(msg);
      });

      return this.setupWASocket(saveCreds);
    } catch (error) {
      this.cleanupSocket();
      const msg = `Failed initiliaze WASocket: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  private async setupWASocket(saveCreds: Function): Promise<WASocket> {
    try {
      const sock = this.sock;
      const usePairingCode = typeof this.options.phoneNumber == "string";

      sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;
        // the socket is open once a qr arrives, so a pairing code can be requested now
        if (qr && usePairingCode && !this.pairingCode && !sock.authState.creds.registered) {
          const phoneNumber = phoneToJid({ from: this.options.phoneNumber!, reverse: true });
          this.pairingCode = "pending";
          try {
            this.pairingCode = await sock.requestPairingCode(phoneNumber);
            this.lastPairingCode = this.pairingCode;
            this.setState("qr");
            this.logger.info(`Pairing Code: ${this.pairingCode}`);
            this.events.emit("pairing-code", this.pairingCode);
          } catch (error) {
            this.pairingCode = undefined;
            this.logger.warn(
              `Failed get pairing code for ${phoneNumber}: ${(error as AutoWAError).message}`
            );
            // closing triggers the regular, bounded retry flow
            sock.end(error as Error);
          }
        }
        if (qr && !usePairingCode) {
          this.logger.info("QR Updated!");
          this.lastQR = qr;
          this.setState("qr");
          if (this.options.printQR) {
            qrcode.generate(qr, { small: true });
          }
          this.events.emit("qr", qr);
        }
        if (connection == "connecting") {
          this.logger.info("Connecting...");
          if (this.state !== "qr") this.setState("connecting");
          this.events.emit("connecting");
        }
        if (connection === "close") {
          this.connected = false;
          clearInterval(this.heartbeatTimer);
          this.stats.connectedAt = null;
          // ignore events from a replaced socket or after destroy()
          if (this.destroyed || this.sock !== sock) return;

          const code = (lastDisconnect?.error as Boom)?.output?.statusCode;
          let shouldRetry = false;
          let loggedOut = false;
          if (code == DisconnectReason.restartRequired) {
            this.logger.info("Restarting...");
            return await this.restartSocket();
          } else if (code == DisconnectReason.connectionLost) {
            this.logger.warn("No Internet!");
            shouldRetry = true;
          } else if (code == DisconnectReason.connectionClosed) {
            this.logger.warn("Connection Closed!");
            shouldRetry = true;
          } else if (code == DisconnectReason.loggedOut) {
            this.logger.warn("Logged Out!");
            loggedOut = true;
          } else if (code == DisconnectReason.connectionReplaced) {
            this.logger.warn("Connection Replaced!");
          } else if (code == 405) {
            // WhatsApp refuses an outdated WhatsApp Web version: ask for the current one again
            this.logger.warn("Connection Status : 405 (outdated WhatsApp Web version, refreshing it)");
            this.version = undefined;
            shouldRetry = true;
          } else {
            this.logger.warn("Connection Status : " + code);
            shouldRetry = true;
          }
          if (shouldRetry && this.retryCount < MAX_RETRY) {
            this.retryCount++;
            // a pairing code is bound to the closed socket; request a new one if not paired yet
            if (!this.sock.authState.creds.registered) this.pairingCode = undefined;
            this.logger.warn(`Retry connecting... (${this.retryCount}x)`);
            this.setState("connecting");
            await createDelay(this.retryDelayMs);
            if (this.destroyed || this.sock !== sock) return;
            return await this.restartSocket();
          } else {
            this.retryCount = 0;
            this.pairingCode = undefined;
            this.logger.warn("Disconnected!");
            this.events.emit("disconnected");

            if (loggedOut) {
              this.setState("logged-out");
              this.events.emit("logged-out");
              if (this.options.autoRestart) {
                // the credentials were revoked: start over with a fresh login (new QR / pairing code)
                this.cleanupSocket();
                await this.removeCredentials();
                this.receiverCache.clear();
                this.logger.info("Waiting for a new login...");
                return await this.restartSocket();
              }
              try {
                await this.destroy(true);
              } catch (error) { }
            } else {
              this.setState("idle");
              this.cleanupSocket();
              // reconnecting after a replaced connection would just fight the other client
              if (code != DisconnectReason.connectionReplaced) this.scheduleRestart();
            }

            return;
          }
        }
        if (connection == "open") {
          this.logger.info("Connected!");
          this.connected = true;
          // groups may have changed while offline
          this.groups.invalidate();
          this.retryCount = 0;
          this.pairingCode = undefined;
          this.lastQR = null;
          this.lastPairingCode = null;
          this.stats.connectedAt = Date.now();
          this.setState("connected");
          this.startHeartbeat();
          this.events.emit("connected");
        }
      });

      sock.ev.on("creds.update", async () => {
        await saveCreds();
      });

      this.sock.ev.on("messages.update", async (messages) => {
        for (const msg of messages) {
          try {
            const data: WAutoMessageUpdated = {
              sessionId: this.sessionId,
              // edits, polls etc. carry no delivery status
              messageStatus:
                msg.update.status == null
                  ? "unknown"
                  : parseMessageStatusCodeToReadable(msg.update.status),
              ...msg,
            };
            this.events.emit("message-updated", data);
          } catch (error) {
            this.logger.error(`Failed handle message update: ${(error as Error).message}`);
          }
        }
      });

      this.sock.ev.on("messages.upsert", async (new_message) => {
        if (new_message.type == "append") return;
        if (!this.sock.user) return;

        const myJid = phoneToJid({ from: this.sock.user.id });
        for (const raw of new_message.messages || []) {
          try {
            this.handleIncomingMessage(raw, myJid);
          } catch (error) {
            this.logger.error(`Failed handle incoming message: ${(error as Error).message}`);
          }
        }
      });

      // answers to fetchMessageHistory only; the history WhatsApp sends on linking is left to Baileys' own event
      this.sock.ev.on("messaging-history.set", (history) => {
        if (Number(history.syncType) !== proto.HistorySync.HistorySyncType.ON_DEMAND || !this.sock.user) return;
        const myJid = phoneToJid({ from: this.sock.user.id });
        const messages: IWAutoMessage[] = [];
        for (const raw of history.messages || []) {
          try {
            messages.push(this.buildMessage(raw, myJid));
          } catch (error) {
            this.logger.warn(`Failed parse history message: ${(error as Error).message}`);
          }
        }
        this.events.emit("history-messages", {
          sessionId: this.sessionId,
          requestId: history.peerDataRequestSessionId || null,
          syncType: Number(history.syncType),
          messages,
        });
      });

      // the group manager listens first, so its cache is already fresh when the events below fire
      this.groups.attach(sock);

      sock.ev.on("group-participants.update", async (data) => {
        const msg = {
          ...data,
          ...this.replyHelpers(data.id),
          sessionId: this.sessionId,
        } as IGroupMemberUpdate;

        this.events.emit("group-member-update", msg);
      });

      return this.sock;
    } catch (error) {
      const msg = `Failed setup WASocket: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  /** A raw Baileys message parsed into an `IWAutoMessage` (text, media, quote, helpers); emits nothing. */
  private buildMessage(raw: WAMessage, myJid: string): IWAutoMessage {
    let msg = raw as IWAutoMessage;

    const isDeletedMsg =
      raw.message?.protocolMessage?.type! == proto.Message.ProtocolMessage.Type.REVOKE;
    if (isDeletedMsg) {
      msg = {
        ...raw,
        deletedMessage: {
          key: {
            id: raw.message?.protocolMessage?.key?.id,
          },
        },
      } as IWAutoDeleteMessage;
    } else {
      if (msg.message?.documentWithCaptionMessage)
        msg = {
          ...msg,
          message: msg.message.documentWithCaptionMessage.message,
        } as IWAutoMessage;
      else if (msg.message?.ephemeralMessage)
        msg = {
          ...msg,
          message: msg.message.ephemeralMessage?.message,
        } as IWAutoMessage;

      // a sticker with sound reads as a normal sticker (its sound in stickerMessage.audioMessage);
      // forwarding sends this unwrapped form, wrapped again by the patchMessageBeforeSending hook
      const audioSticker = unwrapAudioSticker(msg.message);
      if (audioSticker !== msg.message) msg = { ...msg, message: audioSticker } as IWAutoMessage;
      if (msg.message?.stickerMessage?.audioMessage) this.soundStickers.remember(msg.key?.id, msg.message.stickerMessage);

      msg.sessionId = this.sessionId;

      let quotedMessage: IWAutoMessage | null = null;
      const msgContextInfo = getContextInfo(msg);

      if (msgContextInfo?.quotedMessage) {
        quotedMessage = {
          key: {
            remoteJid: msg.key?.remoteJid,
            remoteJidAlt: msg.key?.remoteJidAlt,
            id: msgContextInfo?.stanzaId,
            participant: msgContextInfo?.participant,
            fromMe: msgContextInfo?.participant == myJid,
          },
          message: msgContextInfo?.quotedMessage,
        } as IWAutoMessage;
      }

      if (quotedMessage?.message?.documentWithCaptionMessage) {
        quotedMessage = {
          ...quotedMessage,
          message: quotedMessage.message.documentWithCaptionMessage.message,
        };
      }
      if (quotedMessage?.message) {
        const audioSticker = unwrapAudioSticker(quotedMessage.message);
        if (audioSticker !== quotedMessage.message) quotedMessage = { ...quotedMessage, message: audioSticker };
        // a reply quotes only the sticker of a sticker with sound: give it back its sound if seen
        const sticker = quotedMessage.message?.stickerMessage;
        if (sticker && !sticker.audioMessage) {
          const audioMessage = this.soundStickers.lookup(msgContextInfo?.stanzaId, sticker.fileSha256);
          if (audioMessage)
            quotedMessage = { ...quotedMessage, message: { ...quotedMessage.message, stickerMessage: { ...sticker, audioMessage } } };
        } else if (sticker?.audioMessage) {
          this.soundStickers.remember(msgContextInfo?.stanzaId, sticker);
        }
      }
      msg.quotedMessage = quotedMessage;
    }

    const mediaTypes = ["image", "audio", "video", "document"];

    const setupMsg = (msg: IWAutoMessage) => {
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        msg.message?.ptvMessage?.caption ||
        msg.message?.documentMessage?.caption ||
        "";
      msg.text = text;

      const mimeType = getMediaMimeType(msg);
      const ext = mime.getExtension(mimeType);
      msg.hasMedia = mimeType !== "";
      msg.mediaInfo = getMediaInfo(msg);
      msg.mediaType = "";
      if (mimeType)
        msg.mediaType =
          mediaTypes[
          mediaTypes.indexOf(mimeType.split("/")[0]) !== -1
            ? mediaTypes.indexOf(mimeType.split("/")[0])
            : 3
          ];

      msg.downloadMedia = async () => Promise.resolve(null);
      msg.toSticker = async () => Promise.resolve([null, false]);
      if (msg.hasMedia) {
        msg.downloadMedia = async (opts = {}) => this.downloadMedia(msg, opts, ext);
      }

      msg.stickerAudio = getStickerAudio(msg);
      msg.downloadStickerAudio = async (opts = {}) => {
        const audioMessage = getStickerAudioMessage(msg.message);
        if (!audioMessage) throw new AutoWAError("This message has no sticker audio");
        const audioExt = mime.getExtension(audioMessage.mimetype || STICKER_AUDIO_MIMETYPE);
        return this.downloadMedia(
          { key: msg.key, message: { audioMessage } },
          { ...opts, path: opts.path || "my_sticker_audio" },
          audioExt
        );
      };

      if (msg.hasMedia || msg.quotedMessage?.hasMedia) {
        msg.toSticker = async (props?: Omit<IStickerOptions, "media">) => {
          let mediaBuf: string | Buffer | null = null;
          if (msg.hasMedia && ["image", "video"].includes(msg.mediaType)) {
            mediaBuf = await msg.downloadMedia({ asBuffer: true });
          } else if (
            msg.quotedMessage &&
            msg.quotedMessage.hasMedia &&
            ["image", "video"].includes(msg.quotedMessage.mediaType)
          ) {
            mediaBuf = await msg.quotedMessage.downloadMedia({ asBuffer: true });
          }

          if (!mediaBuf) return [null, false];

          const stickerProps = {
            ...this.defaultStickerProps,
            ...props,
            media: mediaBuf,
          } as IStickerOptions & {
            media?: Buffer;
          };

          const buffer = await makeWebpBuffer(stickerProps);

          return [buffer, true];
        };
      }

      const pJidAlt = msg.key?.participantAlt || "";
      const rJidAlt = msg.key?.remoteJidAlt || "";
      const rJid = msg.key?.remoteJid || "";
      const from = rJidAlt.includes("whatsapp") ? rJidAlt : rJid.includes("whatsapp") ? rJid : (rJid || rJidAlt);
      const participant = msg.key?.participant || "";
      const isGroup = from.includes("@g.us");
      const isStory = msg.key?.remoteJidAlt?.includes("status@broadcast") || msg.key?.remoteJid?.includes("status@broadcast") || msg.broadcast || false;
      const isReaction = msg.message?.reactionMessage ? true : false;

      if (msg.key?.fromMe) {
        msg.receiver = from;
        msg.author = myJid;
      } else {
        msg.receiver = myJid;
        msg.author = from;

        if (isGroup || isStory) msg.author = pJidAlt || participant;
        if (isGroup) msg.receiver = from;
      }

      msg.from = from;
      msg.isGroup = isGroup;
      msg.isStory = isStory;
      msg.isReaction = isReaction;

      if (isReaction) msg.text = msg.message?.reactionMessage?.text ?? "";

      msg.replyWithText = async (text, opts) => {
        return await this.sendText({ ...opts, text, to: from, answering: msg });
      };
      msg.replyWithAudio = async (media, opts) => {
        return await this.sendAudio({ media, ...opts, to: from, answering: msg });
      };
      msg.replyWithImage = async (media, opts) => {
        return await this.sendImage({ media, ...opts, to: from, answering: msg });
      };
      msg.replyWithVideo = async (media, opts) => {
        return await this.sendVideo({ media, ...opts, to: from, answering: msg });
      };
      msg.replyWithSticker = async (sticker, opts) => {
        return await this.sendSticker({
          sticker,
          ...opts,
          to: from,
          answering: msg,
        } as IWAutoSendSticker & IStickerOptions);
      };
      msg.replyWithTyping = async (callback) => {
        return await this.sendTyping({ to: from, callback });
      };
      msg.replyWithRecording = async (callback) => {
        return await this.sendRecording({ to: from, callback });
      };
      msg.read = async () => {
        return await this.readMessage([msg]);
      };
      msg.react = async (reaction) => {
        return await this.sendReaction({ to: from, answering: msg, text: reaction });
      };
      msg.forward = async (to, opts) => {
        return await this.forwardMessage({ to, msg, ...opts });
      };
    };

    msg.quotedMessage && setupMsg(msg.quotedMessage);

    setupMsg(msg);
    return msg;
  }

  private handleIncomingMessage(raw: WAMessage, myJid: string) {
    const msg = this.buildMessage(raw, myJid);
    const { isStory, isReaction, isGroup } = msg;
    const isDeletedMsg = raw.message?.protocolMessage?.type == proto.Message.ProtocolMessage.Type.REVOKE;

    if (msg.key.fromMe) {
      this.events.emit("message-sent", msg);

      if (isStory) {
        this.events.emit("story-sent", msg);
      } else if (isReaction) {
        this.events.emit("reaction-sent", msg);
        if (isGroup) this.events.emit("group-reaction-sent", msg);
        else this.events.emit("private-reaction-sent", msg);
      } else if (isGroup) {
        this.events.emit("group-message-sent", msg);
      } else {
        this.events.emit("private-message-sent", msg);
      }
    } else {
      this.stats.received++;
      this.events.emit("message-received", msg);

      if (isStory) {
        this.events.emit("story-received", msg);
      } else if (isReaction) {
        this.events.emit("reaction-received", msg);
        if (isGroup) this.events.emit("group-reaction-received", msg);
        else this.events.emit("private-reaction-received", msg);
      } else if (isGroup) {
        this.events.emit("group-message-received", msg);
      } else {
        this.events.emit("private-message-received", msg);
      }
    }

    if (isDeletedMsg) {
      this.events.emit("message-deleted", msg as IWAutoDeleteMessage);
    } else if (isStory) {
      this.events.emit("story", msg);
    } else if (isReaction) {
      this.events.emit("reaction", msg);
      if (isGroup) this.events.emit("group-reaction", msg);
      else this.events.emit("private-reaction", msg);
    } else if (isGroup) {
      this.events.emit("group-message", msg);
    } else {
      this.events.emit("private-message", msg);
    }

    this.events.emit("message", msg);
  }

  /**
   * Stop this session without logging out: the device stays linked on the phone and
   * `initialize()` (or `loadSessions()` after a restart) reconnects without a new login.
   */
  public async stop() {
    this.logger.info("Stopping...");
    this.destroyed = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    clearInterval(this.heartbeatTimer);
    this.cleanupSocket();
    this.connected = false;
    this.retryCount = 0;
    this.pairingCode = undefined;
    this.stats.connectedAt = null;
    if (sessions.get(this.sessionId) === this) sessions.delete(this.sessionId);
    this.setState("stopped");
    this.logger.info("Stopped!");
  }

  /**
   * Log out: unlink the device on the phone, delete the stored credentials and stop. The next
   * `initialize()` needs a new login (QR / pairing code).
   */
  public async logout() {
    let failure: unknown;
    try {
      if (this.connected) await this.sock.logout();
    } catch (error) {
      failure = error;
    } finally {
      await this.stop();
      await this.removeCredentials();
      this.receiverCache.clear();
      this.setState("logged-out");
    }
    if (failure) {
      const error = toAutoWAError(failure);
      this.logger.error(`Logout failed: ${error.message}`);
      throw new AutoWAError(`Logout failed: ${error.message}`, error.code);
    }
  }

  /**
   * @deprecated Use `stop()` (keeps the device linked) or `logout()` (unlinks it). `destroy()`
   * logs out when connected, and `destroy(true)` also deletes the credentials.
   */
  public async destroy(full?: boolean) {
    this.logger.info("Destroying...");
    this.destroyed = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    clearInterval(this.heartbeatTimer);
    let error = false;
    let msg = "";
    try {
      // logging out needs an open connection; a closed socket only needs cleanup
      if (this.connected) await this.sock.logout();
    } catch (err) {
      msg = `Logout failed: ${(err as AutoWAError).message}`;
      error = true;
    } finally {
      this.cleanupSocket();
      this.connected = false;
      this.retryCount = 0;
      this.pairingCode = undefined;

      if (full) await this.removeCredentials();
      this.stats.connectedAt = null;
      this.setState("stopped");

      if (sessions.get(this.sessionId) === this) sessions.delete(this.sessionId);
      this.receiverCache.clear();

      this.logger.info("Destroyed!");
    }

    if (error) {
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  public async isExist({ from, isGroup = false }: IWAutoPhoneToJid) {
    try {
      const receiver = phoneToJid({
        from: from,
        isGroup,
      });
      // only phone-number and group jids can be checked; lid, broadcast,
      // newsletter, hosted and bot jids are assumed to exist
      if (!receiver.endsWith("@s.whatsapp.net") && !receiver.endsWith("@g.us")) {
        return true;
      } else if (!receiver.endsWith("@g.us")) {
        return Boolean((await this.sock.onWhatsApp(receiver))?.[0]?.exists);
      } else {
        return Boolean((await this.groups.get(receiver)).id);
      }
    } catch (error) {
      const msg = `Failed get exist status: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  private async downloadMedia(msg: WAMessage, opts: IWAutoDownloadMedia, ext: string | null) {
    const target = opts.path || "my_media";
    // media is always saved inside the working directory (as in previous versions)
    const filePath = path.join(process.cwd(), target + "." + (ext || "bin"));

    if (!opts.asBuffer) {
      const relative = path.relative(process.cwd(), filePath);
      if (!relative || relative == ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
        throw new AutoWAError(`Invalid media path: ${target} resolves outside the working directory`);
    }

    const buf = await downloadMediaMessage(withoutPlaceholderMediaUrl(msg), "buffer", {});

    if (opts.asBuffer) return Promise.resolve(buf);

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, buf);
    return Promise.resolve(filePath);
  }

  /**
   * Normalise a receiver and make sure it exists on WhatsApp (cached for `receiverCacheTtlMs`).
   * Throws `AutoWAError` with `NOT_CONNECTED`, `INVALID_NUMBER` or `NOT_ON_WHATSAPP`.
   */
  private async validateReceiver({ from, isGroup = false }: IWAutoPhoneToJid): Promise<{ receiver: string; msg?: undefined }> {
    if (!this.sock || !this.connected) throw new AutoWAError(`Session ${this.sessionId} is not connected`, "NOT_CONNECTED");
    const oldPhone = from;
    try {
      from = phoneToJid({ from, isGroup, countryCode: this.options.defaultCountryCode });
    } catch (error) {
      throw new AutoWAError((error as Error).message, "INVALID_NUMBER");
    }
    if (from.endsWith("@s.whatsapp.net") && !/^\d{7,15}@/.test(from)) {
      throw new AutoWAError(`${oldPhone} is not a valid phone number`, "INVALID_NUMBER");
    }

    const ttl = this.options.receiverCacheTtlMs ?? RECEIVER_CACHE_TTL;
    const checkedAt = this.receiverCache.get(from);
    if (checkedAt && Date.now() - checkedAt < ttl) {
      return {
        receiver: from,
      };
    }

    let isRegistered: boolean;
    try {
      isRegistered = await this.isExist({ from, isGroup } as IWAutoPhoneToJid);
    } catch (error) {
      throw toAutoWAError(error);
    }
    if (!isRegistered) {
      this.receiverCache.delete(from);
      throw new AutoWAError(`${oldPhone} is not registered on Whatsapp`, "NOT_ON_WHATSAPP");
    }
    if (this.receiverCache.size >= RECEIVER_CACHE_MAX) {
      const now = Date.now();
      for (const [jid, time] of this.receiverCache) {
        if (now - time >= ttl) this.receiverCache.delete(jid);
      }
      // still full: evict the oldest entry (Map keeps insertion order)
      if (this.receiverCache.size >= RECEIVER_CACHE_MAX) {
        this.receiverCache.delete(this.receiverCache.keys().next().value!);
      }
    }
    this.receiverCache.delete(from);
    this.receiverCache.set(from, Date.now());
    return {
      receiver: from,
    };
  }

  /**
   * Every message goes out here: through the optional send queue, with "typing..." first when
   * `humanize` is on, counted in `health()`, and with Baileys errors turned into coded errors.
   */
  private dispatch(
    jid: string,
    content: Parameters<WASocket["sendMessage"]>[1],
    options?: Parameters<WASocket["sendMessage"]>[2],
    context: { media?: boolean } = {}
  ) {
    return this.enqueue(async () => {
      const text = (content as { text?: unknown }).text;
      if (this.options.humanize && typeof text === "string" && text) await this.typeFor(jid, text);
      return await this.sock.sendMessage(jid, content, options);
    }, context);
  }

  /** Run a send through the optional send queue, counted in `health()`, errors coded. */
  private enqueue<T>(job: () => Promise<T>, context: { media?: boolean } = {}): Promise<T> {
    const send = async () => {
      try {
        const sent = await job();
        this.stats.sent++;
        return sent;
      } catch (error) {
        this.stats.failed++;
        throw toAutoWAError(error, context);
      }
    };
    return this.sendQueue ? this.sendQueue.run(send) : send();
  }

  /** "typing..." for a time that grows with the text (0.8s to 6s); presence errors are ignored. */
  private async typeFor(jid: string, text: string) {
    try {
      await this.sock.presenceSubscribe(jid).catch(() => {});
      await this.sock.sendPresenceUpdate("composing", jid);
      await createDelay(Math.min(6000, Math.max(800, text.length * 60)));
      await this.sock.sendPresenceUpdate("paused", jid);
    } catch {
      // typing is cosmetic
    }
  }

  /** Media failures: keep the old behaviour (reply `failMsg`) unless `mediaErrors: "throw"`. */
  private mediaFailure(error: unknown, kind: string) {
    const coded = toAutoWAError(error, { media: true });
    this.logger.error(`Failed send ${kind}: ${coded.message}`);
    if (this.options.mediaErrors === "throw" || coded.code === "NOT_CONNECTED" || coded.code === "RATE_LIMITED") throw coded;
  }

  public async sendText({ to, text = "", isGroup = false, ...props }: IWAutoSendMessage) {
    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    return await this.dispatch(
      receiver,
      {
        text: text,
        mentions: props.mentions,
      },
      {
        quoted: props.answering,
      }
    );
  }

  public async sendImage({
    to,
    text = "",
    isGroup = false,
    media,
    failMsg,
    mimetype,
    ...props
  }: IWAutoSendMedia) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.dispatch(
        receiver,
        {
          image:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          caption: text,
          ...(mimetype ? { mimetype } : {}),
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        },
        { media: true }
      );
    } catch (error) {
      this.mediaFailure(error, "image");
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the image🥹",
        ...props,
      });
    }
  }

  /**
   * Send a video. `gifPlayback: true` plays it as a looping GIF; `ptv: true` (or `videoNote: true`)
   * sends it as a video note, the round "instant video": its caption (`text`) is dropped because
   * WhatsApp shows none on video notes, and `gifPlayback` is ignored. WhatsApp expects a square MP4
   * (e.g. 480x480 or smaller) of up to 60 seconds for a video note; nothing is transcoded.
   * To a channel (`@newsletter`) Baileys uploads a video note through its channel video note path.
   */
  public async sendVideo({
    to,
    text = "",
    isGroup = false,
    media,
    failMsg,
    mimetype,
    gifPlayback,
    ptv,
    videoNote,
    ...props
  }: IWAutoSendMedia) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");
    // a video note (round "instant video") shows no caption and never plays as a GIF
    const asVideoNote = Boolean(ptv || videoNote);

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.dispatch(
        receiver,
        {
          video:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          ...(asVideoNote ? { ptv: true } : { caption: text }),
          ...(mimetype ? { mimetype } : {}),
          ...(gifPlayback && !asVideoNote ? { gifPlayback: true } : {}),
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        },
        { media: true }
      );
    } catch (error) {
      this.mediaFailure(error, "video");
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the video🥹",
        ...props,
      });
    }
  }

  public async sendDocument({
    to,
    text = "",
    isGroup = false,
    media,
    filename: legacyFilename,
    fileName,
    mimetype: givenMimetype,
    failMsg,
    ...props
  }: IWAutoSendDocument) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const filename = fileName || legacyFilename;
    if (!filename) throw new AutoWAError("'fileName' parameter must be filled");
    const mimetype = givenMimetype || mime.getType(filename);
    if (!mimetype) throw new AutoWAError(`Filename must include valid extension`);

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.dispatch(
        receiver,
        {
          fileName: filename,
          document:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          mimetype: mimetype,
          caption: text,
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        },
        { media: true }
      );
    } catch (error) {
      this.mediaFailure(error, "document");
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the document",
        ...props,
      });
    }
  }

  public async sendAudio({
    to,
    isGroup = false,
    media,
    voiceNote = false,
    ptt,
    mimetype: givenMimetype,
    failMsg,
    ...props
  }: Omit<IWAutoSendMedia, "text">) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    // Baileys labels audio without a mimetype as Ogg/Opus, which breaks MP3 / M4A playback
    const mimetype = givenMimetype || (await detectAudioMimetype(media));

    try {
      return await this.dispatch(
        receiver,
        {
          audio:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          ptt: Boolean(ptt || voiceNote),
          ...(mimetype ? { mimetype } : {}),
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        },
        { media: true }
      );
    } catch (error) {
      this.mediaFailure(error, "audio");
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the audio🥹",
        ...props,
      });
    }
  }

  public async sendReaction({ to, text, isGroup = false, answering }: IWAutoSendMessage) {
    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);
    if (!answering) throw new AutoWAError("'answering' parameter must be filled");

    return await this.dispatch(receiver, {
      react: {
        text,
        key: answering.key,
      },
    });
  }

  public async sendTyping({ to, callback, isGroup = false }: IWAutoSendTyping) {
    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    await this.sock.sendPresenceUpdate("composing", receiver);
    try {
      await callback();
    } finally {
      await this.resetPresence(receiver);
    }
  }

  public async sendRecording({ to, callback, isGroup = false }: IWAutoSendTyping) {
    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    await this.sock.sendPresenceUpdate("recording", receiver);
    try {
      await callback();
    } finally {
      await this.resetPresence(receiver);
    }
  }

  private async resetPresence(receiver: string) {
    // must not mask an error thrown by the presence callback
    try {
      await this.sock.sendPresenceUpdate("paused", receiver);
    } catch (error) {
      this.logger.warn(`Failed reset presence: ${(error as AutoWAError).message}`);
    }
  }

  /**
   * Parses a raw Baileys message (`WAMessage`, e.g. from `client.sock` events or a history sync) the
   * same way incoming messages are parsed (text, media info and downloader, quote, reply helpers),
   * without emitting any event. The session must be connected.
   */
  public parseMessage(raw: WAMessage): IWAutoMessage {
    const me = this.sock?.user?.id;
    if (!me) throw new AutoWAError("Session is not connected");
    return this.buildMessage(raw, phoneToJid({ from: me }));
  }

  /**
   * Asks the phone for older messages of one chat, before `oldest` (the oldest message you have of it).
   * The phone answers later, if it is online, with the `history-messages` event carrying the returned
   * request id (it may answer with fewer messages, none, or not at all). At most 50 per request.
   */
  public async fetchMessageHistory({ chat, oldest, count = HISTORY_MAX_COUNT }: IWAutoFetchHistory): Promise<string> {
    if (!this.sock?.user) throw new AutoWAError("Session is not connected");
    if (!chat) throw new ValidationError(Messages.paremetersRequired("chat"));
    if (!oldest?.id) throw new ValidationError(Messages.paremetersRequired("oldest.id"));
    const timestamp = oldest.timestamp instanceof Date ? oldest.timestamp.getTime() : Number(oldest.timestamp);
    if (!Number.isFinite(timestamp) || timestamp <= 0) throw new ValidationError(Messages.paremetersNotValid("oldest.timestamp"));
    const n = Math.min(HISTORY_MAX_COUNT, Math.max(1, Math.floor(Number(count) || HISTORY_MAX_COUNT)));
    const key = {
      remoteJid: phoneToJid({ from: chat }),
      id: oldest.id,
      fromMe: !!oldest.fromMe,
      ...(oldest.participant ? { participant: oldest.participant } : {}),
    };
    return await this.sock.fetchMessageHistory(n, key, timestamp);
  }

  public async readMessage(msgs: IWAutoMessage[]) {
    await this.sock.readMessages(msgs.map((msg) => msg.key));
  }

  public async sendSticker({
    to,
    isGroup,
    sticker,
    media,
    failMsg,
    hasMedia,
    mimetype,
    audio,
    audioMaxSeconds,
    ...props
  }: IWAutoSendSticker & IStickerOptions) {
    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);
    if (!media && !sticker && !hasMedia)
      throw new AutoWAError("'media' or 'sticker' parameter must be filled");

    if (!sticker) {
      if (!(typeof media === "string" || Buffer.isBuffer(media)) && !hasMedia) {
        throw new AutoWAError("'media' parameter must be string or buffer");
      }

      const stickerProps = {
        ...this.defaultStickerProps,
        media,
        ...props,
      } as IStickerOptions;

      sticker = await makeWebpBuffer(stickerProps);
    }

    // a ready WebP: a Buffer, or a URL / local path sent as is
    if (!sticker || !(Buffer.isBuffer(sticker) || typeof sticker === "string")) {
      return await this.sendText({
        to,
        text: failMsg || "There is error while creating the sticker🥹",
        isGroup,
        ...props,
      });
    }

    if (audio) {
      const audioSource = audio === true ? media : audio;
      const maxSeconds = Math.min(audioMaxSeconds || STICKER_AUDIO_MAX_SECONDS, STICKER_AUDIO_MAX_SECONDS);
      const audioBuffer =
        typeof audioSource === "string" || Buffer.isBuffer(audioSource)
          ? await makeStickerAudioBuffer(audioSource, { maxSeconds })
          : null;
      // a ready WebP given as a URL / path is read here: isAnimated comes from its header
      const stickerBuffer = Buffer.isBuffer(sticker) ? sticker : await loadMedia(sticker);
      const problem = !audioBuffer
        ? "Failed to create the sticker audio (is ffmpeg installed?)"
        : audioBuffer.length > STICKER_AUDIO_MAX_BYTES
          ? `The sticker audio is too large (${audioBuffer.length} bytes, max ${STICKER_AUDIO_MAX_BYTES})`
          : !stickerBuffer
            ? "Failed to read the sticker"
            : null;
      if (problem || !audioBuffer || !stickerBuffer) {
        this.mediaFailure(new AutoWAError(problem!, "MEDIA_FETCH_FAILED"), "sticker audio");
        return await this.sendText({
          to: receiver,
          text: failMsg || "There is error while creating the sticker🥹",
          ...props,
        });
      }
      try {
        return await this.sendAudioSticker(receiver, stickerBuffer, audioBuffer, {
          mimetype,
          quoted: props.answering,
          mentions: props.mentions,
        });
      } catch (error) {
        this.mediaFailure(error, "sticker");
        return await this.sendText({
          to: receiver,
          text: failMsg || "There is error while trying to send the sticker🥹",
          ...props,
        });
      }
    }

    try {
      return await this.dispatch(
        receiver,
        {
          sticker: typeof sticker === "string" ? { url: sticker } : sticker,
          ...(mimetype ? { mimetype } : {}),
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        },
        { media: true }
      );
    } catch (error) {
      this.mediaFailure(error, "sticker");
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the sticker🥹",
        ...props,
      });
    }
  }

  /**
   * Upload a WebP sticker and an Ogg/Opus audio and relay them as one sticker
   * with sound. Baileys 7.2.0 cannot build it, so the message is built here, in the shape WhatsApp
   * uses: `audioStickerMessage` -> `stickerMessage` (`isAnimated` from the WebP, `stickerSentTs`)
   * -> `audioMessage` (`audio/ogg; codecs=opus`, whole `seconds` >= 1, no `ptt`,
   * `streamingSidecar`). It is relayed as `toAudioStickerRelayContent` so the stanza says
   * `<enc mediatype="sticker">` / type `media` while the wrapper is what gets encrypted.
   */
  private sendAudioSticker(
    jid: string,
    sticker: Buffer,
    audio: Buffer,
    { mimetype, quoted, mentions }: { mimetype?: string; quoted?: WAMessage; mentions?: string[] }
  ) {
    return this.enqueue(async () => {
      const upload = { upload: this.sock.waUploadToServer };
      const duration = await getAudioDuration(audio).catch(() => undefined);
      const seconds = Math.max(1, Math.round(Number(duration) || 0));
      const [{ stickerMessage }, { audioMessage }] = await Promise.all([
        prepareWAMessageMedia({ sticker, ...(mimetype ? { mimetype } : {}) }, upload),
        prepareWAMessageMedia({ audio, mimetype: STICKER_AUDIO_MIMETYPE, seconds }, upload),
      ]);
      const audioPart: proto.Message.IAudioMessage = { ...audioMessage!, mimetype: STICKER_AUDIO_MIMETYPE, seconds };
      delete audioPart.ptt;
      const sidecar = await audioStreamingSidecar(audio, audioPart).catch(() => null);
      if (sidecar) audioPart.streamingSidecar = sidecar;
      else this.logger.warn("Sticker audio: the upload could not be re-encrypted identically, sending it without streamingSidecar");

      const userJid = this.sock.authState?.creds?.me?.id ?? this.sock.user?.id ?? "";
      const message = buildAudioStickerMessage(
        jid,
        { ...stickerMessage!, isAnimated: isAnimatedWebp(sticker), stickerSentTs: Date.now() },
        audioPart,
        { userJid, quoted, mentions, messageId: generateMessageIDV2(this.sock.user?.id) }
      );
      const relayContent = toAudioStickerRelayContent(message.message!);
      await this.sock.relayMessage(jid, relayContent, { messageId: message.key.id! });
      // relayMessage emits no messages.upsert: keep it for retries and quotes ourselves
      this.sentMessages.remember({ ...message, message: relayContent });
      this.soundStickers.remember(message.key.id, message.message!.stickerMessage);
      return message;
    }, { media: true });
  }

  public async forwardMessage({ to, msg, isGroup = false, ...props }: IWAutoForwardMessage) {
    const { receiver, msg: err_msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (err_msg !== undefined) throw new AutoWAError(err_msg);

    try {
      return await this.dispatch(receiver, {
        forward: forwardableVideoNote(msg),
        mentions: props.mentions,
        force: true,
      });
    } catch (error) {
      const coded = toAutoWAError(error);
      this.logger.error(`Failed forward a message: ${coded.message}`);
      throw new AutoWAError(`Failed forward a message: ${coded.message}`, coded.code);
    }
  }

  public async getProfileInfo(target: string) {
    const { receiver, msg } = await this.validateReceiver({
      from: target,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      const [profilePictureUrl, status] = await Promise.allSettled([
        this.sock.profilePictureUrl(receiver, "image", 5000),
        this.sock.fetchStatus(receiver),
      ]);
      return {
        profilePictureUrl:
          profilePictureUrl.status === "fulfilled" ? profilePictureUrl.value || null : null,
        status: status.status === "fulfilled" ? status.value || null : null,
      };
    } catch (error) {
      const msg = `Failed get profile info: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
    }
    return null;
  }

  /** The `replyWith*` helpers that answer into a chat (used by the group events). */
  private replyHelpers(to: string): IRepliable {
    return {
      replyWithText: async (text, opts) => await this.sendText({ ...opts, text, to }),
      replyWithAudio: async (media, opts) => await this.sendAudio({ media, ...opts, to }),
      replyWithImage: async (media, opts) => await this.sendImage({ media, ...opts, to }),
      replyWithVideo: async (media, opts) => await this.sendVideo({ media, ...opts, to }),
      replyWithSticker: async (sticker, opts) =>
        await this.sendSticker({ sticker, ...opts, to } as IWAutoSendSticker & IStickerOptions),
      replyWithTyping: async (callback) => await this.sendTyping({ to, callback }),
      replyWithRecording: async (callback) => await this.sendRecording({ to, callback }),
    };
  }

  /**
   * Every group the bot is in. Cached for a minute (the cache is dropped when a group changes),
   * pass `{ refresh: true }` to ask WhatsApp again.
   */
  public async getGroups(options?: IWAutoGroupOptions): Promise<IWAutoGroupInfo[]> {
    try {
      return await this.groups.list(options);
    } catch (error) {
      const msg = `Failed get groups: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  /** The members of a group, normalized so `@lid` and phone-number ids can be compared. */
  public async getGroupParticipants(
    group: string,
    options?: IWAutoGroupOptions,
  ): Promise<IWAutoGroupParticipant[]> {
    try {
      return await this.groups.participants(group, options);
    } catch (error) {
      const msg = `Failed get group participants: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  public async getGroupAdmins(
    group: string,
    options?: IWAutoGroupOptions,
  ): Promise<IWAutoGroupParticipant[]> {
    return (await this.getGroupParticipants(group, options)).filter((p) => p.isAdmin);
  }

  /** Is `user` (phone-number jid or `@lid`) an admin of the group? */
  public async isGroupAdmin(group: string, user: string, options?: IWAutoGroupOptions) {
    try {
      return await this.groups.isAdmin(group, user, options);
    } catch (error) {
      const msg = `Failed check group admin: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  /** Is the bot itself an admin of the group? */
  public async isBotGroupAdmin(group: string, options?: IWAutoGroupOptions) {
    try {
      return await this.groups.isBotAdmin(group, options);
    } catch (error) {
      const msg = `Failed check bot group admin: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
    }
  }

  /** Turn a `@lid` into the phone-number jid it belongs to (unknown ids are returned as they are). */
  public async resolveJid(jid?: string | null): Promise<string> {
    return await this.groups.resolveJid(jid);
  }

  /** The bot's own phone-number jid and `@lid`, `null` before it is logged in. */
  public getBotJids() {
    return this.groups.botJids();
  }

  public async getGroupInfo(target: string, options?: IWAutoGroupOptions) {
    const { receiver, msg } = await this.validateReceiver({
      from: target,
      isGroup: true,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.groups.get(receiver, options);
    } catch (error) {
      const msg = `Failed get group info: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
    }
    return null;
  }

  public async addMemberToGroup({ participants, to }: IWAutoGroupMemberActionOptions) {
    const { receiver: group, msg } = await this.validateReceiver({
      from: to,
      isGroup: true,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);
    participants = participants.map((d) => phoneToJid({ from: d }));

    return await this.sock.groupParticipantsUpdate(group, participants, "add");
  }

  public async removeMemberFromGroup({ participants, to }: IWAutoGroupMemberActionOptions) {
    const { receiver: group, msg } = await this.validateReceiver({
      from: to,
      isGroup: true,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);
    participants = participants.map((d) => phoneToJid({ from: d }));

    return await this.sock.groupParticipantsUpdate(group, participants, "remove");
  }

  public async promoteMemberGroup({ participants, to }: IWAutoGroupMemberActionOptions) {
    const { receiver: group, msg } = await this.validateReceiver({
      from: to,
      isGroup: true,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);
    participants = participants.map((d) => phoneToJid({ from: d }));

    return await this.sock.groupParticipantsUpdate(group, participants, "promote");
  }

  public async demoteMemberGroup({ participants, to }: IWAutoGroupMemberActionOptions) {
    const { receiver: group, msg } = await this.validateReceiver({
      from: to,
      isGroup: true,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);
    participants = participants.map((d) => phoneToJid({ from: d }));

    return await this.sock.groupParticipantsUpdate(group, participants, "demote");
  }

  on<K extends keyof AutoWAEvents>(event: K, listener: (...args: AutoWAEvents[K]) => void) {
    this.events.on(event, listener);
  }

  once<K extends keyof AutoWAEvents>(event: K, listener: (...args: AutoWAEvents[K]) => void) {
    this.events.once(event, listener);
  }

  off<K extends keyof AutoWAEvents>(event: K, listener: (...args: AutoWAEvents[K]) => void) {
    this.events.off(event, listener);
  }

  emit<K extends keyof AutoWAEvents>(event: K, ...args: AutoWAEvents[K]): boolean {
    return this.events.emit(event, ...args);
  }

  removeAllListeners<K extends keyof AutoWAEvents>(event?: K) {
    this.events.removeAllListeners(event);
  }
}
