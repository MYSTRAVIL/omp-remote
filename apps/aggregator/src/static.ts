import { stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

/**
 * Files the browser must revalidate on every load so a new release is picked
 * up; `version.json` names the build served (see `WebBuildWatch`).
 */
const NO_CACHE: Record<string, true> = {
  "/index.html": true,
  "/sw.js": true,
  "/manifest.webmanifest": true,
  "/version.json": true,
};

/**
 * The PWA's Content-Security-Policy. Scripts, styles and fonts come only from
 * the app's own files; `'wasm-unsafe-eval'` lets libsodium compile its wasm
 * without allowing `eval`. Images may be `data:` (the SVG icons in styles.css,
 * a received image) or `blob:` (an attachment preview), a video or sound
 * `blob:` (one the host sent, or a preview). WebSockets are listed
 * by scheme because Safari and Firefox do not match `ws:`/`wss:` with `'self'`,
 * and the aggregator cannot know the public origin behind a proxy. The app is
 * never framed.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The page that runs an HTML file a reply embeds (`EmbedPage.svelte`), and its
 * CSP. The file may run scripts and load from the web over HTTPS, as in a
 * browser at the desk. `sandbox` takes its origin away, so it reaches nothing
 * of the app, even when it is opened on its own; only the app may frame it.
 */
const EMBED_PAGE = "/embed-page.html";
export const EMBED_PAGE_POLICY = [
  "sandbox allow-scripts allow-forms",
  "default-src https: data: blob:",
  "script-src 'unsafe-inline' 'unsafe-eval' https: data: blob:",
  "style-src 'unsafe-inline' https: data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

/**
 * Directories of build output named by content hash or fixed name. A path under
 * one never falls back to the shell: an old tab asking for a pruned hashed
 * file must get a 404, not HTML it would run as script or style.
 */
const ASSET_PREFIXES = ["/assets/", "/fonts/"];

/** Headers on every response this module serves, a 404 included. */
function securityHeaders(): Headers {
  return new Headers({
    "content-security-policy": CONTENT_SECURITY_POLICY,
    "x-content-type-options": "nosniff",
  });
}

function notFound(): Response {
  return new Response("not found", { status: 404, headers: securityHeaders() });
}

/**
 * Serve the built PWA from `webRoot`. GET/HEAD only. A path that names a file
 * inside `webRoot` gets that file; any other path without a file extension gets
 * `index.html` (SPA fallback). Anything that would resolve outside `webRoot`, a
 * missing file under `/assets/` or `/fonts/`, or a missing path with an
 * extension, is a 404. Returns `undefined` for methods
 * it does not serve so the caller can fall through.
 */
export async function serveStatic(
  webRoot: string,
  req: Request,
  pathname: string,
): Promise<Response | undefined> {
  if (req.method !== "GET" && req.method !== "HEAD") return undefined;
  const root = resolve(webRoot);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return notFound();
  }
  if (decoded.includes("\0")) return notFound();
  const requested = decoded === "/" ? "/index.html" : decoded;
  const target = resolve(root, `.${requested}`);
  if (target !== root && !target.startsWith(root + sep)) return notFound();

  if (await isFile(target)) return fileResponse(target, requested, req);
  if (ASSET_PREFIXES.some((prefix) => requested.startsWith(prefix)))
    return notFound();
  const lastSegment = requested.slice(requested.lastIndexOf("/") + 1);
  if (lastSegment.includes(".")) return notFound();
  const index = resolve(root, "index.html");
  if (await isFile(index)) return fileResponse(index, "/index.html", req);
  return notFound();
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function fileResponse(path: string, urlPath: string, req: Request): Response {
  const file = Bun.file(path);
  const headers = securityHeaders();
  headers.set("content-type", file.type);
  if (urlPath === EMBED_PAGE)
    headers.set("content-security-policy", EMBED_PAGE_POLICY);
  if (NO_CACHE[urlPath]) headers.set("cache-control", "no-cache");
  return new Response(req.method === "HEAD" ? null : file, { headers });
}
