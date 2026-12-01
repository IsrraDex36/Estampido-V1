import type { TtsRequest, TtsVoices } from "@contract";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { ApiError, clientHeaders, readJson } from "@/lib/api";
import { queryKeys } from "@/lib/query/keys";

/** Voices the server can speak with (empty: no TTS there, the option hides). */
export const ttsVoicesQuery = queryOptions({
  queryKey: queryKeys.tts.voices,
  queryFn: async ({ signal }) => readJson<TtsVoices>(await fetch("/api/tts/voices", { signal })),
  staleTime: Number.POSITIVE_INFINITY,
});

/** True when the server can speak (it has at least one voice). */
export function useTtsAvailable(): boolean {
  const voices = useQuery(ttsVoicesQuery);
  return (voices.data?.voices.length ?? 0) > 0;
}

/** Text → WAV, as a File the converter uses like any other sound. */
export async function synthesize(req: TtsRequest, signal?: AbortSignal): Promise<File> {
  let res: Response;
  try {
    res = await fetch("/api/tts", {
      method: "POST",
      headers: { ...clientHeaders(), "content-type": "application/json" },
      body: JSON.stringify(req),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw new ApiError("Cancelado.", "aborted", 0);
    throw err;
  }
  if (!res.ok) await readJson(res); // throws the API's message
  if (!res.headers.get("content-type")?.startsWith("audio/")) throw new ApiError("No se pudo generar la voz.", "http", res.status);
  return new File([await res.blob()], ttsFileName(req.text), { type: "audio/wav" });
}

export const TTS_FILE_PREFIX = "Voz - ";

/** «Voz - hola que tal.wav»: names the source in «Sonido» and in downloads. */
export function ttsFileName(text: string): string {
  const short = text.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim().slice(0, 32).trim();
  return `${TTS_FILE_PREFIX}${short || "texto"}.wav`;
}
