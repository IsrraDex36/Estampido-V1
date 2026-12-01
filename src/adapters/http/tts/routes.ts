import { Hono } from "hono";
import { z } from "zod";
import { CancelledError } from "../../../core/errors.js";
import type { AppEnv } from "../accounts/session.js";
import { type ApiErrorBody, TTS_LIMITS, type TtsVoices } from "../contract.js";
import type { ResourceProblem } from "../resources.js";
import { cleanSpeechText, TtsBusyError, type TtsEngine, TtsVoiceError } from "./piper.js";

const fail = (code: string, message: string): ApiErrorBody => ({ error: { code, message } });

const ttsSchema = z
  .object({
    text: z
      .string()
      .max(TTS_LIMITS.maxChars * 2)
      .transform(cleanSpeechText)
      .pipe(
        z
          .string()
          .max(TTS_LIMITS.maxChars, `Máximo ${TTS_LIMITS.maxChars} caracteres.`)
          .regex(/[\p{L}\p{N}]/u, "Escribe algo para decir."),
      ),
    voice: z.string().max(40),
  })
  .strict();

export interface TtsRoutesDeps {
  engine: TtsEngine | null;
  resources?: { problem(): Promise<ResourceProblem> };
}

/**
 * «Escribir»: text → a WAV the browser then uses like any other sound.
 * Nothing is stored and the text is never logged.
 */
export function ttsRoutes({ engine, resources }: TtsRoutesDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/tts/voices", (c) => {
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ voices: engine?.voices() ?? [] } satisfies TtsVoices);
  });

  app.post("/tts", async (c) => {
    if (!engine) return c.json(fail("unavailable", "La voz por texto no está disponible ahora."), 503);
    // JSON only: a cross-site <form> (text/plain, no preflight) can't make us synthesize.
    if (!c.req.header("content-type")?.startsWith("application/json")) {
      return c.json(fail("bad_request", "Formato no válido."), 415);
    }
    const parsed = ttsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(fail("bad_request", parsed.error.issues.map((i) => i.message).join(" ")), 400);
    if (await resources?.problem()) {
      c.header("Retry-After", "15");
      return c.json(fail("busy", "El servidor está ocupado. Intenta en unos segundos."), 503);
    }
    try {
      const wav = await engine.synth(parsed.data.text, parsed.data.voice, c.req.raw.signal);
      return c.body(new Uint8Array(wav), 200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
    } catch (err) {
      if (err instanceof TtsVoiceError) return c.json(fail("bad_request", err.message), 400);
      if (err instanceof TtsBusyError) {
        c.header("Retry-After", "5");
        return c.json(fail("busy", err.message), 503);
      }
      if (err instanceof CancelledError) return c.json(fail("cancelled", "Cancelado."), 400);
      console.error("[tts] synthesis failed:", (err as Error).message);
      return c.json(fail("tts_failed", "No se pudo generar la voz. Intenta de nuevo."), 500);
    }
  });

  return app;
}
