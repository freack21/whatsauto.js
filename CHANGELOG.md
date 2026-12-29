# WhatsAuto.js

### v0.0.3

- add reaction message event in group and private chat
- add CHANGELOG

### v0.0.4

- add MessageComplete type
- add MessageComplete class

### v0.0.4-fix

- trying to fix MessageComplete class issue

### v0.0.4-alpha

- fix MessageComplete class issue

### v0.1.0

- add default export WhatsAuto

### v0.1.1

- fix sendSticker issue

### v0.1.2

- delete debug log at sendSticker issue

### v0.1.3

- handle error when fail create sticker

### v1.2.0

- migrate from callback to eventemitter for events

### v1.2.1

- update typing function

### v1.3.0

- add message deleted event

### v2.0.0

- **breaking:** upgrade to Baileys v7 (`@whiskeysockets/baileys@^7.0.0-rc.9`), which is ESM-only and requires Node.js >= 20
- **breaking:** the package is now ESM (`"type": "module"`) with an `exports` map; use `import` instead of `require`
- upgrade `pino` to v10, add `axios`
- example moved from `example/single.ts` to `example/single.js`

### v2.0.1

- remove leftover debug log
- docs: enhance README with detailed API documentation, features and updated quick start examples

### v2.0.2

- add `loadSessions` function to restore all saved sessions from the credentials directory
- add `session(sessionId)` and `sessionsList()` helpers

### v2.0.3

- add `deleteSession(sessionId)` to destroy a session and delete its credentials

### v2.0.4

- resolve the sender from whichever of `remoteJid` / `remoteJidAlt` is a WhatsApp jid (Baileys v7 LID support)
- improve story (`status@broadcast`) detection

### v2.0.5

- fix `msg.author` for group and story messages (prefer `participantAlt` over `participant`)

### v2.1.0

- fix: credentials are no longer deleted when reconnect retries are exhausted; only on logout
- fix: pairing code is requested once the socket is open (it always failed before) and login survives WhatsApp's restart request
- fix: retry limit applies to all transient disconnect reasons, including pairing; old sockets are cleaned up on reconnect
- fix: `destroy()` during a pending reconnect no longer revives the session; closed sockets skip `logout()`
- fix: all messages in a batch are processed in `messages.upsert` / `messages.update`
- fix: `phoneToJid` preserves `@lid`, `@newsletter`, hosted/bot jids and dashed group ids
- fix: `removeAllListeners()` without an event name removes all listeners
- fix: `message-updated` reports `"unknown"` instead of `"error"` for updates without a delivery status
- fix: sessions are removed from the registry on destroy; `loadSessions` skips duplicates and non-session files
- fix: typing/recording presence is reset even if the callback throws
- fix: `forwardMessage` throws instead of silently returning undefined
- fix: `downloadMedia` falls back to `.bin` for unknown mime types, creates missing folders and rejects paths escaping the cwd
- fix: sticker creation accepts URLs, cleans temp files and never throws on invalid media
- fix: `isAutoWAError` / `isValidationError` no longer match every Error
- perf: receiver existence checks are cached for 5 minutes (bounded to 1000 entries)
- types: `strictNullChecks` enabled; reply/react/forward/downloadMedia return types include `undefined`/`null`
- chore: replace jest with node:test, add CI, commit lockfile, remove unused deps
- chore(deps): require the latest Baileys (`^7.0.0-rc14`), add `npm run check:baileys` and Dependabot
- security: upgrade `file-type` to 21.3.4 (GHSA-5v7r-6r5c-r473, infinite loop on malformed media)

### v2.2.0

- feat: `autoRestart` option (default `true`): after a logout the credentials are removed and a new QR code / pairing code is generated automatically, and the client reconnects after 30s when retries run out instead of stopping
- feat: `logged-out` event

### v2.3.0

- feat: instance-level group access, no `client.sock` needed: `getGroups()`, `getGroupParticipants()`, `getGroupAdmins()`, `isGroupAdmin()`, `isBotGroupAdmin()`, `resolveJid()`, `getBotJids()`; `getGroupInfo()` accepts `{ refresh }`
- feat: group metadata is cached (dropped per group on every group event, and on reconnect); `isExist` / `getGroupInfo` use the cache instead of asking WhatsApp each time
- feat: group events `group-joined`, `group-left`, `group-member-added`, `group-member-removed` (`reason: "left" | "removed"`), `group-member-promoted`, `group-member-demoted`; events are ordered and carry normalized participants (phone-number jid + `@lid`), the author and fresh group info
- `group-member-update` is unchanged
- fix: a group created while `getGroups()` was running is no longer missing from the next call; a bot removed from a group is forgotten by the receiver cache and can be announced again when re-added; the bot is recognised by its `@lid` even when the login doesn't report it

### v2.3.1

- fix: the session (`wa_creds/<id>`) is saved atomically (temporary file, flush, rename), so a process killed while saving can no longer leave a truncated key file. Those showed up as `Bad MAC` / `failed to decrypt` and messages missing on other devices. The folder and file layout are unchanged, existing sessions keep working
- fix: a corrupted session file is reported in the log (`[auth] ... is corrupted`) instead of being ignored silently; `creds.json` keeps a `creds.json.bak` and falls back to it, so one bad file no longer means a new login
- fix: sent messages are kept for 24 hours (max 2000) and given to Baileys' `getMessage`, so a device that asks for a message again later than Baileys' own 5-minute cache is still answered

### v2.3.2

- fix: media whose message carries a `url` on the placeholder host `a.whatsapp.net` (some stickers, voice notes and images) failed to download with `ENOTFOUND`; the download now uses the message's `directPath` on WhatsApp's default media host (backport of Baileys master #2900, not yet in a Baileys release)
- Baileys stays on the latest release, `7.0.0-rc14`. The other unreleased Baileys fix (#2741, `WIN32` → `WIN_HYBRID`) does not affect whatsauto.js: Baileys only advertises that sub-platform for a `Desktop` browser with full history sync, and whatsauto.js uses Chrome / Firefox / Safari (all three get a QR code with the current WhatsApp Web version)

### v2.3.3

- fix: new logins failed with `Connection Status : 405` before any QR / pairing code. WhatsApp refuses the WhatsApp Web version Baileys ships and publishes (`2.3000.1043857760`); the current version is now read from web.whatsapp.com (`fetchLatestWaWebVersion`), falling back to Baileys' published one. A 405 also forgets the cached version, so the retry uses the current one
- 2.3.2 was published without this fix

### v2.4.0

- feat: pluggable credential storage: `authStore` option with the `AuthStore` interface (`read`, `write`, `remove`, `list`); `FileAuthStore` (default, same files as before) and `MemoryAuthStore` included; `loadSessions({ authStore })` and `loadSessionNames(store)` read any store
- feat: coded errors: `AutoWAError.code` (`NOT_CONNECTED`, `NOT_ON_WHATSAPP`, `INVALID_NUMBER`, `RATE_LIMITED`, `MEDIA_FETCH_FAILED`, `LOGGED_OUT`, `UNKNOWN`) and `retryable`; sends fail fast with `NOT_CONNECTED` while the session is not connected; `toAutoWAError()` maps Baileys errors
- feat: readable state: `client.state` + `state` event, `lastQR`, `lastPairingCode`, `me`; `health()` with uptime and sent / failed / received counters; `heartbeat` event (`heartbeatMs`)
- feat: local numbers: `phoneToJid` turns `0812…` into `62812…` (also `(0812) …`, `0062…`); `defaultCountryCode` option, `setDefaultCountryCode()` and `countryCode` in `phoneToJid`
- feat: the browser fingerprint is chosen once per session and stored with the credentials, instead of a random one on every reconnect
- feat: `sendQueue: { minDelayMs, maxDelayMs, perMinute }` paces a session's sends; `humanize: true` shows "typing…" first
- feat: numbers checked with WhatsApp are cached for 24 h (`receiverCacheTtlMs`, 5000 entries) instead of 5 minutes
- feat: `stop()` (keeps the device linked) and `logout()` (unlinks it, deletes credentials); `destroy()` is deprecated but unchanged
- feat: `logger` option: log through your pino logger; Baileys warnings go to a child of it
- feat: `mediaErrors: "throw"` throws coded errors for failed media instead of replying `failMsg`
- chore: Baileys 7.0.0 (first stable v7), pinned with `~`

### v2.5.0

- feat: `mimetype` option on `sendImage`, `sendVideo`, `sendAudio`, `sendDocument` and `sendSticker`, passed to WhatsApp as is, so WebP images, MOV videos, MP3 / M4A audio and other formats no longer have to go out as documents. Without it the payload is the same as before (Baileys' `image/jpeg`, `video/mp4`, `image/webp`). Nothing is transcoded
- feat: `sendAudio` detects MP3 (`audio/mpeg`), M4A (`audio/mp4`), AAC, AMR, WAV, WebM and FLAC from the buffer or the file extension when `mimetype` is not set; Ogg and unknown files keep `audio/ogg; codecs=opus`. `ptt` is an alias of `voiceNote`
- feat: `sendVideo({ gifPlayback: true })` plays a video as a GIF
- feat: `sendDocument({ fileName, mimetype })`: `fileName` is the name the recipient sees (`filename` still works); `mimetype` covers names without an extension
- feat: `sendSticker({ sticker })` / `replyWithSticker()` also take a WebP URL or local path, sent as is
- feat: incoming messages (and `quotedMessage`) have `mediaInfo`: `{ type, mimetype, fileName, fileSize, seconds, width, height, ptt, gifPlayback, isAnimated }` (`null` without media), so the real document name, voice notes, GIFs and animated stickers can be told apart; `getMediaInfo()` and `detectAudioMimetype()` are exported
- chore: Baileys 7.0.1, pinned with `~`. Its only change: WhatsApp's `<status>` stanzas (contacts' status updates) are now processed and acked; an unacked one could stall the offline backlog and every live message and receipt behind it. These updates may now reach `story` / `story-received` listeners more often

### v2.6.0

- feat: stickers with sound (`audioStickerMessage`) arrive as normal stickers (`hasMedia`, `mediaInfo.type` `"sticker"`, `downloadMedia()` gives the WebP), also when quoted or inside an ephemeral message; `msg.message` is rewritten to `{ stickerMessage: { ..., audioMessage } }`. The nested and sibling shapes and a bare `stickerMessage.audioMessage` are all accepted, as the live structure is unconfirmed
- feat: `stickerAudio` (`{ mimetype, fileSize, seconds }`, `null` for other messages) and `downloadStickerAudio(opts?)` (same options as `downloadMedia`, default file `my_sticker_audio.<ext>`, throws `AutoWAError` without sticker audio) on incoming and quoted messages; `msg.forward()` keeps the sound
- feat (experimental): `sendSticker({ audio, audioMaxSeconds })` / `replyWithSticker` send a sticker with sound: audio or video input (or `audio: true` for the sound of `media`) converted to Ogg/Opus with ffmpeg, cut to 10 s by default, both parts uploaded and relayed as `audioStickerMessage`. Unverified on real devices: WhatsApp may reject it or show a plain sticker
- feat: exported helpers `unwrapAudioSticker`, `getStickerAudio`, `getStickerAudioMessage`, `buildAudioStickerContent`, `buildAudioStickerMessage`, `STICKER_AUDIO_MIMETYPE`, `STICKER_AUDIO_MAX_SECONDS`
- chore: Baileys 7.2.0, pinned with `~`. No public API was removed. The protobuf types now come from `protococktail` (still reachable as `proto` from Baileys); `sharp` is no longer installed by Baileys, so install it yourself if you rely on Baileys image thumbnails. Message secrets are kept by Baileys itself, uploads that stall for 60 s move to the next host (`mediaUploadTimeoutMs`), and profile picture updates report the contact or group whose picture changed

### v2.6.1

- fix: a reply to a sticker with sound now has its sound: WhatsApp quotes only the sticker, so each session remembers the sound of the stickers with sound it receives or sends (`client.soundStickers`, a `SoundStickerCache`: in memory, 1000 entries, 24 h, by message id and by the sticker's `fileSha256`) and adds it back to `quotedMessage` (`stickerAudio`, `downloadStickerAudio()`, `forward()`). Stickers not seen by the running process within 24 h stay without sound; `soundStickers.remember(id, stickerMessage)` seeds it
- fix: sending stickers with sound: the stanza now says `<enc mediatype="sticker">` / type `media` (it had no mediatype and type `text`): the message is relayed with a top-level `stickerMessage` and wrapped into `audioStickerMessage` by a `patchMessageBeforeSending` hook on the socket (also for forwards and the copy for your own devices) and, for Baileys' per-device retries, which skip that hook, by the stored message itself
- fix: the sound part is built as working clients do: mimetype exactly `audio/ogg; codecs=opus`, whole `seconds` (>= 1), no `ptt`, a `streamingSidecar` (computed from the upload, used only when the re-encryption matches `fileEncSha256`), `isAnimated` read from the WebP and `stickerSentTs` on the sticker. `audioMaxSeconds` is capped at 10 and sounds over 1 MB are refused; a sticker URL / path is read before upload
- fix: `msg.forward()` of a sticker with sound sends the unwrapped form (wrapped on the wire by the hook) instead of the raw wrapper
- change: `buildAudioStickerMessage()` returns the unwrapped form `{ stickerMessage: { ..., audioMessage }, messageContextInfo }` (it returned the `audioStickerMessage` wrapper) and sets `stickerSentTs`; `buildAudioStickerContent()` still returns the wrapper
- feat: exported `wrapAudioSticker`, `makeAudioStickerPatch`, `toAudioStickerRelayContent`, `streamingSidecar`, `encryptMedia`, `audioStreamingSidecar`, `isAnimatedWebp`, `SoundStickerCache`, `STICKER_AUDIO_MAX_BYTES`

### v2.7.0

- docs: stickers with sound are no longer marked experimental: sending, replies and receiving were verified on Android and iPhone with 2.6.1
- feat: video notes (round "instant videos", `ptvMessage`) are media: `hasMedia`, `mediaType` / `mediaInfo.type` `"video"`, the caption as `text`, `downloadMedia()` gives the MP4 (`video/mp4` when no MIME type is sent), `toSticker()`; also inside ephemeral / view once messages and in `quotedMessage`
- feat: `mediaInfo.ptv` (`IWAutoMediaInfo.ptv`): `true` for a video note, `false` for every other media
- feat: `sendVideo({ ptv: true })` (alias `videoNote: true`) and `replyWithVideo(media, { ptv: true })` send a video note through Baileys' `ptv` flag; the caption (`text`) is dropped, as WhatsApp shows none on video notes, and `gifPlayback` is ignored. Nothing is transcoded: WhatsApp expects a square MP4 of up to 60 s. To a channel (`@newsletter`) Baileys 7.2.0 uploads it as a channel video note (`ptvMessage` too)
- fix: `msg.forward()` / `forwardMessage()` of a video note sends just its `ptvMessage` (exported as `forwardableVideoNote()`): it stays a video note and is labelled forwarded. With the received `messageContextInfo` first, Baileys marked that field instead and kept the original `contextInfo` (quote, mentions)

### v2.7.1

- fix: stickers made from a video or GIF (`toSticker()`, `sendSticker({ media })`, `makeWebpBuffer`) keep at most the first 8 s (`STICKER_VIDEO_MAX_SECONDS`) and are brought under WhatsApp's 500 KB limit for animated stickers (`STICKER_ANIMATED_MAX_BYTES`): lossy WebP, looping, no audio, quality, frame rate and then size lowered step by step until it fits (the smallest result is used if none does). A 24 s TikTok video made an 8.3 MB sticker before. Images are converted as before
- chore: Baileys 7.2.1 (`~7.2.1`). Baileys now unwraps `audioStickerMessage` in `normalizeMessageContent` and sets `mediatype="sticker"` for it; sending stickers with sound is unchanged

### v2.8.0

- feat: `fetchMessageHistory({ chat, oldest, count })` asks the phone for older messages of one chat (before `oldest`: its `id`, `fromMe`, `participant` in groups and WhatsApp time in ms or a `Date`; `count` 1-50, default 50, `HISTORY_MAX_COUNT`) and returns the request id. Throws `ValidationError` on a missing chat / id / time and `AutoWAError` when not connected
- feat: `history-messages` event (`IWAutoHistoryMessages`: `sessionId`, `requestId` = WhatsApp's `peerDataRequestSessionId` or `null`, `syncType`, `messages`) for on-demand history answers only (`HistorySyncType.ON_DEMAND`); the history WhatsApp sends on linking is still not emitted. Messages are parsed like incoming ones (text, media and downloader, quote, reply helpers, `fromMe`), never fire the live message events and don't count in `health().received`; an empty answer is emitted too
- feat: `parseMessage(raw)` parses a raw Baileys `WAMessage` the same way, without emitting anything (needs a connection)
- chore: Baileys 7.2.3 (`~7.2.3`): WhatsApp Web version update and business agent / chat assignment APIs; no change for whatsauto.js

### v2.9.0

- feat: `syncFullHistory` session option: Baileys also processes `FULL` history syncs (it skips them by default) and a new link is a "Desktop" browser, so the phone sends its full chat history on linking. It arrives through Baileys' `messaging-history.set` on `client.sock`; sessions linked before keep their browser
- chore: Baileys 7.3.1 (`~7.3.1`): sticker packs, scheduled messages, HTTP agent / proxy options, and a 256 MB cap on unpacking history syncs; no change for whatsauto.js
