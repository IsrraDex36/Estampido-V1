import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TTS_LIMITS, type TtsVoices } from "../../src/adapters/http/contract.js";
import { createServerApp } from "../../src/adapters/http/server.js";
import {
  cleanSpeechText,
  createPiper,
  PIPER_VOICES,
  type TtsEngine,
  TtsVoiceError,
} from "../../src/adapters/http/tts/piper.js";
import { ttsRoutes } from "../../src/adapters/http/tts/routes.js";
import { BROWSERS, type Harness, makeHarness } from "../helpers/apiHarness.js";
import { makeTempDir } from "../helpers/fixtures.js";

/** Fake engine: records what it was asked, returns a tiny RIFF header. */
function fakeEngine() {
  const calls: { text: string; voice: string }[] = [];
  const engine: TtsEngine = {
    voices: () => [{ id: "mx-mujer", label: "Mujer · México" }],
    synth: async (text, voice) => {
      if (voice !== "mx-mujer") throw new TtsVoiceError("Esa voz no existe.");
      calls.push({ text, voice });
      return Buffer.from("RIFF0000WAVE");
    },
  };
  return { engine, calls };
}

let dir: string;
let h: Harness;
let fake: ReturnType<typeof fakeEngine>;
beforeEach(async () => {
  dir = await makeTempDir();
  fake = fakeEngine();
  h = await makeHarness(dir, undefined, { tts: fake.engine });
});
afterEach(async () => {
  h.close();
  await rm(dir, { recursive: true, force: true });
});

const JSON_HEADERS = { "content-type": "application/json" };
const say = (body: unknown) => h.req("anon", "/api/tts", { method: "POST", body: JSON.stringify(body) });

describe("text to speech API", () => {
  it("lists the installed voices", async () => {
    const r = await h.req("anon", "/api/tts/voices");
    expect(r.status).toBe(200);
    expect(((await r.json()) as TtsVoices).voices).toEqual([{ id: "mx-mujer", label: "Mujer · México" }]);
  });

  it("returns a WAV for clean text, one line, no control characters", async () => {
    const r = await say({ text: "  ¡Hola\n\u0007mundo!  ", voice: "mx-mujer" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("audio/wav");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await r.arrayBuffer()).toString()).toBe("RIFF0000WAVE");
    expect(fake.calls).toEqual([{ text: "¡Hola mundo!", voice: "mx-mujer" }]);
  });

  it("rejects empty, too long, unknown voice and extra fields", async () => {
    for (const bad of [
      {},
      { text: "", voice: "mx-mujer" },
      { text: "  ?! ...  ", voice: "mx-mujer" },
      { text: "a".repeat(TTS_LIMITS.maxChars + 1), voice: "mx-mujer" },
      { text: "hola", voice: "robot" },
      { text: "hola", voice: "mx-mujer", speed: 9 },
      "hola",
    ]) {
      expect((await say(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(fake.calls).toEqual([]);
  });

  it("only takes JSON (no cross-site form posts)", async () => {
    const r = await h.req("anon", "/api/tts", {
      method: "POST",
      body: JSON.stringify({ text: "hola", voice: "mx-mujer" }),
      headers: { "content-type": "text/plain" },
    });
    expect(r.status).toBe(415);
    expect(fake.calls).toEqual([]);
  });

  it("no engine: no voices and 503", async () => {
    const app = new Hono().basePath("/api").route("/", ttsRoutes({ engine: null }));
    expect(((await (await app.request("/api/tts/voices")).json()) as TtsVoices).voices).toEqual([]);
    const r = await app.request("/api/tts", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ text: "hola", voice: "mx-mujer" }),
    });
    expect(r.status).toBe(503);
  });

  it("refuses while the server is short on resources", async () => {
    const app = new Hono()
      .basePath("/api")
      .route("/", ttsRoutes({ engine: fake.engine, resources: { problem: async () => "memory" } }));
    const r = await app.request("/api/tts", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ text: "hola", voice: "mx-mujer" }),
    });
    expect(r.status).toBe(503);
    expect(fake.calls).toEqual([]);
  });
});

describe("text to speech rate limit", () => {
  it("is per browser, with its own message, and never jails the IP", async () => {
    const api = new Hono().basePath("/api");
    api.post("/tts", (c) => c.body("ok"));
    const app = createServerApp({ api, trustProxy: true, limits: { ttsBrowser: { max: 2, windowMs: 60_000 } } });
    const post = (client: string) =>
      app.request("/api/tts", {
        method: "POST",
        headers: { "x-forwarded-for": "9.9.9.9", "x-estampido-client": client },
      });
    const a = BROWSERS.ana;
    const b = BROWSERS.beto;
    expect((await post(a)).status).toBe(200);
    expect((await post(a)).status).toBe(200);
    const limited = await post(a);
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { message: string } }).error.message).toMatch(/voces/);
    expect((await post(b)).status).toBe(200); // same IP, another person
  });
});

describe("cleanSpeechText", () => {
  it("collapses whitespace and drops control characters", () => {
    expect(cleanSpeechText("\tuno\n\ndos\u0000tres  ")).toBe("uno dos tres");
  });
});

describe("Piper engine", () => {
  it("is off without the binary or without any voice", async () => {
    const empty = await mkdtemp(join(tmpdir(), "sva-voices-"));
    try {
      expect(createPiper({ bin: join(empty, "nope"), voicesDir: empty })).toBeNull();
      await writeFile(join(empty, "piper"), "");
      expect(createPiper({ bin: join(empty, "piper"), voicesDir: empty })).toBeNull();
      await writeFile(join(empty, "es_MX-claude-high.onnx"), "");
      await writeFile(join(empty, "es_MX-claude-high.onnx.json"), "{}");
      expect(
        createPiper({ bin: join(empty, "piper"), voicesDir: empty })
          ?.voices()
          .map((v) => v.id),
      ).toEqual(["mx-mujer"]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("every voice id is unique", () => {
    expect(new Set(PIPER_VOICES.map((v) => v.id)).size).toBe(PIPER_VOICES.length);
  });

  // Real synthesis when Piper is installed (Docker image, or SVA_PIPER_BIN locally).
  const bin = process.env.SVA_PIPER_BIN ?? "/opt/piper/piper";
  const voicesDir = process.env.SVA_PIPER_VOICES ?? "/opt/piper/voices";
  it.skipIf(!existsSync(bin))(
    "speaks with every installed voice",
    async () => {
      const engine = createPiper({ bin, voicesDir });
      expect(engine).not.toBeNull();
      for (const v of engine?.voices() ?? []) {
        const wav = await engine?.synth("Hola, esto suena.", v.id);
        expect(wav?.subarray(0, 4).toString(), v.id).toBe("RIFF");
        expect(wav?.length ?? 0, v.id).toBeGreaterThan(20_000);
      }
    },
    120_000,
  );
});
