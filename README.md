# WhatsAuto.js - Lightweight WhatsApp Automation

**WhatsAuto.js** is a powerful, lightweight, and easy-to-use library for building WhatsApp automation applications using Node.js. Built on top of the robust [Baileys](https://github.com/WhiskeySockets/Baileys) library, it provides a high-level, Object-Oriented interface to interact with WhatsApp without the overhead of browser automation tools like Selenium or Puppeteer.

## ✨ Features

- **🚀 Lightweight & Fast**: Runs directly on Node.js using WebSocket connections. No browser required.
- **🔑 Flexible Authentication**: Supports both **QR Code** scanning and **Pairing Code** (phone number) login methods.
- **📦 Object-Oriented Design**: Clean class-based architecture (`AutoWA`) making it easy to manage sessions and logic.
- **💬 Rich Message Support**: Send and receive Text, Images, Videos, Audio (Voice Notes), Documents, and Stickers easily.
- **⚡ Event-Driven**: Listen to real-time events like `message`, `group-participants.update`, `connection.update`, etc.
- **👥 Group Management**: Create tools to manage groups (add, remove, promote, demote members).
- **🛠️ Developer Friendly**: Written in TypeScript with full type definitions included.

---

## 📥 Installation

Install the package via npm:

```bash
npm install whatsauto.js
```

> **Requirement:** Node.js **>= 20** (required by Baileys v7). The package is ESM-only (`import`, not `require`).

---

## 🚀 Quick Start

### 1. Initialize a Client

You can start a session using either a QR Code (default) or a Pairing Code.

**Option A: Using QR Code**
```ts
import { AutoWA } from "whatsauto.js";

const client = new AutoWA("my-session", {
  printQR: true, // Prints QR code in the terminal
  logging: true, // Enable logs
});

client.initialize();

client.on("connected", () => {
  console.log("✅ Client is ready!");
});
```

**Option B: Using Pairing Code**
```ts
import { AutoWA } from "whatsauto.js";

const client = new AutoWA("my-session", {
  phoneNumber: "6281234567890", // Your phone number (Country Code + Number)
});

client.initialize();

client.on("pairing-code", (code) => {
  console.log(`🔑 Pairing Code: ${code}`);
});

client.on("connected", () => {
  console.log("✅ Client is ready!");
});
```

### 2. Handling Messages

Listen to the `message` event to handle incoming messages. The `msg` object comes with built-in helper methods!

```ts
client.on("message", async (msg) => {
  if (msg.key.fromMe) return; // Ignore messages from yourself

  console.log(`📩 New Message from ${msg.from}: ${msg.text}`);

  if (msg.text === "!ping") {
    // Reply directly using the message object
    await msg.replyWithText("Pong! 🏓");
  }

  if (msg.text === "!sticker" && msg.hasMedia) {
    // Convert received image/video to sticker
    const [stickerBuffer] = await msg.toSticker({ pack: "MyBot", author: "Me" });
    if (stickerBuffer) {
      await msg.replyWithSticker(stickerBuffer);
    }
  }
});
```

---

## 🤖 Bot Boilerplate

Want a full command-based bot instead of wiring events yourself? Start from the official boilerplate: folder-based commands, interactive params, owner/admin checks, cooldowns, i18n and LID-aware identity, all built on whatsauto.js.

```bash
npx degit freack21/whatsauto.js/boilerplate my-bot
```

See [`boilerplate/README.md`](./boilerplate/README.md) for details.

---

## 📚 Core Concepts & API

### `AutoWA` Class
The main entry point for the library.

**Constructor**
`new AutoWA(sessionId: string, options?: IWAutoSessionConfig)`

- `sessionId`: Unique identifier for the session (auth credentials will be saved under this name).
- `options`:
  - `printQR`: (boolean) Auto-print QR in terminal.
  - `autoRestart`: (boolean, default `true`) Keep the session alive: after a logout (device unlinked from the phone) the old credentials are removed and a new QR code / pairing code is generated automatically; when reconnect retries run out it tries again after 30 seconds. `destroy()` and a replaced connection (session opened elsewhere) still stop it. Set `false` to stop on disconnect like before.
  - `phoneNumber`: (string) Use pairing code with this number.
  - `logging`: (boolean) Enable/disable console logs.
  - `authStore`: (`AuthStore`) Where credentials live. Default `FileAuthStore` (folders in the credentials dir). See *Gateways* below.
  - `defaultCountryCode`: (string) For numbers written with a leading 0 (`"0812…"` → `"62812…"`). Default `"62"` (`setDefaultCountryCode`).
  - `sendQueue`: (`{ minDelayMs, maxDelayMs, perMinute }`) Send one message at a time with a random pause and a per-minute cap. Default off.
  - `humanize`: (boolean) Show "typing…" before a text, longer for longer texts. Default `false`.
  - `mediaErrors`: (`"reply"` | `"throw"`) A media message that can't be sent: reply `failMsg` (default) or throw a coded `AutoWAError`.
  - `heartbeatMs`: (number) Emit `heartbeat` with `health()` this often while connected. Default 60000, `0` = off.
  - `syncFullHistory`: (boolean) Ask for the full chat history when the number is linked (Baileys also processes `FULL` history syncs; a new link shows as a desktop app). Default `false`. The history arrives through Baileys' `messaging-history.set` on `client.sock`.
  - `receiverCacheTtlMs`: (number) How long a number checked with WhatsApp stays known. Default 24h.
  - `logger`: (pino logger) Log through your logger (with `{ session }`) instead of the console.

**Main Methods**
| Method | Description |
| :--- | :--- |
| `initialize()` | Starts the WhatsApp connection. |
| `stop()` | Stops the connection; the device stays linked, `initialize()` reconnects without a new login. |
| `logout()` | Unlinks the device on the phone, deletes the credentials and stops. |
| `destroy(full?)` | *Deprecated.* Logs out when connected and stops; `full` also deletes the credentials. |
| `health()` | State, account, uptime and sent / failed / received counters. |
| `sendText({ to, text })` | Sends a text message. |
| `sendImage({ to, media, text, mimetype? })` | Sends an image (URL, local path or Buffer). |
| `sendVideo({ to, media, text, mimetype?, gifPlayback?, ptv? })` | Sends a video; `gifPlayback: true` plays it as a GIF, `ptv: true` (or `videoNote: true`) sends a round video note (no caption). |
| `sendAudio({ to, media, ptt?, mimetype? })` | Sends audio. Set `ptt: true` (or `voiceNote: true`) for a voice note. |
| `sendDocument({ to, media, fileName, mimetype?, text? })` | Sends a file/document under its real name (`filename` still works). |
| `sendSticker({ to, sticker, audio? })` | Sends a sticker: a WebP Buffer, URL or path (`media` makes one from an image/video). `audio` adds sound (see *Stickers with sound*). |
| `getProfileInfo(jid)` | Get status and profile picture of a user. |
| `getGroupInfo(jid)` | Get group metadata (participants, description, etc.). Cached, see *Groups* below. |
| `getGroups()` | Every group the bot is in. |
| `forwardMessage({ to, msg })` | Forwards a message. Throws an error if forwarding fails (wrap it in `try/catch`). |

**Media options**

`media` (and a `sticker` string) is a Buffer, an `http(s)` URL or a local file path. Nothing is transcoded: the file goes out as is, labelled with `mimetype`.

- `mimetype`: passed to WhatsApp as is. Without it, images are labelled `image/jpeg`, videos `video/mp4`, stickers `image/webp` and documents get the type of their `fileName` extension. Set it for anything else, e.g. `image/webp`, `video/quicktime`.
- `sendAudio` without `mimetype` detects MP3 (`audio/mpeg`), M4A (`audio/mp4`), AAC, AMR, WAV, WebM and FLAC from the buffer or the file extension; Ogg and unknown files stay `audio/ogg; codecs=opus`. Voice notes (`ptt: true`) play reliably only as Ogg/Opus.
- `gifPlayback: true` (`sendVideo`): a short MP4 loops without sound like a GIF. Convert a real `.gif` to MP4 first.
- `ptv: true` / `videoNote: true` (`sendVideo`, `replyWithVideo`): a video note, the round "instant video" recorded by holding the camera button (`ptvMessage`). WhatsApp shows no caption on video notes, so `text` is dropped, and `gifPlayback` is ignored. WhatsApp expects a square MP4 (H.264 / AAC, e.g. 480x480 or smaller) of up to 60 seconds; nothing is cropped or transcoded, and other videos are shown cut to a circle. To a channel (`@newsletter`) Baileys uploads it as a channel video note.
- `fileName` (`sendDocument`): the name the recipient sees.

```ts
await client.sendImage({ to, media: "./photo.webp", mimetype: "image/webp" });
await client.sendVideo({ to, media: buffer, mimetype: "video/quicktime" });
await client.sendVideo({ to, media: "https://example.com/loop.mp4", gifPlayback: true });
await client.sendVideo({ to, media: "./round-480.mp4", ptv: true }); // video note
await client.sendAudio({ to, media: "./song.mp3" }); // audio/mpeg, detected
await client.sendAudio({ to, media: oggBuffer, ptt: true }); // voice note
await client.sendDocument({ to, media: buffer, fileName: "Invoice March.pdf", mimetype: "application/pdf" });
await client.sendSticker({ to, sticker: "https://example.com/sticker.webp" });
```

**Group Management Methods**
- `addMemberToGroup({ to, participants })`
- `removeMemberFromGroup({ to, participants })`
- `promoteMemberGroup({ to, participants })`
- `demoteMemberGroup({ to, participants })`

---

### `IWAutoMessage` Object
When an event triggers, you receive an `IWAutoMessage` object. It wraps the raw Baileys message with useful properties and methods.

**Properties**
- `from`: Sender's JID.
- `text`: Message content (Text/Caption).
- `hasMedia`: Boolean, true if message contains media.
- `mediaType`: 'image', 'video', 'audio', etc.
- `stickerAudio`: the sound of a sticker with sound, `{ mimetype, fileSize, seconds }`, `null` for every other message (see *Stickers with sound*).
- `mediaInfo`: details of the media, `null` without media: `{ type, mimetype, fileName, fileSize, seconds, width, height, ptt, gifPlayback, ptv, isAnimated }`. `type` is `"image" | "video" | "audio" | "document" | "sticker"`; `fileName` is the document's real name (`null` for other kinds); `ptt` marks a voice note, `gifPlayback` a GIF, `ptv` a video note (its `type` is `"video"`), `isAnimated` an animated sticker. Also on `quotedMessage`, and as `getMediaInfo(message)` for raw Baileys messages.
- `isGroup`: Boolean.
- `isStory`: Boolean.
- `quotedMessage`: The message this message is replying to (if any).

**Helper Methods (Context-Aware)**
These methods automatically reply to the current message (quote it).

- `msg.replyWithText("Hello")`
- `msg.replyWithImage("http://...", { text: "Caption" })`
- `msg.replyWithSticker(buffer)`
- `msg.react("❤️")`
- `msg.read()` - Mark as read.
- `msg.downloadMedia()` - Downloads media to disk or buffer.
- `msg.downloadStickerAudio()` - Downloads the sound of a sticker with sound, same options as `downloadMedia` (default file `my_sticker_audio.ogg`). Throws an `AutoWAError` when there is none.
- `msg.toSticker()` - Converts the message's media to a sticker buffer.

---

## ⚡ Events (`client.on`)

| Event Name | Description |
| :--- | :--- |
| `qr` | Emitted when a new QR code is generated. Access the QR string as the first argument. |
| `pairing-code` | Emitted when a pairing code is requested. |
| `connecting` | Connection is being established. |
| `connected` | Client is successfully connected to WhatsApp. |
| `disconnected` | Client disconnected. |
| `logged-out` | The session was logged out from the phone; with `autoRestart` a new QR / pairing code follows. |
| `message` | Emitted for **ALL** incoming messages (private, group, status). |
| `group-message` | Emitted only for group messages. |
| `private-message` | Emitted only for private chats. |
| `message-deleted` | Emitted when a message is deleted (Revoke). |
| `group-joined` | The bot was added to a group, or a new group was created with it. |
| `group-left` | The bot left a group or was removed from it. |
| `group-member-added` | Members were added to (or joined) a group. |
| `group-member-removed` | Members left or were removed (`reason: "left" \| "removed"`). |
| `group-member-promoted` | Members became admins. |
| `group-member-demoted` | Members lost admin. |
| `group-member-update` | Every participant change in one event (`action`: add, remove, promote, demote, modify). |
| `history-messages` | The phone's answer to `fetchMessageHistory()`: `{ requestId, syncType, messages }` (never emitted as `message`). |

---

## 🛠️ Advanced Usage

### Handling Media
Downloading media from a message is simple:

```ts
client.on("message", async (msg) => {
  if (msg.hasMedia) {
    // defaults: saves to 'my_media.{ext}' in current dir
    const filePath = await msg.downloadMedia(); 
    console.log(`Media saved at: ${filePath}`);
    
    // OR get as buffer
    // const buffer = await msg.downloadMedia({ asBuffer: true });

    // OR save to a custom path (relative to the current working directory)
    // const filePath = await msg.downloadMedia({ path: "media/photo" });
  }
});
```

> **Note:** `downloadMedia({ path })` always saves inside the current working directory; missing folders are created and paths escaping it (e.g. `../../etc/x`) are rejected. Unknown mime types are saved with a `.bin` extension. Use `{ asBuffer: true }` to store media anywhere else yourself.

### Video notes

Video notes (the round "instant videos" recorded by holding the camera button, `ptvMessage` on the wire) read as videos: `hasMedia` is `true`, `mediaType` and `mediaInfo.type` are `"video"`, `mediaInfo.ptv` is `true` (`false` for every other media), `downloadMedia()` gives the MP4 (`video/mp4` when the message names no MIME type) and `toSticker()` works on them. The same holds inside ephemeral / view once messages and for `quotedMessage`. `msg.forward()` sends a video note again as a video note, labelled "Forwarded".

```ts
client.on("message", async (msg) => {
  if (msg.mediaInfo?.ptv) {
    const mp4 = await msg.downloadMedia({ asBuffer: true });
    await msg.replyWithVideo(mp4, { videoNote: true }); // send one back
  }
});
```

### Stickers with sound

WhatsApp's stickers with sound arrive as a normal sticker: `hasMedia` is `true`, `mediaInfo.type` is `"sticker"` (`mediaType` is `"image"`, as for every sticker) and `downloadMedia()` gives the WebP. The sound is described by `stickerAudio` and downloaded with `downloadStickerAudio()`. A quoted sticker with sound (`msg.quotedMessage`) works the same way (see *Replies* below), and `msg.forward()` forwards it with its sound.

```ts
client.on("message", async (msg) => {
  if (msg.stickerAudio) {
    console.log(`sticker with ${msg.stickerAudio.seconds}s of ${msg.stickerAudio.mimetype}`);
    const webp = await msg.downloadMedia({ asBuffer: true });
    const ogg = await msg.downloadStickerAudio({ asBuffer: true });
  }
});
```

The raw Baileys content is `audioStickerMessage: { message: { stickerMessage: { ..., audioMessage } } }` (field 134, confirmed by wire dumps). The sound is also accepted next to the sticker inside the wrapper, or on a `stickerMessage` without the wrapper. `msg.message` is rewritten to `{ stickerMessage: { ..., audioMessage } }`; `getStickerAudio()`, `getStickerAudioMessage()` and `unwrapAudioSticker()` do the same for raw messages.

**Replies.** When someone replies to a sticker with sound, WhatsApp quotes only the sticker (a `stickerMessage` without its `audioMessage`). Each session therefore remembers the sound of every sticker with sound it sees, received or sent (`client.soundStickers`: in memory, 1000 entries, 24 h, by message id and by the sticker's `fileSha256`), and gives it back to `quotedMessage` (`stickerAudio`, `downloadStickerAudio()`, `forward()`). Only stickers this process saw within those 24 h are known: after a restart, or for a sticker sent before the bot was running, `quotedMessage.stickerAudio` stays `null`. Seed it yourself from your own message store if you keep one:

```ts
client.soundStickers.remember(storedMsg.key.id, storedMsg.message.stickerMessage); // with its audioMessage
```

**Sending.** `audio` on `sendSticker` / `replyWithSticker` takes an audio or video file (Buffer, URL or path), or `true` to use the sound of `media`:

```ts
await client.sendSticker({ to, media: "./cat.mp4", audio: true }); // animated sticker + its own sound
await client.sendSticker({ to, sticker: webpBuffer, audio: "./meow.mp3", audioMaxSeconds: 5 });
```

The sound is converted with ffmpeg (needs libopus; `-vn -map 0:a:0`, so cover art and video streams are ignored) to mono 48 kHz Ogg/Opus at 64 kb/s, and cut to `audioMaxSeconds` (default and maximum 10). A sound over 1 MB is refused. Sticker and sound are uploaded separately and sent in the shape reported by people with working sends: `audioStickerMessage` -> `stickerMessage` (`isAnimated` read from the WebP, `stickerSentTs`) -> `audioMessage` with mimetype exactly `audio/ogg; codecs=opus`, whole `seconds` (at least 1), no `ptt`, and a `streamingSidecar` (Baileys doesn't compute it; whatsauto.js does, see `streamingSidecar()`). No sound tag is added to the WebP's EXIF.

Baileys sets the stanza's `mediatype` from the message it is given, so the message is relayed with a top-level sticker (`<enc mediatype="sticker">`, type `media`, as WhatsApp sends it) and wrapped into `audioStickerMessage` only for encryption: by a `patchMessageBeforeSending` hook that whatsauto.js installs on its socket (`makeAudioStickerPatch()`), and, for retries that Baileys resends without that hook, by keeping it as `toAudioStickerRelayContent()`. Forwards go through the same hook.

Verified on real devices since 2.6.1: stickers sent this way play their sound on Android and iPhone, and replies to stickers with sound (within the 24 h cache window) keep the sound. When the audio can't be made, the usual `failMsg` / `mediaErrors` handling applies.

### Phone Numbers & JIDs
`phoneToJid` converts a phone number into a WhatsApp JID. Device suffixes (`:12`) are stripped; `@lid` (linked-identity) ids, group ids (including old dashed ids), `@newsletter`, broadcast and other server JIDs (e.g. `@hosted`, `@bot`) keep their server:

```ts
import { phoneToJid } from "whatsauto.js";

phoneToJid({ from: "6281234567890" });            // "6281234567890@s.whatsapp.net"
phoneToJid({ from: "0812-3456-7890" });           // "6281234567890@s.whatsapp.net" (default country code 62)
phoneToJid({ from: "+62 812 3456 7890" });        // "6281234567890@s.whatsapp.net"
phoneToJid({ from: "0123456789", countryCode: "60" }); // "60123456789@s.whatsapp.net"
phoneToJid({ from: "123456789012345@lid" });      // "123456789012345@lid"
```

### Groups
Group access lives on the client, so you never need `client.sock`:

```ts
const groups = await client.getGroups();              // every group the bot is in
const info = await client.getGroupInfo(groupJid);      // one group's metadata
const members = await client.getGroupParticipants(groupJid);
const admins = await client.getGroupAdmins(groupJid);

await client.isGroupAdmin(groupJid, msg.author);       // phone-number jid or @lid
await client.isBotGroupAdmin(groupJid);
await client.resolveJid("123456789@lid");              // → "628…@s.whatsapp.net" when known
client.getBotJids();                                   // { jid, lid }
```

Group data is cached (`getGroups()` for a minute, a single group for five minutes). The cache of a
group is dropped as soon as WhatsApp reports a change in it, and everything is dropped on
(re)connect. Pass `{ refresh: true }` to force a fresh fetch.

WhatsApp can address the same person by phone number or by `@lid` depending on the group. Members are
returned as `{ id, jid, lid, phoneNumber, isAdmin, isSuperAdmin }`: `id` is how WhatsApp names them in
that group (use it to mention), `jid` is the phone-number jid when it is known (use it to compare
people across chats).

### Group events
```ts
client.on("group-joined", async (e) => {
  // the bot was added (or a group was created with it)
  await e.replyWithText(`Hi everyone, I'm ${e.group?.subject ?? "here"}'s new bot!`);
});

client.on("group-member-added", async (e) => {
  // e.participants = members added, e.author = who added them, e.group = fresh group info
  const mentions = e.participants.map((p) => p.id);
  await e.replyWithText(`Welcome ${mentions.map((id) => "@" + id.split("@")[0]).join(", ")}!`, { mentions });
});

client.on("group-member-removed", (e) => {
  console.log(e.reason === "left" ? "someone left" : "someone was removed", e.participants);
});

client.on("group-member-promoted", (e) => { /* e.participants, e.author */ });
client.on("group-member-demoted", (e) => { /* e.participants, e.author */ });
client.on("group-left", (e) => { /* the bot is gone: e.reason, e.removedBy, e.group (last known) */ });
```

- One event per change, however many members it covers (adding 20 people is one event).
- The bot never appears in `group-member-added` / `group-member-removed`: it has `group-joined` and
  `group-left`. It can appear in promote / demote events.
- Events are delivered in the order they arrived, with `group` already refreshed (or `null` if
  WhatsApp didn't answer within 10 seconds).
- `group-member-update` still fires for every change, as before.

---

### Older messages of a chat (on demand)

WhatsApp only sends history when a device is linked (Baileys emits it as `messaging-history.set`; whatsauto.js
emits nothing for it). To load older messages of one chat later, ask the phone with the oldest message you have:

```js
client.on("history-messages", ({ requestId, messages }) => {
  for (const msg of messages) console.log(msg.key.id, msg.key.fromMe, msg.text); // parsed like incoming messages
});

const requestId = await client.fetchMessageHistory({
  chat: "6281234567890",                         // number or jid (@s.whatsapp.net, @g.us, @lid)
  oldest: { id: oldest.key.id, fromMe: oldest.key.fromMe, participant: oldest.key.participant, timestamp: Number(oldest.messageTimestamp) * 1000 },
  count: 50,                                     // 1-50
});
```

- The phone must be online; it may answer with fewer messages, none, or not at all (use a timeout).
- `requestId` is matched against WhatsApp's `peerDataRequestSessionId`, which may be `null`: fall back to the
  chat of the messages.
- History messages never fire `message`, `message-received`, ... and don't count in `health().received`.
- `client.parseMessage(raw)` parses any raw Baileys `WAMessage` the same way, without emitting events.

---

## 🏭 Gateways & multi-tenant apps

**Connection state.** `client.state` is `"idle" | "connecting" | "qr" | "connected" | "logged-out" | "stopped"`
(also the `state` event), with `client.lastQR`, `client.lastPairingCode` and `client.me`
(`{ jid, lid?, name? }`). `client.health()` adds uptime and counters; `heartbeat` events carry it.

**Errors you can act on.** Sends throw `AutoWAError` with a `code` and `retryable`:

| `code` | Meaning | Retry? |
| :--- | :--- | :--- |
| `NOT_CONNECTED` | the session is not connected right now | later |
| `NOT_ON_WHATSAPP` | the number has no WhatsApp account | no |
| `INVALID_NUMBER` | malformed number / jid | no |
| `RATE_LIMITED` | WhatsApp refused, too many messages | later, slower |
| `MEDIA_FETCH_FAILED` | media URL / upload failed (with `mediaErrors: "throw"`) | maybe |
| `LOGGED_OUT` | needs a new login | no |
| `UNKNOWN` | anything else | later |

```ts
try {
  await client.sendText({ to: "0812...", text: "Halo" });
} catch (error) {
  if (error instanceof AutoWAError && !error.retryable) markFailed(error.code);
  else retryLater();
}
```

**Credentials anywhere.** Implement `AuthStore` to keep sessions in a database, so a gateway can move
between hosts without new logins. Values are JSON text; keys are `"creds"`, `"<type>-<id>"` and
`"whatsauto-meta"`. `FileAuthStore` (default) and `MemoryAuthStore` are included.

```ts
import { AutoWA, AuthStore, loadSessions } from "whatsauto.js";

const sqlStore: AuthStore = {
  read: async (id, key) => (await db.get("SELECT value FROM wa_auth WHERE session=? AND key=?", id, key))?.value ?? null,
  write: async (id, key, value) => db.run("INSERT OR REPLACE INTO wa_auth(session,key,value) VALUES(?,?,?)", id, key, value),
  remove: async (id, key) => key ? db.run("DELETE FROM wa_auth WHERE session=? AND key=?", id, key) : db.run("DELETE FROM wa_auth WHERE session=?", id),
  list: async () => (await db.all("SELECT DISTINCT session FROM wa_auth WHERE key='creds'")).map((r) => r.session),
};

const client = new AutoWA("tenant-1", { authStore: sqlStore, sendQueue: { minDelayMs: 1500, maxDelayMs: 4000, perMinute: 20 } });
await loadSessions({ authStore: sqlStore }); // after a restart
```

**Same device on every reconnect.** The browser shown under *Linked devices* is chosen once per
session and kept in the auth store.

## 🧑‍💻 Development

Requires Node.js >= 20.

```bash
npm install       # install dependencies (uses the committed package-lock.json)
npm run build     # compile TypeScript to dist/
npm run typecheck # type-check without emitting
npm test          # build, then run the tests in test/*.test.mjs with Node's built-in test runner
npm run example   # build, then run example/single.js
```

Tests are plain ES modules (`test/*.test.mjs`) using `node:test` and import the compiled output from `../dist/`.

---

## 📄 License

This library is essentially a wrapper around Baileys and is provided for educational purposes. Use responsibly.
ISC License.
