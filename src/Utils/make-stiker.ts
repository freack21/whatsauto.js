import fs from "fs";
import { IStickerOptions } from "../Types/index.js";
import { randomBytes } from "crypto";
import { fileTypeFromBuffer } from "file-type";
import webpmux from "node-webpmux";
import { tmpdir } from "os";
import { ensureDir, remove } from "fs-extra";
import { join } from "path";
import Ffmpeg from "fluent-ffmpeg";
import { getBuffer } from "./helper.js";
import { STICKER_AUDIO_MAX_SECONDS } from "./audio-sticker.js";

const { Image } = webpmux;

const getRandomName = (ext: string) => `${Math.random().toString(36).slice(2)}.${ext}`;

/** A Buffer, an http(s) URL or a local file path as a Buffer; `null` when it can't be read. */
export const loadMedia = async (media: string | Buffer | null | undefined): Promise<Buffer | null> => {
  let mediaBuffer: Buffer | null = null;
  try {
    if (Buffer.isBuffer(media)) {
      mediaBuffer = media;
    } else if (typeof media == "string") {
      if (/^https?:\/\//i.test(media)) {
        mediaBuffer = await getBuffer(media);
      } else if (fs.existsSync(media) && fs.statSync(media).isFile()) {
        mediaBuffer = fs.readFileSync(media);
      }
    }
  } catch {
    mediaBuffer = null;
  }
  return mediaBuffer && mediaBuffer.length ? mediaBuffer : null;
};

export const makeWebpBuffer = async (options: IStickerOptions): Promise<Buffer | null> => {
  const { media, pack = "", author = "" } = options ?? ({} as IStickerOptions);

  if (!media) return null;

  const mediaBuffer = await loadMedia(media);
  if (!mediaBuffer) return null;

  const data: string = JSON.stringify({
    "sticker-pack-id": generateStickerID(),
    "sticker-pack-name": pack,
    "sticker-pack-publisher": author,
    emojis: ["🐾"],
  });

  const exif = Buffer.concat([
    Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]),
    Buffer.from(data, "utf-8"),
  ]);
  exif.writeUIntLE(new TextEncoder().encode(data).length, 14, 4);

  const getStickerBuffer = async (buffer: Buffer): Promise<Buffer> => {
    const img = new Image();
    await img.load(buffer);
    img.exif = exif;
    return await img.save(null);
  };

  let tempDir: string | null = null;
  try {
    const type = await fileTypeFromBuffer(mediaBuffer);
    if (!type?.mime) return null;

    if (type.mime.includes("webp")) {
      return await getStickerBuffer(mediaBuffer);
    }

    tempDir = join(tmpdir(), `webp_${Math.random().toString(36).slice(2)}`);
    await ensureDir(tempDir);

    const inputName = join(tempDir, getRandomName(type.ext));
    const webpName = join(tempDir, getRandomName("webp"));
    fs.writeFileSync(inputName, mediaBuffer);

    const converted = await new Promise<boolean>((resolve) => {
      Ffmpeg(inputName)
        .on("error", () => resolve(false))
        .on("end", () => resolve(true))
        .addOutputOptions([
          "-vcodec",
          "libwebp",
          "-filter_complex",
          "[0:v] fps=15,scale=512:512:force_original_aspect_ratio=decrease:eval=frame,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=white@0.0,split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse",
        ])
        .toFormat("webp")
        .save(webpName);
    });

    if (!converted || !fs.existsSync(webpName)) return null;
    return await getStickerBuffer(fs.readFileSync(webpName));
  } catch {
    return null;
  } finally {
    if (tempDir) await remove(tempDir).catch(() => {});
  }
};

export const generateStickerID = (): string => `whatsauto.js|${randomBytes(16).toString("hex")}`;

/**
 * The sound for a sticker with sound (experimental): the audio track of an audio or video file
 * (Buffer, http(s) URL or local path) as mono 48 kHz Ogg/Opus, WhatsApp's voice note format, cut
 * to `maxSeconds` (default `STICKER_AUDIO_MAX_SECONDS`, 10 s). Needs ffmpeg with libopus.
 * Resolves to `null` when the media can't be read, has no audio track or ffmpeg fails.
 */
export const makeStickerAudioBuffer = async (
  media: string | Buffer | null | undefined,
  { maxSeconds = STICKER_AUDIO_MAX_SECONDS }: { maxSeconds?: number } = {}
): Promise<Buffer | null> => {
  const mediaBuffer = await loadMedia(media);
  if (!mediaBuffer) return null;
  const seconds = Number.isFinite(maxSeconds) && maxSeconds > 0 ? maxSeconds : STICKER_AUDIO_MAX_SECONDS;

  let tempDir: string | null = null;
  try {
    const type = await fileTypeFromBuffer(mediaBuffer);
    tempDir = join(tmpdir(), `stkaudio_${Math.random().toString(36).slice(2)}`);
    await ensureDir(tempDir);

    const inputName = join(tempDir, getRandomName(type?.ext ?? "bin"));
    const outputName = join(tempDir, getRandomName("ogg"));
    fs.writeFileSync(inputName, mediaBuffer);

    const converted = await new Promise<boolean>((resolve) => {
      Ffmpeg(inputName)
        .on("error", () => resolve(false))
        .on("end", () => resolve(true))
        .noVideo()
        .addOutputOptions(["-map", "0:a:0", "-t", String(seconds), "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "64k"])
        .toFormat("ogg")
        .save(outputName);
    });

    if (!converted || !fs.existsSync(outputName)) return null;
    const out = fs.readFileSync(outputName);
    return out.length ? out : null;
  } catch {
    return null;
  } finally {
    if (tempDir) await remove(tempDir).catch(() => {});
  }
};
