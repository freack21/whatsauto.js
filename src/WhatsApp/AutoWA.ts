import path from "path";
import fs from "fs";
import { Boom } from "@hapi/boom";
import makeWASocket, {
  WASocket,
  DisconnectReason,
  downloadMediaMessage,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  WAMessage,
  WAVersion,
  proto,
} from "@whiskeysockets/baileys";
import { useAtomicAuthState } from "../Utils/auth-state.js";
import { SentMessages } from "../Utils/sent-messages.js";
import { AutoWAEvents, CREDENTIALS, Messages } from "../Defaults/index.js";
import { ValidationError, AutoWAError } from "../Error/index.js";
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
  IStickerOptions,
  IWAutoDeleteMessage,
} from "../Types/index.js";
import {
  parseMessageStatusCodeToReadable,
  getMediaMimeType,
  phoneToJid,
  createDelay,
  isSessionExist,
  getRandomFromArrays,
  getContextInfo,
  withoutPlaceholderMediaUrl,
} from "../Utils/helper.js";
import AutoWAEvent from "./AutoWAEvent.js";
import { GroupManager } from "./Groups.js";
import mime from "mime";
import Logger from "../Logger/index.js";
import { makeWebpBuffer } from "../Utils/make-stiker.js";
import { sessions } from "./index.js";
import pino from "pino";
import qrcode from "qrcode-terminal";

const P = pino({
  level: "silent",
});

const MAX_RETRY = 10;
const RECEIVER_CACHE_TTL = 5 * 60 * 1000;
const RECEIVER_CACHE_MAX = 1000;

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
  defaultStickerProps: IStickerOptions = {
    pack: "whatsauto.js",
    author: "freack21",
    media: null,
  };

  constructor(sessionId: string, options?: IWAutoSessionConfig) {
    if (isSessionExist(sessionId) && sessions.get(sessionId))
      throw new ValidationError(Messages.sessionAlreadyExist(sessionId));

    const defaultOptions: IWAutoSessionConfig = {
      printQR: true,
      logging: true,
      autoRestart: true,
    };

    this.sessionId = sessionId;
    this.options = { ...defaultOptions, ...options };
    this.retryCount = 0;
    this.logger = new Logger(sessionId, this);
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

  private removeCredentials() {
    const dir = path.resolve(CREDENTIALS.DIR_NAME, this.sessionId + CREDENTIALS.PREFIX);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { force: true, recursive: true });
    }
  }

  private async startSocket(sessionId: string, options: IWAutoSessionConfig) {
    try {
      if (!this.version) {
        this.version = await this.latestWaVersion();
      }
      const version = this.version;

      if (this.destroyed) throw new AutoWAError("Session was destroyed");

      const { state, saveCreds } = await useAtomicAuthState(
        path.resolve(CREDENTIALS.DIR_NAME, sessionId + CREDENTIALS.PREFIX),
        (message) => this.logger.warn(`[auth] ${message}`)
      );
      if (this.destroyed) throw new AutoWAError("Session was destroyed");

      const [platform, browser] = getRandomFromArrays(
        [Browsers.macOS, Browsers.ubuntu, Browsers.windows],
        ["Chrome", "Firefox", "Safari"]
      );

      this.cleanupSocket();

      this.sock = makeWASocket({
        version,
        auth: state,
        logger: P,
        markOnlineOnConnect: false,
        browser: platform(browser),
        getMessage: this.sentMessages.get,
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
          if (this.options.printQR) {
            qrcode.generate(qr, { small: true });
          }
          this.events.emit("qr", qr);
        }
        if (connection == "connecting") {
          this.logger.info("Connecting...");
          this.events.emit("connecting");
        }
        if (connection === "close") {
          this.connected = false;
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
            await createDelay(this.retryDelayMs);
            if (this.destroyed || this.sock !== sock) return;
            return await this.restartSocket();
          } else {
            this.retryCount = 0;
            this.pairingCode = undefined;
            this.logger.warn("Disconnected!");
            this.events.emit("disconnected");

            if (loggedOut) {
              this.events.emit("logged-out");
              if (this.options.autoRestart) {
                // the credentials were revoked: start over with a fresh login (new QR / pairing code)
                this.cleanupSocket();
                this.removeCredentials();
                this.receiverCache.clear();
                this.logger.info("Waiting for a new login...");
                return await this.restartSocket();
              }
              try {
                await this.destroy(true);
              } catch (error) { }
            } else {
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

  private handleIncomingMessage(raw: WAMessage, myJid: string) {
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
      msg.quotedMessage = quotedMessage;
    }

    const mediaTypes = ["image", "audio", "video", "document"];

    const setupMsg = (msg: IWAutoMessage) => {
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        msg.message?.documentMessage?.caption ||
        "";
      msg.text = text;

      const mimeType = getMediaMimeType(msg);
      const ext = mime.getExtension(mimeType);
      msg.hasMedia = mimeType !== "";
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

    const { isStory, isReaction, isGroup } = msg;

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

  public async destroy(full?: boolean) {
    this.logger.info("Destroying...");
    this.destroyed = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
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

      if (full) this.removeCredentials();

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

  private async validateReceiver({ from, isGroup = false }: IWAutoPhoneToJid): Promise<
    { receiver: string; msg?: undefined } | { receiver?: undefined; msg: string }
  > {
    const oldPhone = from;
    from = phoneToJid({ from, isGroup });

    const checkedAt = this.receiverCache.get(from);
    if (checkedAt && Date.now() - checkedAt < RECEIVER_CACHE_TTL) {
      return {
        receiver: from,
      };
    }

    const isRegistered = await this.isExist({
      from,
      isGroup,
    } as IWAutoPhoneToJid);
    if (!isRegistered) {
      this.receiverCache.delete(from);
      return {
        msg: `${oldPhone} is not registered on Whatsapp`,
      };
    }
    if (this.receiverCache.size >= RECEIVER_CACHE_MAX) {
      const now = Date.now();
      for (const [jid, time] of this.receiverCache) {
        if (now - time >= RECEIVER_CACHE_TTL) this.receiverCache.delete(jid);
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

  public async sendText({ to, text = "", isGroup = false, ...props }: IWAutoSendMessage) {
    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    return await this.sock.sendMessage(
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
    ...props
  }: IWAutoSendMedia) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.sock.sendMessage(
        receiver,
        {
          image:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          caption: text,
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        }
      );
    } catch (error) {
      this.logger.error("Failed send media:" + (error as AutoWAError).message);
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the image🥹",
        ...props,
      });
    }
  }

  public async sendVideo({
    to,
    text = "",
    isGroup = false,
    media,
    failMsg,
    ...props
  }: IWAutoSendMedia) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.sock.sendMessage(
        receiver,
        {
          video:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          caption: text,
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        }
      );
    } catch (error) {
      this.logger.error("Failed send media:" + (error as AutoWAError).message);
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
    filename,
    failMsg,
    ...props
  }: IWAutoSendMedia & {
    filename: string;
  }) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const mimetype = mime.getType(filename);
    if (!mimetype) throw new AutoWAError(`Filename must include valid extension`);

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.sock.sendMessage(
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
        }
      );
    } catch (error) {
      this.logger.error("Failed send media:" + (error as AutoWAError).message);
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
    failMsg,
    ...props
  }: Omit<IWAutoSendMedia, "text">) {
    if (!media) throw new AutoWAError("'media' parameter must be Buffer or String URL");

    const { receiver, msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (msg !== undefined) throw new AutoWAError(msg);

    try {
      return await this.sock.sendMessage(
        receiver,
        {
          audio:
            typeof media == "string"
              ? {
                url: media,
              }
              : media,
          ptt: voiceNote,
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        }
      );
    } catch (error) {
      this.logger.error("Failed send media:" + (error as AutoWAError).message);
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

    return await this.sock.sendMessage(receiver, {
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

    if (!sticker || !Buffer.isBuffer(sticker)) {
      return await this.sendText({
        to,
        text: failMsg || "There is error while creating the sticker🥹",
        isGroup,
        ...props,
      });
    }

    try {
      return await this.sock.sendMessage(
        receiver,
        {
          sticker,
          mentions: props.mentions,
        },
        {
          quoted: props.answering,
        }
      );
    } catch (error) {
      this.logger.error("Failed send media:" + (error as AutoWAError).message);
      return await this.sendText({
        to: receiver,
        text: failMsg || "There is error while trying to send the sticker🥹",
        ...props,
      });
    }
  }

  public async forwardMessage({ to, msg, isGroup = false, ...props }: IWAutoForwardMessage) {
    const { receiver, msg: err_msg } = await this.validateReceiver({
      from: to,
      isGroup,
    } as IWAutoPhoneToJid);
    if (err_msg !== undefined) throw new AutoWAError(err_msg);

    try {
      return await this.sock.sendMessage(receiver, {
        forward: msg,
        mentions: props.mentions,
        force: true,
      });
    } catch (error) {
      const msg = `Failed forward a message: ${(error as AutoWAError).message}`;
      this.logger.error(msg);
      throw new AutoWAError(msg);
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
