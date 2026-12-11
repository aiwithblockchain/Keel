// 下载端点：/dl/keel/<tag>/<asset> → GitHub Release 资产。
// 由边缘从 GitHub 取回并交给客户端，用户无需能访问 github.com。

const OWNER = "aiwithblockchain";
const REPO = "Keel";
const TAG = /^(?:v|android-v|desktop-v)\d+\.\d+\.\d+$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MAX_AGE_SECONDS = 60 * 60;
const UPSTREAM_TIMEOUT_MS = 15_000;

function target(pathname: string): { tag: string; asset: string; url: string } | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "dl" || parts[1] !== "keel") return null;
  const [, , tag, asset] = parts;
  if (!TAG.test(tag) || !ASSET.test(asset)) return null;
  return {
    tag,
    asset,
    url: `https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${asset}`,
  };
}

function error(status: number, body: string, extra?: HeadersInit): Response {
  const headers = new Headers({
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
  });
  if (extra) new Headers(extra).forEach((value, name) => headers.set(name, value));
  return new Response(body, { status, headers });
}

function bypassCache(request: Request): boolean {
  const cacheControl = request.headers.get("cache-control") ?? "";
  return (
    request.method !== "GET" ||
    request.headers.has("range") ||
    request.headers.has("if-none-match") ||
    request.headers.has("if-modified-since") ||
    /\b(?:no-cache|no-store)\b/i.test(cacheControl)
  );
}

export default {
  async fetch(
    request: Request,
    _env: unknown,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== "/dl" && !pathname.startsWith("/dl/")) return error(404, "not_found");

    if (request.method !== "GET" && request.method !== "HEAD") {
      return error(405, "method_not_allowed", { allow: "GET, HEAD" });
    }

    const hit = target(pathname);
    if (!hit) return error(404, "not_found");

    // 只有完整 200 的普通 GET 才读写缓存；Range、条件请求与 HEAD 全部绕过。
    const cacheable = !bypassCache(request);
    const cache = caches.default;
    const cacheKey = new Request(`https://keel-download-cache.internal${pathname}`);

    if (cacheable) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }

    const headers = new Headers();
    for (const name of ["range", "if-none-match", "if-modified-since"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }

    let upstream: Response;
    try {
      upstream = await fetch(hit.url, {
        method: request.method,
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (cause) {
      const causeName =
        (cause as { name?: string } | null)?.name ??
        (cause instanceof Error ? cause.name : "");
      const timedOut = causeName === "TimeoutError" || causeName === "AbortError";
      return timedOut
        ? error(504, "upstream_timeout")
        : error(502, "upstream_unreachable");
    }

    if (upstream.status === 304) {
      const out = new Headers({ "cache-control": `public, max-age=${MAX_AGE_SECONDS}` });
      out.set("access-control-allow-origin", "*");
      out.set("x-content-type-options", "nosniff");
      for (const name of ["etag", "last-modified"]) {
        const value = upstream.headers.get(name);
        if (value) out.set(name, value);
      }
      // GitHub 的 304 通常只带 ETag；补一次 HEAD 取 Last-Modified，失败不影响 304。
      if (!out.has("last-modified")) {
        try {
          const head = await fetch(hit.url, {
            method: "HEAD",
            redirect: "follow",
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          const value = head.headers.get("last-modified");
          if (value) out.set("last-modified", value);
        } catch {
          // 保留已有的 304 响应。
        }
      }
      return new Response(null, { status: 304, headers: out });
    }

    if (upstream.status === 416) {
      const out = new Headers();
      for (const name of ["content-range", "content-type", "etag"]) {
        const value = upstream.headers.get(name);
        if (value) out.set(name, value);
      }
      out.set("cache-control", "no-store");
      out.set("x-content-type-options", "nosniff");
      out.set("access-control-allow-origin", "*");
      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: 416,
        headers: out,
      });
    }

    if (upstream.status !== 200 && upstream.status !== 206) {
      return error(upstream.status === 404 ? 404 : 502, "upstream_error");
    }

    const out = new Headers();
    for (const name of [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
    ]) {
      const value = upstream.headers.get(name);
      if (value) out.set(name, value);
    }
    out.set("content-disposition", `attachment; filename="${hit.asset}"`);
    out.set("x-content-type-options", "nosniff");
    out.set("access-control-allow-origin", "*");
    out.set(
      "cache-control",
      upstream.status === 206 ? "no-store" : `public, max-age=${MAX_AGE_SECONDS}`,
    );

    const response = new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers: out,
    });

    if (cacheable && upstream.status === 200) {
      ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
    }

    return response;
  },
};
