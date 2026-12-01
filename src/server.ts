import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, normalize, extname } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml",
};

export type Handler = (body: any) => Promise<unknown> | unknown;
export type Routes = Record<string, Handler>; // key: "GET /api/state"

/** Tiny JSON API protected by a bearer token. Put it behind HTTPS (e.g. Caddy / Cloudflare Tunnel). */
export function startApi(port: number, token: string, routes: Routes, staticDir?: string) {
  if (!token || token.length < 24) throw new Error("Set API_TOKEN (24+ random characters).");
  const ok = (h: string | undefined) => {
    const a = Buffer.from(h ?? ""), b = Buffer.from(`Bearer ${token}`);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const send = (res: ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  const readBody = (req: IncomingMessage) => new Promise<any>((resolve, reject) => {
    let s = ""; req.on("data", (c) => { s += c; if (s.length > 1e5) req.destroy(); });
    req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("bad json")); } });
  });
  const serveStatic = async (path: string, res: ServerResponse) => {
    const rel = normalize(path === "/" ? "/index.html" : path).replace(/^([.][.][/\\])+/, "");
    try {
      const data = await readFile(join(staticDir!, rel));
      res.writeHead(200, { "Content-Type": TYPES[extname(rel)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
      res.end(data);
    } catch { send(res, 404, { error: "not found" }); }
  };
  const server = createServer(async (req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    // The web app itself is public; every /api call needs the token.
    if (staticDir && req.method === "GET" && !reqPath.startsWith("/api/")) return serveStatic(reqPath, res);
    if (!ok(req.headers.authorization)) return send(res, 401, { error: "unauthorized" });
    const h = routes[`${req.method} ${reqPath}`];
    if (!h) return send(res, 404, { error: "not found" });
    const query = Object.fromEntries(new URL(req.url ?? "/", "http://x").searchParams);
    try { send(res, 200, await h({ ...query, ...(await readBody(req)) })); }
    catch (e) { send(res, 400, { error: (e as Error).message }); }
  });
  server.listen(port, () => console.log(`[api] listening on :${port}`));
  return server;
}
