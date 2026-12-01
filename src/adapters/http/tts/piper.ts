import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { CancelledError } from "../../../core/errors.js";
import { Semaphore } from "../../../utils/semaphore.js";
import type { TtsVoice } from "../contract.js";

/** Text → speech. `null` engine = the server has no TTS (the web hides the option). */
export interface TtsEngine {
  voices(): TtsVoice[];
  /** WAV bytes. Throws TtsVoiceError for an unknown voice. */
  synth(text: string, voiceId: string, signal?: AbortSignal): Promise<Buffer>;
}

export class TtsVoiceError extends Error {}
export class TtsBusyError extends Error {}

/** Offered voices, in display order. Each one shows only if its model is installed. */
export const PIPER_VOICES: readonly (TtsVoice & { model: string; speaker?: number })[] = [
  { id: "mx-mujer", label: "Mujer · México", model: "es_MX-claude-high" },
  { id: "mx-hombre", label: "Hombre · México", model: "es_MX-ald-medium" },
  { id: "es-mujer", label: "Mujer · España", model: "es_ES-sharvard-medium", speaker: 1 },
  { id: "es-hombre", label: "Hombre · España", model: "es_ES-sharvard-medium", speaker: 0 },
];

export interface PiperOptions {
  /** Piper binary (CLI: text on stdin, --model, --output_file, --speaker). */
  bin: string;
  /** Folder with `<model>.onnx` + `<model>.onnx.json`. */
  voicesDir: string;
  /** Syntheses at once; more wait in line (bounded). */
  concurrency?: number;
  maxWaiting?: number;
  timeoutMs?: number;
}

/** Same CPU courtesy as ffmpeg: under load the web stays snappy. */
const NICE = Math.min(19, Math.max(0, Number(process.env.SVA_FFMPEG_NICE ?? 10) || 0));

/** Local Piper (offline, on this server: the text never leaves it, and nothing is stored). */
export function createPiper(o: PiperOptions): TtsEngine | null {
  if (!existsSync(o.bin)) return null;
  const installed = PIPER_VOICES.filter(
    (v) => existsSync(join(o.voicesDir, `${v.model}.onnx`)) && existsSync(join(o.voicesDir, `${v.model}.onnx.json`)),
  );
  if (installed.length === 0) return null;
  const slots = new Semaphore(o.concurrency ?? 2);
  const maxWaiting = o.maxWaiting ?? 8;
  const timeoutMs = o.timeoutMs ?? 20_000;

  return {
    voices: () => installed.map(({ id, label }) => ({ id, label })),
    async synth(text, voiceId, signal) {
      const voice = installed.find((v) => v.id === voiceId);
      if (!voice) throw new TtsVoiceError("Esa voz no existe.");
      if (slots.saturated && slots.pending >= maxWaiting)
        throw new TtsBusyError("Mucha gente está generando voces. Intenta en unos segundos.");
      return slots.run(
        async () => {
          const dir = await mkdtemp(join(tmpdir(), "sva-tts-"));
          try {
            const out = join(dir, "voz.wav");
            const args = ["--model", join(o.voicesDir, `${voice.model}.onnx`), "--output_file", out];
            if (voice.speaker !== undefined) args.push("--speaker", String(voice.speaker));
            await runPiper(o.bin, args, text, timeoutMs, signal);
            return await readFile(out);
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        },
        { signal },
      );
    },
  };
}

/** Text goes through stdin (never through a shell or argv); one line = one utterance. */
function runPiper(bin: string, args: string[], text: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const child = spawn(bin, args, { stdio: ["pipe", "ignore", "pipe"] });
    if (child.pid && NICE > 0) {
      try {
        setPriority(child.pid, NICE);
      } catch {
        // not permitted: normal priority
      }
    }
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4096);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      done();
      reject(new Error(`Failed to start piper: ${err.message}`));
    });
    child.on("close", (code) => {
      done();
      if (cancelled) return reject(new CancelledError());
      if (code === 0) return resolve();
      // stderr may echo the text: keep it out of the message (never logged).
      reject(new Error(`piper failed (exit code ${code}, ${stderr.length} bytes of stderr)`));
    });
    child.stdin.on("error", () => {}); // process died early: reported by "close"
    child.stdin.end(`${text}\n`);
  });
}

/** Control characters out, whitespace collapsed (one utterance), trimmed. Pure. */
export function cleanSpeechText(s: string): string {
  return [...s]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 32 || code === 127 ? " " : ch;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}
