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

/** Longest animation taken from a video or GIF for a sticker (seconds; WhatsApp plays up to about 10). */
export const STICKER_VIDEO_MAX_SECONDS = 8;

/** Size an animated sticker is brought under (WhatsApp's limit for animated stickers, 500 KB). */
export const STICKER_ANIMATED_MAX_BYTES = 500 * 1024;

/** Encoding tried in order for an animated sticker, until the WebP fits STICKER_ANIMATED_MAX_BYTES. */
const ANIMATED_STEPS = [
  { fps: 15, quality: 75, size: 512 },
  { fps: 15, quality: 50, size: 512 },
  { fps: 12, quality: 35, size: 512 },
  { fps: 10, quality: 25, size: 384 },
  { fps: 8, quality: 20, size: 320 },
] as const;

const isMovingMime = (mime: string) => mime.startsWith("video/") || mime === "image/gif";

/** Lossy animated WebP on a transparent 512x512 canvas (content scaled to `size`), no audio, looping. */
const animatedWebpOptions = ({ fps, quality, size }: (typeof ANIMATED_STEPS)[number]) => [
  "-t",
  String(STICKER_VIDEO_MAX_SECONDS),
  "-an",
  "-vf",
  `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
  "-vcodec",
  "libwebp",
  "-lossless",
  "0",
  "-q:v",
  String(quality),
  "-compression_level",
  // 6 is about five times slower for ~5% smaller files
  "4",
  "-loop",
  "0",
];

const runFfmpeg = (input: string, output: string, options: string[]) =>
  new Promise<boolean>((resolve) => {
    Ffmpeg(input)
      .on("error", () => resolve(false))
      .on("end", () => resolve(true))
      .addOutputOptions(options)
      .toFormat("webp")
      .save(output);
  });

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

    if (!isMovingMime(type.mime)) {
      const converted = await runFfmpeg(inputName, webpName, [
        "-vcodec",
        "libwebp",
        "-filter_complex",
        "[0:v] fps=15,scale=512:512:force_original_aspect_ratio=decrease:eval=frame,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=white@0.0,split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse",
      ]);
      if (!converted || !fs.existsSync(webpName)) return null;
      return await getStickerBuffer(fs.readFileSync(webpName));
    }

    // a video / GIF: at most STICKER_VIDEO_MAX_SECONDS, then lower quality until it fits WhatsApp's limit
    let smallest: Buffer | null = null;
    for (let i = 0; i < ANIMATED_STEPS.length; i++) {
      if (!(await runFfmpeg(inputName, webpName, animatedWebpOptions(ANIMATED_STEPS[i]))) || !fs.existsSync(webpName)) continue;
      const webp = fs.readFileSync(webpName);
      if (!smallest || webp.length < smallest.length) smallest = webp;
      if (webp.length <= STICKER_ANIMATED_MAX_BYTES) break;
      // far too large: the next step won't be enough, skip it
      if (webp.length > 2 * STICKER_ANIMATED_MAX_BYTES) i++;
    }
    if (!smallest) return null;
    return await getStickerBuffer(smallest);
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
