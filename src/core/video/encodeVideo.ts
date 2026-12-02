import {
  type CropFrame,
  DEFAULT_FIT,
  type FitMode,
  STICKER_LIMITS,
  type StickerBackground,
} from "../../config/limits.js";
import { ffmpegPath, run } from "../../utils/ffmpeg.js";
import { adjustFilters, type FrameAdjust } from "../frame/adjust.js";
import { buildFitFilter } from "../frame/fit.js";
import { OVERLAY_OUT, overlayGraph } from "../frame/overlay.js";

export interface EncodeVideoOptions {
  input: string;
  output: string;
  /** Segment start (s). */
  startSec: number;
  /** Segment length (s); caller is responsible for clamping to source. */
  durationSec: number;
  fps?: number;
  /** libwebp quality 0–100. */
  quality?: number;
  fit?: FitMode;
  background?: StickerBackground;
  /** "crop" only: position + zoom. */
  crop?: CropFrame;
  size?: number;
  /**
   * Side (px) of the image the canvas is drawn from. Below `size`, the frame is
   * framed at this size and scaled up: same 512 canvas, less detail, far fewer
   * bytes (a sticker shows at ~190 px in the chat, so it's barely visible).
   */
  detail?: number;
  /**
   * "input" (default): fast keyframe seek before decoding, right for videos.
   * "output": decode from the start, then trim. Required for animated WebP,
   * whose demuxer breaks with input seeking (libwebp_anim then fails).
   */
  seek?: "input" | "output";
  /** Repeat the input until `durationSec` (a short GIF stretched to its sound's length). */
  loop?: boolean;
  /** Transparent PNG drawn over every frame (meme text), any size: scaled to the canvas. */
  overlay?: string;
  /** Color look and mirror, applied before framing. */
  adjust?: FrameAdjust;
  /**
   * Reuse unchanged blocks between frames (conditional replenishment). Only
   * for fully OPAQUE stickers: ffmpeg's implementation drops the alpha of
   * the first frame (transparent padding turns black).
   */
  replenish?: boolean;
  signal?: AbortSignal;
}

/** Build the -vf chain. Exported for unit testing. */
export function buildVideoFilter(
  fit: FitMode,
  fps: number,
  size: number,
  background?: StickerBackground,
  crop?: CropFrame,
  detail = size,
): string {
  if (detail >= size) return [`fps=${fps}`, ...buildFitFilter(fit, size, background, crop)].join(",");
  const d = Math.max(16, Math.round(detail / 2) * 2);
  return [`fps=${fps}`, ...buildFitFilter(fit, d, background, crop), `scale=${size}:${size}:flags=bicubic`].join(",");
}

const REPLENISH_FORMAT = "yuv420p";

/** Build the full ffmpeg arg list. Exported for unit testing. */
export function buildVideoArgs(opts: EncodeVideoOptions): string[] {
  const fps = opts.fps ?? STICKER_LIMITS.defaultFps;
  const quality = opts.quality ?? 75;
  const size = opts.size ?? STICKER_LIMITS.size;
  const fit = opts.fit ?? DEFAULT_FIT;
  const trim = ["-ss", String(opts.startSec), "-t", String(opts.durationSec)];
  // `loop` repeats the decoded frames (works for GIF and animated WebP; -stream_loop
  // hangs on the WebP decoder); the output -t then cuts it to the sound's length.
  const chain =
    (opts.loop ? "loop=loop=-1:size=32767," : "") +
    adjustFilters(opts.adjust)
      .map((f) => `${f},`)
      .join("") +
    buildVideoFilter(fit, fps, size, opts.background, opts.crop, opts.detail);
  const overlay = opts.overlay ? ["-i", opts.overlay] : [];

  return [
    "-hide_banner",
    "-v",
    "error",
    "-y",
    // Output seeking goes after every input (before them it would apply to the overlay).
    ...(opts.seek === "output" ? ["-i", opts.input, ...overlay, ...trim] : [...trim, "-i", opts.input, ...overlay]),
    // Conditional replenishment only works on YUV frames (with RGBA ffmpeg
    // silently ignores it), so those encodes get YUV; the rest keep RGBA.
    ...(opts.overlay
      ? ["-filter_complex", overlayGraph(chain, size, opts.replenish ? REPLENISH_FORMAT : "rgba"), "-map", OVERLAY_OUT]
      : ["-vf", opts.replenish ? `${chain},format=${REPLENISH_FORMAT}` : chain]),
    "-an",
    // Constant frame rate → uniform frame durations (variable ones get rejected by WhatsApp).
    "-fps_mode",
    "cfr",
    "-c:v",
    "libwebp_anim",
    "-lossless",
    "0",
    // "picture" tuning (SNS/filter): ~5–10 % smaller at the same PSNR vs the
    // default, at no extra encode time → the fps optimizer fits more frames.
    // (compression_level 6 saves similar but encodes ~50× slower; pre-denoise
    // measured no gain.)
    "-preset",
    "picture",
    "-quality",
    String(quality),
    // Conditional replenishment: blocks that barely changed since the last
    // frame are kept from it (transparent in the new frame) instead of being
    // re-encoded, so the bytes go to what moves. Measured at the same 470 KB:
    // SSIM 0.46 → 0.64 (10 s busy clip, now at 20 fps instead of 15) and
    // 0.83 → 0.91 (calm 5 s scene). 16 px blocks beat 8 and 32; threshold 5
    // scores like 10 while leaving fewer stale blocks behind moving edges.
    ...(opts.replenish ? ["-cr_threshold", "5", "-cr_size", "16"] : []),
    "-compression_level",
    "4",
    "-loop",
    "0",
    "-f",
    "webp",
    opts.output,
  ];
}

/** Long clips need more time than run()'s 2-minute default. */
export const encodeTimeoutMs = (durationSec: number): number => Math.max(120_000, durationSec * 3_000);

export async function encodeVideo(opts: EncodeVideoOptions): Promise<void> {
  await run(ffmpegPath(), buildVideoArgs(opts), { timeoutMs: encodeTimeoutMs(opts.durationSec), signal: opts.signal });
}
