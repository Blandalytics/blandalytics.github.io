// The site's R2 bucket, read-only. /data/<key> is any file, for signed-in visitors; /open-data/<key>
// is for everyone, and serves only the folders in OPEN (NBA Shot Charts' data). Every other path is a
// static asset and never reaches this code (run_worker_first in wrangler.jsonc).
//
// Cloudflare Access signs visitors in before a request gets here. The Worker checks Access's token
// again, so a route or an Access application set up wrong refuses the data instead of exposing it.

const PREFIX = "/data/", OPEN_PREFIX = "/open-data/";
const OPEN = ["nba/"];
const KEYS_TTL = 60 * 60 * 1000;
let keyCache = { at: 0, keys: new Map() };

const refuse = (status, text, headers = {}) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });

const bytes = (b64url) => {
  const s = atob(b64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const json = (b64url) => JSON.parse(new TextDecoder().decode(bytes(b64url)));

// Access rotates its signing keys: read them again hourly, or when a token names an unknown one
// (at most once a minute, so made-up key ids can't turn into a request each)
async function signingKey(team, kid) {
  const age = Date.now() - keyCache.at;
  if (age > KEYS_TTL || (!keyCache.keys.has(kid) && age > 60 * 1000)) {
    const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!r.ok) throw new Error(`Access certs: ${r.status}`);
    const keys = new Map();
    for (const jwk of (await r.json()).keys) {
      keys.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    }
    keyCache = { at: Date.now(), keys };
  }
  return keyCache.keys.get(kid);
}

async function signedIn(request, env) {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || !env.ACCESS_TEAM || !env.ACCESS_AUD) return false;
  try {
    const [head, body, sig] = token.split(".");
    const { alg, kid } = json(head);
    if (alg !== "RS256") return false;
    const key = await signingKey(env.ACCESS_TEAM, kid);
    if (!key) return false;
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes(sig), new TextEncoder().encode(`${head}.${body}`)))) return false;
    const claims = json(body), now = Date.now() / 1000;
    return [].concat(claims.aud).includes(env.ACCESS_AUD) && claims.iss === `https://${env.ACCESS_TEAM}`
      && claims.exp > now && !(claims.nbf > now + 60);
  } catch (e) {
    console.error("Access token check failed:", e.message);
    return false;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const open = url.pathname.startsWith(OPEN_PREFIX);
    if (!open && !url.pathname.startsWith(PREFIX)) return env.ASSETS.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") return refuse(405, "Read only", { allow: "GET, HEAD" });
    if (!open && !(await signedIn(request, env))) return refuse(403, "Sign in to read this file");

    let key;
    try { key = decodeURIComponent(url.pathname.slice((open ? OPEN_PREFIX : PREFIX).length)); } catch { return refuse(400, "Bad path"); }
    // the homepage asks this to know whether to label the baseball tiles "Sign in"
    if (!open && key === "signed-in") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    if (!key || key.split("/").includes("..") || (open && !OPEN.some((folder) => key.startsWith(folder)))) return refuse(404, "Not found");

    const ranged = request.method === "GET" && request.headers.has("range");
    let object;
    try {
      object = request.method === "HEAD" ? await env.BUCKET.head(key)
        : await env.BUCKET.get(key, { onlyIf: request.headers, ...(ranged ? { range: request.headers } : {}) });
    } catch (e) {
      if (ranged) return refuse(416, "Range not satisfiable");
      throw e;
    }
    if (!object) return refuse(404, "Not found");

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("last-modified", object.uploaded.toUTCString());
    headers.set("accept-ranges", "bytes");
    headers.set("x-content-type-options", "nosniff");
    // The visitor's own browser may keep a copy for as long as the file allows; a shared cache may
    // not, except of the open files
    const age = /max-age=(\d+)/.exec(headers.get("cache-control") || "");
    headers.set("cache-control", `${open ? "public" : "private"}, ${age ? `max-age=${age[1]}` : "no-cache"}`);

    if (request.method === "HEAD") {
      headers.set("content-length", String(object.size));
      return new Response(null, { headers });
    }
    // no body: an If-None-Match / If-Modified-Since the file still meets, or a failed If-Match
    if (!object.body) {
      const cond = request.headers.has("if-none-match") || request.headers.has("if-modified-since");
      return new Response(null, { status: cond ? 304 : 412, headers });
    }
    // a file stored compressed goes out as it is, not compressed again
    const init = { headers, ...(headers.has("content-encoding") ? { encodeBody: "manual" } : {}) };
    if (ranged && object.range) {
      const { offset = 0, length = object.size - offset } = object.range;
      headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
      return new Response(object.body, { ...init, status: 206 });
    }
    return new Response(object.body, init);
  },
};
