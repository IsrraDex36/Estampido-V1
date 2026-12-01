import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { clickButtonWithText, gotoSettled, horizontalOverflow, launch, openPage, reloadSettled } from "./browser.js";

let browser: Browser;
const url = inject("webUrl");

beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await browser?.close();
});

describe("Estampido web (real browser, real API)", () => {
  it("first visit: the welcome tour walks through both paths and privacy, then stays closed", async () => {
    const { page, problems } = await openPage(browser, url, { width: 390, height: 844, tour: true });
    await page.waitForSelector('[role="dialog"]');
    // Steps slide in (exit animation first): wait for the text instead of reading right away.
    const dialogHas = (text: string) =>
      page.waitForFunction(
        (t) => (document.querySelector('[role="dialog"]') as HTMLElement | null)?.innerText.includes(t),
        { timeout: 5000 },
        text,
      );
    await dialogHas("Bienvenido a Estampido");
    await clickButtonWithText(page, "Siguiente", '[role="dialog"] button');
    await dialogHas("Crearlo tú en WhatsApp");
    await dialogHas("Enviar a mi WhatsApp");
    for (const next of ["Guárdalo y compártelo", "Cómo está hoy", "Tus stickers son tuyos"]) {
      await clickButtonWithText(page, "Siguiente", '[role="dialog"] button');
      await dialogHas(next);
    }
    await dialogHas("los borra a los 30 minutos");
    await clickButtonWithText(page, "Empezar", '[role="dialog"] button');
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    await reloadSettled(page);
    expect(await page.$('[role="dialog"]')).toBeNull();
    // Header on desktop, footer on phones: click whichever is visible.
    await page.evaluate(() => {
      const visible = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="¿Cómo funciona?"]')].find(
        (b) => b.offsetParent !== null,
      );
      visible?.click();
    });
    await page.waitForSelector('[role="dialog"]');
    expect(problems).toEqual([]);
    await page.close();
  });

  it("loads cleanly with the mascot and no console problems", async () => {
    const { page, problems } = await openPage(browser, url);
    expect(await page.title()).toMatch(/Estampido/);
    expect(await page.$('[aria-label^="Pum"]')).not.toBeNull();
    expect(await page.evaluate(() => document.body.innerText)).toMatch(/Haz ruido en el chat/);
    expect(problems).toEqual([]);
    await page.close();
  });

  it.each([
    [390, 844],
    [1440, 900],
    [2560, 1440],
  ])("no horizontal scroll at %ix%i", async (width, height) => {
    const { page } = await openPage(browser, url, { width, height, scheme: "dark" });
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await page.close();
  });

  it("full flow: upload → convert → result with sound and downloads", async () => {
    const { page, problems } = await openPage(browser, url);
    const input = await page.$('input[type=file][accept="video/*,image/*"]');
    await input?.uploadFile(inject("clip"));
    await page.waitForSelector("video");
    await clickButtonWithText(page, "Crear sticker");
    await page.waitForFunction(() => document.body.innerText.includes("Disponible hasta"), { timeout: 90_000 });
    const text = await page.evaluate(() => document.body.innerText);
    expect(text).toMatch(/Tamaño/);
    expect(text).toMatch(/Sonido/);
    // the rendered sticker image actually loaded
    const loaded = await page.$eval('img[alt="Sticker generado"]', (img) => (img as HTMLImageElement).naturalWidth);
    expect(loaded).toBe(512);
    // bot is off in this isolated run → send disabled, download available
    expect(await page.$eval('button[aria-label="Descargar"]', (b) => (b as HTMLButtonElement).disabled)).toBe(false);
    expect(problems).toEqual([]);
    await page.close();
  });

  it("collection: each conversion is added and preselected; survives reload", async () => {
    const { page, problems } = await openPage(browser, url);
    const input = await page.$('input[type=file][accept="video/*,image/*"]');
    await input?.uploadFile(inject("clip"));
    await page.waitForSelector("video");
    for (const n of [1, 2]) {
      await clickButtonWithText(page, "Crear sticker");
      await page.waitForFunction(
        (k) => document.body.innerText.includes(`${k} de ${k} seleccionados`),
        { timeout: 90_000 },
        n,
      );
    }
    expect(await page.$$eval('button[aria-pressed="true"][aria-label^="Sticker"]', (els) => els.length)).toBe(2);
    await reloadSettled(page);
    await page.waitForFunction(() => document.body.innerText.includes("2 de 2 seleccionados"));
    expect(problems).toEqual([]);
    await page.close();
  });

  it("navigation: Crear ⇄ Comunidad, community sections, 404", async () => {
    const { page, problems } = await openPage(browser, url);
    await page.click('nav a[href="/comunidad"]');
    await page.waitForFunction(() => document.body.innerText.includes("Lo que suena en el chat."));
    expect(await page.evaluate(() => location.pathname)).toBe("/comunidad");
    // Four tabs; each shows its own section, and the open tab is in the URL.
    const tabs = await page.$$eval('nav[aria-label="Secciones de la comunidad"] [role="tab"]', (ts) =>
      ts.map((t) => t.textContent?.trim() ?? ""),
    );
    expect(tabs).toEqual(["🔊Stickers", "Sonidos", "Creadores", "Tu espacio"]);
    const titles = () => page.$$eval("section h2", (hs) => hs.map((h) => h.textContent ?? ""));
    expect((await titles()).some((t) => t.includes("Tendencias"))).toBe(true);
    expect((await titles()).some((t) => t.includes("Top de la semana"))).toBe(true);
    for (const [tab, title, search] of [
      ["Sonidos", "Sonidos", "?tab=sonidos"],
      ["Creadores", "Creadores", "?tab=creadores"],
      ["Tu espacio", "Tu espacio", "?tab=espacio"],
    ] as const) {
      await clickButtonWithText(page, tab, 'nav[aria-label="Secciones de la comunidad"] [role="tab"]');
      await page.waitForFunction(
        (t) => [...document.querySelectorAll("section h2")].some((h) => h.textContent?.includes(t)),
        {},
        title,
      );
      expect(await page.evaluate(() => location.search)).toBe(search);
    }
    await page.goBack();
    await page.waitForFunction(() => location.search === "?tab=creadores");
    // Shared link straight to a tab.
    await gotoSettled(page, new URL("/comunidad?tab=sonidos", url).href);
    expect((await titles()).some((t) => t.includes("Sonidos"))).toBe(true);
    // No dev placeholders shown to people anymore.
    expect(
      await page.evaluate(() => /Pronto · fase|Reto semanal|Packs de la comunidad/.test(document.body.innerText)),
    ).toBe(false);
    expect(await page.$eval('nav a[href="/comunidad"]', (a) => a.getAttribute("aria-current"))).toBe("page");
    await page.click('nav a[href="/"]');
    await page.waitForSelector('input[type=file][accept="video/*,image/*"]');
    await gotoSettled(page, new URL("/no-existe", url).href);
    await page.waitForFunction(() => document.body.innerText.includes("Página no encontrada"));
    expect(problems).toEqual([]);
    await page.close();
  });

  it("voice recording becomes the sticker's sound", async () => {
    const { page, problems } = await openPage(browser, url);
    // Headless can't get OS mic permission: feed a real WebAudio tone as the mic.
    await page.evaluateOnNewDocument(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const dest = ctx.createMediaStreamDestination();
        osc.connect(dest);
        osc.start();
        return dest.stream;
      };
    });
    await reloadSettled(page);
    const input = await page.$('input[type=file][accept="video/*,image/*"]');
    await input?.uploadFile(inject("clip"));
    await page.waitForSelector("video");
    await clickButtonWithText(page, "Sonido", "[role=tab]");
    await clickButtonWithText(page, "Grabar");
    await page.waitForFunction(() => document.body.innerText.includes("Listo"));
    await new Promise((r) => setTimeout(r, 1500));
    await clickButtonWithText(page, "Listo");
    await page.waitForFunction(() => /Grabación 0-0\d\.\w+/.test(document.body.innerText));
    await clickButtonWithText(page, "Crear sticker");
    await page.waitForFunction(() => document.body.innerText.includes("Disponible hasta"), { timeout: 90_000 });
    const sound = await page.evaluate(
      () =>
        [...document.querySelectorAll("dl dt")].find((d) => d.textContent === "Sonido")?.nextElementSibling
          ?.textContent,
    );
    expect(sound).toMatch(/^0:0[1-2]/);
    expect(problems).toEqual([]);
    await page.close();
  });

  // Needs Piper (Docker image, or SVA_PIPER_BIN + SVA_PIPER_VOICES locally).
  it.skipIf(!process.env.SVA_PIPER_BIN)("text to speech becomes the sticker's sound (phone width)", async () => {
    const { page, problems } = await openPage(browser, url, { width: 390, height: 844 });
    const shot = (name: string) =>
      process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` }) : null;
    const input = await page.$('input[type=file][accept="video/*,image/*"]');
    await input?.uploadFile(inject("clip"));
    await page.waitForSelector("video");
    await clickButtonWithText(page, "Sonido", "[role=tab]");
    await page.waitForFunction(() => document.body.innerText.includes("Texto a voz")); // voices loaded
    await clickButtonWithText(page, "Escribir");
    await page.waitForSelector("[role=dialog] textarea");
    await page.type("[role=dialog] textarea", "¡Ya llegó el que andaba ausente!");
    await page.$eval("[role=dialog] [role=radio]:nth-child(2)", (b) => (b as HTMLButtonElement).click());
    await page.waitForSelector("[role=dialog] [role=radio][aria-checked=true]:nth-child(2)");
    await shot("tts-dialog");
    // Listen: generates once (headless may not play audio, so only the request is checked).
    const generated = page.waitForResponse((r) => r.url().endsWith("/api/tts") && r.status() === 200);
    await clickButtonWithText(page, "Escuchar", "[role=dialog] button");
    expect((await generated).headers()["content-type"]).toBe("audio/wav");
    await page.waitForFunction(() => !document.querySelector("[role=dialog]")?.textContent?.includes("Generando"));
    await clickButtonWithText(page, "Usar esta voz", "[role=dialog] button");
    await page.waitForFunction(() => document.body.innerText.includes("Voz por texto"));
    expect(await page.evaluate(() => document.body.innerText)).toMatch(/Voz - ¡Ya llegó el que andaba ausen/);
    expect(await horizontalOverflow(page)).toBe(0);
    await shot("tts-chosen");
    await clickButtonWithText(page, "Crear sticker");
    await page.waitForFunction(() => document.body.innerText.includes("Disponible hasta"), { timeout: 90_000 });
    const sound = await page.evaluate(
      () =>
        [...document.querySelectorAll("dl dt")].find((d) => d.textContent === "Sonido")?.nextElementSibling
          ?.textContent,
    );
    expect(sound).toMatch(/^0:0[1-9]/);
    expect(problems).toEqual([]);
    await page.close();
  });

  it("«Crear» opens with the how-it-works video; it streams by ranges and moves to a button once a clip is in", async () => {
    const { page, problems } = await openPage(browser, url);
    await page.waitForSelector('button[aria-label^="Ver el video"]');
    const range = await page.evaluate(async () => {
      const r = await fetch("/tutorial/como-funciona.mp4", { headers: { range: "bytes=0-99" } });
      return [r.status, r.headers.get("content-type"), (await r.arrayBuffer()).byteLength];
    });
    expect(range).toEqual([206, "video/mp4", 100]);
    const input = await page.$('input[type=file][accept="video/*,image/*"]');
    await input?.uploadFile(inject("clip"));
    await page.waitForFunction(() => document.body.innerText.includes("Cómo funciona ·"));
    expect(await page.$('button[aria-label^="Ver el video"]')).toBeNull();
    expect(problems).toEqual([]);
    await page.close();
  });

  it("a very long file name never widens the layout (phone width)", async () => {
    const { copyFile, mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "sva-long-"));
    const long = join(dir, `${"mi_video_super_largo_de_la_fiesta_".repeat(6)}final.mp4`);
    await copyFile(inject("clip"), long);
    const { page, problems } = await openPage(browser, url);
    await page.setViewport({ width: 390, height: 844 });
    const input = await page.$('input[type=file][accept="video/*,image/*"]');
    await input?.uploadFile(long);
    await page.waitForSelector("video");
    const widths = await page.evaluate(() =>
      [...document.querySelectorAll("main section")].map((s) => Math.round(s.getBoundingClientRect().width)),
    );
    expect(Math.max(...widths)).toBeLessThanOrEqual(390);
    expect(await horizontalOverflow(page)).toBe(0);
    expect(problems).toEqual([]);
    await page.close();
  });

  it("theme choice persists across reloads", async () => {
    const { page } = await openPage(browser, url, { scheme: "light" });
    await page.click('button[aria-label="Cambiar tema"]');
    await page.waitForSelector('[role="menuitemradio"]');
    for (const item of await page.$$('[role="menuitemradio"]')) {
      if ((await item.evaluate((e) => e.textContent ?? "")).includes("Oscuro")) await item.click();
    }
    await reloadSettled(page);
    expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
    await page.close();
  });

  it("tapping Pum makes it jump with a ¡PUM! bubble", async () => {
    const { page } = await openPage(browser, url);
    await page.click('button[aria-label^="Pum"]');
    await page.waitForFunction(() => document.body.innerText.includes("¡PUM!"), { timeout: 2000 });
    await page.close();
  });
});
