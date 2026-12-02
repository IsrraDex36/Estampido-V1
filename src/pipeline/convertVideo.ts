import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_FIT, STICKER_LIMITS } from "../config/limits.js";
import { throwIfCancelled } from "../core/errors.js";
import { fitFpsFirst } from "../core/optimize/fpsFirst.js";
import { hasAlphaChannel, type MediaInfo } from "../core/probe/probe.js";
import { encodeVideo } from "../core/video/encodeVideo.js";
import { resolveSegment } from "../core/video/segment.js";
import { totalDurationMs } from "../core/webp/inspect.js";
import {
  assertMaxDuration,
  availableAfter,
  extractSound,
  finalizeWebp,
  kb,
  prepareMetadata,
  validateReplacement,
} from "./shared.js";
import type { ConvertOptions, ConvertResult } from "./types.js";

/**
 * Video or animated source (GIF / animated WebP) → animated WebP ≤ 500 KB
 * + optional Opus track.
 * - video: sound = same segment of the video, or a replacement file.
 * - animated: no own sound; with a file, the sound may be longer than the
 *   animation (the sticker loops), up to `durationSec` (default 5 s).
 */
export async function convertAnimated(
  opts: ConvertOptions,
  source: MediaInfo,
  kind: "video" | "animated",
): Promise<ConvertResult> {
  const t0 = performance.now();
  const warnings: string[] = [];
  const name = opts.name ?? "sticker";
  const maxBytes = opts.maxBytes ?? STICKER_LIMITS.maxAnimatedBytes;
  assertMaxDuration(opts.durationSec, STICKER_LIMITS.maxDurationSec, "El sticker animado");

  const audioMode = opts.audio ?? "source";
  const replacement = typeof audioMode === "object" ? await validateReplacement(audioMode, opts.signal) : null;
  const { metadata, exif, overhead } = prepareMetadata(opts.metadata);

  // «Whole video» (no duration given) = as much as WhatsApp animates (10 s), not 3 min:
  // longer stickers freeze in the chat while their sound keeps going.
  const max = STICKER_LIMITS.whatsappMaxAnimationSec;
  const fullLength = opts.fullLength === true && opts.durationSec === undefined;
  const segment = resolveSegment(source.durationSec, opts.startSec, fullLength ? max : opts.durationSec);
  if (fullLength && kind === "video" && source.durationSec - (opts.startSec ?? 0) > max + 0.05) {
    warnings.push(
      `Se usaron ${max} s desde el inicio (lo que WhatsApp anima). Para otro tramo, indica inicio y duración.`,
    );
  }
  if (kind === "video" && opts.durationSec !== undefined && segment.durationSec < opts.durationSec) {
    warnings.push(`Duración recortada a ${segment.durationSec.toFixed(2)} s (fin del video).`);
  }

  // Never upsample: duplicated frames get merged by libwebp_anim into uneven
  // frame durations (e.g. 10 fps GIF at 15 fps → 67/133 ms).
  const maxFps = source.fps > 0 ? Math.max(1, Math.floor(source.fps)) : Number.POSITIVE_INFINITY;

  // Sound length decided up front: a looping source (GIF/animated WebP) is
  // stretched to it, so picture and sound start and end together in WhatsApp
  // instead of drifting on every loop (up to the 10 s WhatsApp animates).
  const loops = kind === "animated" || opts.loops === true;
  const soundStart = typeof audioMode === "object" ? (audioMode.startSec ?? 0) : 0;
  const soundSec =
    replacement && typeof audioMode === "object"
      ? Math.min(
          loops ? (opts.durationSec ?? (fullLength ? max : STICKER_LIMITS.defaultDurationSec)) : segment.durationSec,
          audioMode.durationSec ?? Number.POSITIVE_INFINITY,
          availableAfter(replacement, soundStart),
        )
      : null;
  const stretch =
    kind === "animated" && soundSec !== null && soundSec > segment.durationSec + 0.05
      ? Math.min(soundSec, STICKER_LIMITS.whatsappMaxAnimationSec)
      : null;
  const animSec = stretch ?? segment.durationSec;

  // Fully opaque output (video without alpha, filling the square or padded
  // with a color/blur) → conditional replenishment: much better quality per
  // byte. Transparent padding / transparent GIFs keep the plain encoder.
  const fit = opts.fit ?? DEFAULT_FIT;
  const replenish =
    kind === "video" &&
    !hasAlphaChannel(source.pixFmt) &&
    (fit === "crop" || (opts.background !== undefined && opts.background !== "transparent"));

  const webpPath = join(opts.outDir, `${name}.webp`);
  const probePath = join(opts.outDir, `${name}.probe.webp`);
  const fitted = await fitFpsFirst(
    async (req) => {
      const output = req.final ? webpPath : probePath;
      await encodeVideo({
        input: opts.input,
        output,
        startSec: segment.startSec,
        durationSec: req.durationSec,
        fit,
        background: opts.background,
        replenish,
        crop: opts.crop,
        quality: req.quality,
        fps: req.fps,
        detail: req.detail,
        seek: kind === "animated" ? "output" : "input",
        loop: stretch !== null,
        overlay: opts.overlay,
        adjust: opts.adjust,
        signal: opts.signal,
      });
      return (await stat(output)).size;
    },
    {
      durationSec: animSec,
      maxFps: Math.min(STICKER_LIMITS.defaultFps, maxFps),
      standardFps: STICKER_LIMITS.standardFps,
      minFps: STICKER_LIMITS.minFps,
      maxBytes: maxBytes - overhead,
    },
  ).finally(() => rm(probePath, { force: true }));
  if (fitted.belowStandard) {
    warnings.push(
      `Para entrar en ${kb(maxBytes)} bajó a ${fitted.fps} fps (el estándar es ${STICKER_LIMITS.standardFps}–${STICKER_LIMITS.defaultFps}). Para que se vea fluido, usa un tramo de ${STICKER_LIMITS.whatsappMaxAnimationSec} s o menos, o «hq».`,
    );
  }
  if (maxBytes > STICKER_LIMITS.maxAnimatedBytes) {
    warnings.push(`Experimental: límite de ${kb(maxBytes)} en vez de 500 KB; WhatsApp podría no aceptarlo.`);
  }
  if (!fitted.withinLimit) {
    warnings.push(
      `El sticker pesa ${kb(fitted.bytes + overhead)} y supera ${kb(maxBytes)} incluso a calidad mínima. Prueba un clip más corto.`,
    );
  }
  throwIfCancelled(opts.signal);
  const { bytes, info } = await finalizeWebp(webpPath, exif);

  let audioPath: string | undefined;
  let audioStats: ConvertResult["stats"]["audio"];
  if (replacement && typeof audioMode === "object" && soundSec !== null) {
    const start = soundStart;
    const duration = soundSec;
    const sound = await extractSound(
      opts.outDir,
      name,
      {
        input: audioMode.file,
        startSec: start,
        durationSec: duration,
        origin: "file",
        streams: replacement.audioStreams,
        voice: opts.voice,
      },
      opts.signal,
    );
    if ("warning" in sound) warnings.push(sound.warning);
    else ({ audioPath, stats: audioStats } = sound);
  } else if (audioMode === "source" && source.hasAudio) {
    const sound = await extractSound(
      opts.outDir,
      name,
      {
        input: opts.input,
        startSec: segment.startSec,
        durationSec: segment.durationSec,
        origin: "video",
        streams: source.audioStreams,
        voice: opts.voice,
      },
      opts.signal,
    );
    if ("warning" in sound) warnings.push(sound.warning);
    else ({ audioPath, stats: audioStats } = sound);
  } else if (audioMode === "source") {
    warnings.push(
      kind === "animated"
        ? "Los GIF y WebP animados no tienen sonido; agrega un audio propio para un sticker con sonido."
        : "El video no tiene pista de audio; se generó solo el sticker.",
    );
  }

  return {
    kind,
    webpPath,
    audioPath,
    warnings,
    stats: {
      source: {
        durationSec: source.durationSec,
        width: source.width,
        height: source.height,
        fps: source.fps,
        hasAudio: source.hasAudio,
      },
      segment,
      sticker: {
        animated: true,
        bytes: bytes.length,
        withinLimit: bytes.length <= maxBytes,
        maxBytes,
        quality: fitted.quality,
        fps: fitted.fps,
        detail: fitted.detail,
        frames: info.frames.length,
        durationMs: totalDurationMs(info),
        attempts: fitted.attempts,
        metadata,
      },
      audio: audioStats,
      elapsedMs: Math.round(performance.now() - t0),
    },
  };
}
