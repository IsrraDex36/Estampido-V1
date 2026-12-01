import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { RateLimiter } from "../../utils/rateLimit.js";
import type { ApiApp } from "./app.js";
import { clientHash } from "./client.js";
import { type ApiErrorBody, CLIENT_HEADER } from "./contract.js";
import { type DynamicSeo, robotsTxt, seoHead, sitemapXml, siteOrigin, withSeo } from "./seo.js";
import { isCloudflareIp, Shield } from "./shield.js";

/**
 * Production server: one port for everything.
 *   security headers → per-IP rate limits → /api (createApp) → web (dist) with SPA fallback
 * Meant to sit behind a tunnel/reverse proxy on 127.0.0.1; with `trustProxy`
 * the client IP comes from CF-Connecting-IP / X-Forwarded-For (only safe
 * because nothing else can reach 127.0.0.1).
 */
export interface ServerOptions {
  api: ApiApp;
  /** Built web (web/dist). null → API only. */
  webDist?: string | null;
  trustProxy?: boolean;
  /** Behind Cloudflare (SVA_BEHIND_CLOUDFLARE=1): use CF-Connecting-IP, verified against Cloudflare's ranges. */
  behindCloudflare?: boolean;
  /** Flood shield (defaults: DEFAULT_SHIELD). */
  shield?: Shield;
  limits?: Partial<Record<LimitName, { max: number; windowMs: number }>>;
  /** Canonical public origin for SEO (SVA_PUBLIC_URL); default: the request's host. */
  publicUrl?: string;
  /** Google Search Console HTML-tag token (SVA_GOOGLE_SITE_VERIFICATION). */
  googleVerification?: string;
  /** Title/description for dynamic pages (creator profiles); null = not one. */
  dynamicSeo?: (path: string) => Promise<DynamicSeo | null>;
}

const MIN = 60_000;
/** JSON bodies (forms, settings): far more than any real one. */
export const JSON_BODY_LIMIT = 256 * 1024;
/** Routes that receive files (they enforce their own size limits). */
const UPLOAD_PATHS = /^\/api\/convert$/;
/** Routes that receive the sealed self-channel session. */
const SESSION_PATHS = /^\/api\/self\/(send|logout|signin)$/;
export const DEFAULT_LIMITS = {
  // Creating: counted per BROWSER (one person), with a roomy per-IP backstop — on mobile
  // data a whole neighbourhood shares one IP (CGNAT), so per-IP alone ran out in minutes.
  // The queue (one at a time per browser, a bounded line) protects the CPU anyway.
  convertBrowser: { max: 40, windowMs: 10 * MIN },
  slotBrowser: { max: 60, windowMs: 10 * MIN },
  convert: { max: 200, windowMs: 10 * MIN }, // per IP
  slot: { max: 300, windowMs: 10 * MIN }, // per IP
  // «Tu propio WhatsApp»: each one opens a WhatsApp connection.
  selfLink: { max: 10, windowMs: 10 * MIN },
  selfSend: { max: 40, windowMs: 10 * MIN },
  // Many people share one IP on mobile data (CGNAT): room for a crowd, still a cap.
  linkCode: { max: 30, windowMs: 10 * MIN },
  send: { max: 40, windowMs: 10 * MIN },
  // Backstop per IP only (mobile data puts many people behind one IP); the real
  // limit is per account (community routes: 30/h, 150/day).
  publish: { max: 120, windowMs: 60 * MIN },
  soundUse: { max: 60, windowMs: 10 * MIN },
  account: { max: 30, windowMs: 10 * MIN }, // sign in/out, profile edits, account deletion
  favorite: { max: 200, windowMs: 10 * MIN },
  report: { max: 20, windowMs: 60 * MIN },
  play: { max: 400, windowMs: 10 * MIN }, // counted once per person/day anyway
  feedback: { max: 10, windowMs: 60 * MIN },
  // Text to speech: per browser (one person) with a roomy per-IP backstop (CGNAT).
  ttsBrowser: { max: 6, windowMs: MIN },
  tts: { max: 60, windowMs: MIN },
  adminFail: { max: 10, windowMs: 10 * MIN }, // wrong /admin passwords only (polling is free)
  // Community images/sounds: immutable files, one per sticker on screen (a scroll
  // through «Comunidad» is hundreds). Cheap to serve and cached for a year.
  files: { max: 5000, windowMs: 10 * MIN },
  api: { max: 1500, windowMs: 10 * MIN }, // everything else under /api
} as const;
export type LimitName = keyof typeof DEFAULT_LIMITS;

type RuleName = Exclude<LimitName, "api" | "adminFail" | "convertBrowser" | "slotBrowser" | "ttsBrowser">;
const RULES: {
  name: RuleName;
  method: string;
  path: RegExp;
  /** Also limited per browser (CLIENT_HEADER) under this name; `name` is then the per-IP backstop. */
  perBrowser?: LimitName;
  /** Hitting this limit is normal use, not an attack: never a strike towards the IP jail. */
  noStrike?: true;
}[] = [
  { name: "convert", method: "POST", path: /^\/api\/convert$/, perBrowser: "convertBrowser", noStrike: true },
  // A place in line is cheap to ask for but holds a queue spot: its own limit,
  // so one IP rotating browser ids can't fill the line for everyone.
  { name: "slot", method: "POST", path: /^\/api\/convert\/slot$/, perBrowser: "slotBrowser", noStrike: true },
  { name: "selfLink", method: "POST", path: /^\/api\/self\/link$/ },
  { name: "selfSend", method: "POST", path: /^\/api\/self\/(send|logout|signin)$/ },
  { name: "linkCode", method: "POST", path: /^\/api\/whatsapp\/link$/ },
  { name: "send", method: "POST", path: /^\/api\/(results|community\/stickers)\/[^/]+\/whatsapp$/ },
  { name: "publish", method: "POST", path: /^\/api\/community\/stickers$/ },
  { name: "soundUse", method: "POST", path: /^\/api\/community\/sounds\/[^/]+\/use$/ },
  { name: "account", method: "POST", path: /^\/api\/auth\/(session|logout)$/ },
  { name: "account", method: "PATCH", path: /^\/api\/me$/ },
  { name: "account", method: "DELETE", path: /^\/api\/me(\/stickers\/[^/]+)?$/ },
  { name: "favorite", method: "PUT", path: /^\/api\/me\/favorites\// },
  { name: "favorite", method: "DELETE", path: /^\/api\/me\/favorites\// },
  { name: "favorite", method: "POST", path: /^\/api\/me\/favorites\/import$/ },
  { name: "report", method: "POST", path: /^\/api\/community\/stickers\/[^/]+\/report$/ },
  { name: "play", method: "POST", path: /^\/api\/community\/stickers\/[^/]+\/play$/ },
  { name: "feedback", method: "POST", path: /^\/api\/feedback$/ },
  { name: "files", method: "GET", path: /^\/api\/community\/files\//, noStrike: true },
  { name: "tts", method: "POST", path: /^\/api\/tts$/, perBrowser: "ttsBrowser", noStrike: true },
  { name: "favorite", method: "PUT", path: /^\/api\/(creators\/[^/]+\/follow|me\/packs\/)/ },
  { name: "favorite", method: "DELETE", path: /^\/api\/(creators\/[^/]+\/follow|me\/packs\/)/ },
  { name: "account", method: "POST", path: /^\/api\/me\/packs$/ },
];

const fail = (code: string, message: string): ApiErrorBody => ({ error: { code, message } });

/**
 * Client IP: proxy headers only when trusted, else the socket's address.
 * Cloudflare sets CF-Connecting-IP. Generic proxies (Railway, Caddy) APPEND
 * to X-Forwarded-For, so the trustworthy entry is the rightmost one (anything
 * to its left was sent by the client and can be forged).
 */
export function clientIp(c: Context, trustProxy: boolean, behindCloudflare = false): string {
  if (trustProxy) {
    // CF-Connecting-IP is only believable when the request really came through
    // Cloudflare (the hop our proxy saw is a Cloudflare edge). Otherwise anyone
    // could send a fake one per request and walk around every limit.
    const cf = c.req.header("cf-connecting-ip");
    const hop = c.req
      .header("x-forwarded-for")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .at(-1);
    if (behindCloudflare && cf && hop && isCloudflareIp(hop)) return cf.trim();
    const xff = c.req
      .header("x-forwarded-for")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .at(-1);
    if (xff) return xff;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown"; // app.request() in tests has no socket
  }
}

function rateLimits(opts: ServerOptions): MiddlewareHandler {
  const cfg = { ...DEFAULT_LIMITS, ...opts.limits };
  const limiters = Object.fromEntries(
    Object.entries(cfg).map(([k, v]) => [k, new RateLimiter(v.max, v.windowMs)]),
  ) as Record<LimitName, RateLimiter>;
  return async (c, next) => {
    const path = c.req.path;
    if (!path.startsWith("/api/")) return next();
    const ip = clientIp(c, opts.trustProxy ?? false, opts.behindCloudflare);
    if (path.startsWith("/api/admin/")) {
      // Brute-force guard: only WRONG passwords count, so the owner's live polling never trips it.
      const wait = limiters.adminFail.peek(ip);
      if (wait > 0) {
        c.header("Retry-After", String(Math.ceil(wait / 1000)));
        return c.json(fail("rate_limited", `Demasiados intentos. Espera ${Math.ceil(wait / 1000)} s.`), 429);
      }
      await next();
      if (c.res.status === 401) limiters.adminFail.take(ip);
      return;
    }
    const rule = RULES.find((r) => r.method === c.req.method && r.path.test(path));
    const name: LimitName = rule?.name ?? "api";
    const limited = (wait: number, message: string) => {
      // Insisting after a limit leads to a temporary block. Reads (GET) never
      // strike: a browser re-fetching a page is not an attack (the shield's
      // own per-IP rate still catches real floods).
      if (!rule?.noStrike && c.req.method !== "GET") opts.shield?.strike(ip, `límite ${name}`);
      c.header("Retry-After", String(Math.ceil(wait / 1000)));
      return c.json(fail("rate_limited", message), 429);
    };
    if (rule?.perBrowser) {
      // The browser's own quota first (peek: a refused request costs the IP nothing).
      const browser = `${ip}|${clientHash(c.req.header(CLIENT_HEADER)) ?? "-"}`;
      const mine = limiters[rule.perBrowser].peek(browser);
      const voices = name === "tts";
      if (mine > 0) {
        return limited(
          mine,
          voices
            ? `Generaste muchas voces seguidas. Puedes generar otra en ${waitText(mine)}.`
            : `Creaste muchos stickers seguidos. Puedes crear otro en ${waitText(mine)}.`,
        );
      }
      const shared = limiters[name].take(ip);
      if (shared > 0) {
        return limited(
          shared,
          `Mucha gente en tu red está ${voices ? "generando voces" : "creando stickers"} ahora. Intenta en ${waitText(shared)}.`,
        );
      }
      limiters[rule.perBrowser].take(browser);
      return next();
    }
    const wait = limiters[name].take(ip);
    if (wait > 0) return limited(wait, `Demasiadas solicitudes. Intenta de nuevo en ${Math.ceil(wait / 1000)} s.`);
    return next();
  };
}

/** «45 s», «3 min». Pure. */
export function waitText(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}

/**
 * CSP hashes for the inline scripts in index.html (the no-flash theme script).
 * JSON-LD data blocks are never executed, so they need no hash (and they vary per page).
 */
export function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/application\/ld\+json/i.test(m[1] ?? ""))
    .map((m) => m[2] ?? "")
    .filter((body) => body.trim())
    .map((body) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
}

export function contentSecurityPolicy(scriptHashes: string[]): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes.join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'", // motion/radix set inline styles
    "img-src 'self' data: blob: https://github.com https://avatars.githubusercontent.com",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

function securityHeaders(csp: string, trustProxy: boolean): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    h.set("X-Frame-Options", "DENY");
    h.set("Cross-Origin-Opener-Policy", "same-origin");
    // Microphone: «Grabar» voice notes on this origin only.
    h.set("Permissions-Policy", "microphone=(self), camera=(), geolocation=(), payment=(), usb=()");
    if ((h.get("content-type") ?? "").includes("text/html")) h.set("Content-Security-Policy", csp);
    if (trustProxy && c.req.header("x-forwarded-proto") === "https") {
      h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
};

/** «bytes=a-b» / «bytes=a-» / «bytes=-n» → inclusive [start, end]; null = unsatisfiable. Pure. */
export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "") || size === 0) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start <= end && start < size ? { start, end } : null;
}

/** Safe file under root, or null (no traversal, no dotfiles). */
export function resolveStatic(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.split("/").some((seg) => seg.startsWith("."))) return null;
  const full = normalize(join(root, decoded));
  return full === root || full.startsWith(root + sep) ? full : null;
}

async function sendFile(c: Context, path: string, cache: string): Promise<Response | null> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  const headers: Record<string, string> = {
    "Content-Type": MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": cache,
    "Accept-Ranges": "bytes",
  };
  // Video needs byte ranges (iPhone Safari won't play without them; seeking uses them).
  const rangeHeader = c.req.header("range");
  if (rangeHeader) {
    const range = parseRange(rangeHeader, info.size);
    if (!range) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${info.size}` } });
    const body = Readable.toWeb(createReadStream(path, range)) as ReadableStream;
    return new Response(body, {
      status: 206,
      headers: {
        ...headers,
        "Content-Length": String(range.end - range.start + 1),
        "Content-Range": `bytes ${range.start}-${range.end}/${info.size}`,
      },
    });
  }
  return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
    headers: { ...headers, "Content-Length": String(info.size) },
  });
}

export function createServerApp(opts: ServerOptions): Hono {
  const root = opts.webDist ? resolve(opts.webDist) : null;
  const indexHtml = root ? join(root, "index.html") : null;
  const html = indexHtml ? readFileSync(indexHtml, "utf8") : "";
  const csp = contentSecurityPolicy(inlineScriptHashes(html));

  const app = new Hono();
  // Flood shield first: cheap rejections before any other work.
  const shield = opts.shield ?? new Shield();
  opts.shield = shield;
  app.use(
    "*",
    shield.middleware((c) => clientIp(c, opts.trustProxy ?? false, opts.behindCloudflare)),
  );
  app.use("*", securityHeaders(csp, opts.trustProxy ?? false));
  // Small bodies everywhere except the uploads (which have their own, larger caps).
  const smallBody = bodyLimit({
    maxSize: JSON_BODY_LIMIT,
    onError: (c) => c.json(fail("too_large", "La solicitud es demasiado grande."), 413),
  });
  // Self-channel requests carry the sealed WhatsApp session (bigger than a form).
  const sessionBody = bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: (c) => c.json(fail("too_large", "La solicitud es demasiado grande."), 413),
  });
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD" || UPLOAD_PATHS.test(c.req.path)) return next();
    if (SESSION_PATHS.test(c.req.path)) return sessionBody(c, next);
    return smallBody(c, next);
  });
  app.use("*", rateLimits(opts));
  app.route("/", opts.api);

  if (root && indexHtml) {
    const origin = (c: Context) => siteOrigin(c, { publicUrl: opts.publicUrl, trustProxy: opts.trustProxy ?? false });
    const lastmod = statSync(indexHtml).mtime.toISOString().slice(0, 10); // = deploy/build date
    app.get("/robots.txt", (c) =>
      c.body(robotsTxt(origin(c)), 200, {
        "Content-Type": MIME[".txt"] as string,
        "Cache-Control": "public, max-age=3600",
      }),
    );
    app.get("/sitemap.xml", (c) =>
      c.body(sitemapXml(origin(c), lastmod), 200, {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      }),
    );

    // Android share sheet → Estampido. The service worker normally answers this;
    // without it (not installed yet / old browser) just open the app.
    app.post("/compartir", (c) => c.redirect("/", 303));

    app.on(["GET", "HEAD"], "*", async (c) => {
      const path = c.req.path;
      if (path.startsWith("/api/")) return c.notFound();
      const file = path === "/" ? null : resolveStatic(root, path);
      if (file) {
        // Vite fingerprints /assets/* → cache forever; everything else revalidates.
        // The service worker must always be fresh (browsers compare it byte by byte).
        const cache = path.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : path === "/sw.js"
            ? "no-cache"
            : "public, max-age=300";
        const res = await sendFile(c, file, cache);
        if (res) return res;
        if (extname(path)) return c.text("Not found", 404); // a missing asset is a real 404
      }
      // SPA fallback: every route (/, /comunidad, /privacidad, unknown → app's 404 page),
      // with that route's title/description/canonical/preview tags for crawlers.
      const dynamic = opts.dynamicSeo ? await opts.dynamicSeo(path).catch(() => null) : null;
      const page = withSeo(html, seoHead(origin(c), path, opts.googleVerification, dynamic));
      return c.body(page, 200, { "Content-Type": MIME[".html"] as string, "Cache-Control": "no-cache" });
    });
  }
  return app;
}

/**
 * SVA_LIMITS="convert=100/5m,send=200/10m,api=2000/10m" → overrides. Pure.
 * Units: s, m, h. Unknown names or malformed entries are ignored (logged by the caller).
 */
export function parseLimits(raw: string | undefined): { limits: ServerOptions["limits"]; ignored: string[] } {
  const limits: NonNullable<ServerOptions["limits"]> = {};
  const ignored: string[] = [];
  for (const entry of (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const m = entry.match(/^([a-zA-Z]+)=(\d+)\/(\d+)(s|m|h)$/);
    const name = m?.[1] as LimitName | undefined;
    if (!m || !name || !(name in DEFAULT_LIMITS)) {
      ignored.push(entry);
      continue;
    }
    const unit = { s: 1_000, m: MIN, h: 60 * MIN }[m[4] as "s" | "m" | "h"];
    const max = Number(m[2]);
    const windowMs = Number(m[3]) * unit;
    if (max < 1 || windowMs < 1_000) {
      ignored.push(entry);
      continue;
    }
    limits[name] = { max, windowMs };
  }
  return { limits, ignored };
}
