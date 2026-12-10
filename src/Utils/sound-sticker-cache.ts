import type { proto } from "@whiskeysockets/baileys";

/** Base64 of a `fileSha256` (bytes, or a base64 string as kept in JSON), `null` without one. */
const sha256Key = (value: Uint8Array | string | null | undefined): string | null => {
  if (!value) return null;
  if (typeof value === "string") return value || null;
  return value.length ? Buffer.from(value).toString("base64") : null;
};

interface Entry {
  audioMessage: proto.Message.IAudioMessage;
  /** the sticker's fileSha256 (base64) */
  sha: string | null;
  at: number;
}

/**
 * The sound of recently seen stickers with sound, so a reply to one can be given its sound back:
 * WhatsApp quotes only the visual part (a `stickerMessage` without `audioMessage`). Kept in memory
 * per session, by message id and by the sticker's `fileSha256` (base64), bounded (oldest entries
 * evicted) and expiring. Entries hold media keys: never log them.
 */
export class SoundStickerCache {
  private byId = new Map<string, Entry>();
  private bySha = new Map<string, Entry>();

  constructor(
    private readonly maxEntries = 1000,
    private readonly ttlMs = 24 * 60 * 60 * 1000
  ) {}

  /**
   * Remember the sound of a sticker (ignored without an `audioMessage`). `id` is the message id
   * (optional); the sticker's `fileSha256` is the other key. Apps can seed the cache with this,
   * e.g. from their own message store after a restart.
   */
  remember(id: string | null | undefined, stickerMessage: proto.Message.IStickerMessage | null | undefined, at = Date.now()) {
    const audio = stickerMessage?.audioMessage;
    if (!audio) return;
    const { contextInfo: _ignored, ...audioMessage } = audio;
    const entry: Entry = { audioMessage, sha: sha256Key(stickerMessage.fileSha256), at };
    if (id) this.put(this.byId, id, entry);
    if (entry.sha) this.put(this.bySha, entry.sha, entry);
  }

  /**
   * The sound of a quoted sticker: by message id first (only when its `fileSha256` agrees), then
   * by `fileSha256`. A copy, `null` when unknown or expired.
   */
  lookup(
    id: string | null | undefined,
    fileSha256: Uint8Array | string | null | undefined
  ): proto.Message.IAudioMessage | null {
    const sha = sha256Key(fileSha256);
    const byId = id ? this.fresh(this.byId, id) : null;
    const entry = byId && (!sha || !byId.sha || byId.sha === sha) ? byId : sha ? this.fresh(this.bySha, sha) : null;
    return entry ? { ...entry.audioMessage } : null;
  }

  /** Number of entries (by id and by fileSha256). */
  get size() {
    return this.byId.size + this.bySha.size;
  }

  clear() {
    this.byId.clear();
    this.bySha.clear();
  }

  private fresh(map: Map<string, Entry>, key: string): Entry | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > this.ttlMs) {
      map.delete(key);
      return null;
    }
    return entry;
  }

  private put(map: Map<string, Entry>, key: string, entry: Entry) {
    map.delete(key); // keeps Map order = age order
    map.set(key, entry);
    const oldest = Date.now() - this.ttlMs;
    for (const [k, e] of map) {
      if (map.size <= this.maxEntries && e.at >= oldest) break;
      map.delete(k);
    }
  }
}
