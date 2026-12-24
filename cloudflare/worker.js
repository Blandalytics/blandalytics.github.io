// The site behind a sign-in. The baseball pages and /data/<key> (any file of the site's R2 bucket,
// read-only) are for signed-in visitors; /open-data/<key> is for everyone, and serves only the
// folders in OPEN (NBA Shot Charts' data). The open pages and the shared styles never reach this code
// (the "!" paths of run_worker_first in wrangler.jsonc): a new page is private until it's listed there.
//
// Two ways to be signed in: Cloudflare Access's token (the test site), or the site's code. The code is
// the SITE_CODE secret, typed once on the sign-in page, which sets a cookie good for 30 days. The
// cookie is signed with a key made from the code, so changing the code signs everyone out. With
// neither set up, everything private is refused.

const PREFIX = "/data/", OPEN_PREFIX = "/open-data/";
const OPEN = ["nba/"];
const OPEN_PATHS = new Set(["/", "/index.html", "/404.html"]);
const COOKIE = "__Host-site", COOKIE_DAYS = 30;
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

async function accessSignedIn(request, env) {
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

const text = new TextEncoder();
const hmacKey = async (code) => crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", text.encode(`site-cookie:${code}`)),
  { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g), (x) => parseInt(x, 16));

async function codeSignedIn(request, env) {
  if (!env.SITE_CODE) return false;
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d{10,12})\\.([0-9a-f]{64})(?:;|$)`).exec(request.headers.get("cookie") || "");
  if (!m || Number(m[1]) <= Date.now() / 1000) return false;
  return crypto.subtle.verify("HMAC", await hmacKey(env.SITE_CODE), unhex(m[2]), text.encode(m[1]));
}

const signedIn = async (request, env) => (await codeSignedIn(request, env)) || accessSignedIn(request, env);

// compared as hashes, so the time taken says nothing about how much of a guess was right
async function codeMatches(guess, code) {
  const [a, b] = (await Promise.all([guess, code].map((s) => crypto.subtle.digest("SHA-256", text.encode(s))))).map((d) => new Uint8Array(d));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// where to go after signing in: a path of this site only
function nextPath(value) {
  try {
    const u = new URL(value || "/", "https://site.invalid");
    return u.origin === "https://site.invalid" && !u.pathname.startsWith("//") && u.pathname !== "/sign-in" ? u.pathname + u.search : "/";
  } catch { return "/"; }
}

const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Design to Reduce Eye Strain, Wine theme, as on the homepage: the values are that system's tokens
function signInPage(status, next, message = "") {
  const face = (file, weight) => `@font-face{font-family:"Atkinson Hyperlegible Next";src:url("/assets/fonts/atkinson/AtkinsonHyperlegibleNext-${file}.woff2") format("woff2");font-weight:${weight};font-display:swap}`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#1C0D0F"><title>Sign in · Blandalytics</title>
<link rel="preload" as="font" type="font/woff2" href="/assets/fonts/atkinson/AtkinsonHyperlegibleNext-Regular.woff2" crossorigin><style>
${face("Regular", 400)}${face("Medium", 500)}${face("SemiBold", 600)}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:24px 20px;background:#1C0D0F;color:#E4DFDF;font:400 1.125rem/1.6 "Atkinson Hyperlegible Next",Verdana,system-ui,sans-serif}
main{width:100%;max-width:26rem;padding:32px;border-radius:18px;background:#2B181B}
h1{margin:0 0 .25em;color:#87B7E1;font-size:2.25rem;font-weight:600;line-height:1.2}
p{margin:0}form{margin-top:24px}
label{display:block;margin-bottom:8px;color:#C9C2C3;font-size:.9375rem;font-weight:500;line-height:1.4}
input,button{width:100%;min-height:48px;border-radius:10px;font:inherit;color:#E4DFDF}
input{padding:8px 14px;border:1px solid #918788;background:#351F22}
input:hover{border-color:#C9C2C3}input[aria-invalid]{border-color:#FDA19E}
button{margin-top:16px;padding:8px 14px;border:1px solid #87B7E1;background:#236192;font-weight:600;cursor:pointer}
button:hover{border-color:#E4DFDF}
:focus-visible{outline:2.5px solid #FBD530;outline-offset:2px}
.error{display:flex;gap:8px;margin-top:12px;color:#FDA19E;font-size:1rem;line-height:1.5}.error svg{flex:none;width:20px;height:20px;margin-top:2px}
a{display:inline-block;margin-top:16px;padding:8px 0;color:#87B7E1;text-decoration:underline;text-underline-offset:.18em}
@media(max-width:600px){main{padding:24px}h1{font-size:1.875rem}}
@media(max-width:400px){body{padding:24px 16px}}
</style></head><body><main><h1>Sign in</h1><p>This page needs an access code.</p>
<form method="post" action="/sign-in"><input type="hidden" name="next" value="${esc(next)}">
<label for="code">Access code</label><input id="code" name="code" type="password" autocomplete="current-password" required autofocus${message ? ' aria-invalid="true" aria-describedby="error"' : ""}>
${message ? `<p class="error" id="error" role="alert"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="8"/><path d="M10 6v4.5M10 13.75v.01"/></svg><span>${esc(message)}</span></p>` : ""}<button>Open the page</button></form>
<a href="/">Back to the homepage</a></main></body></html>`;
  return new Response(html, { status, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  } });
}

async function signIn(request, env, url) {
  if (request.method === "GET" || request.method === "HEAD") return signInPage(200, nextPath(url.searchParams.get("next")));
  if (request.method !== "POST") return refuse(405, "Not allowed", { allow: "GET, HEAD, POST" });
  if (Number(request.headers.get("content-length") || 0) > 4096) return refuse(413, "Too large");
  let form;
  try { form = await request.formData(); } catch { return refuse(400, "Bad form"); }
  const next = nextPath(String(form.get("next") || "/"));
  if (!env.SITE_CODE) return signInPage(503, next, "Sign-in isn't set up yet.");
  const who = request.headers.get("cf-connecting-ip") || "unknown";
  if (env.SIGN_IN_LIMIT && !(await env.SIGN_IN_LIMIT.limit({ key: who })).success) return signInPage(429, next, "Too many tries. Wait a minute, then try again.");
  if (!(await codeMatches(String(form.get("code") || "").trim(), env.SITE_CODE.trim()))) return signInPage(401, next, "That code isn't right. Check it and try again.");
  const age = COOKIE_DAYS * 86400, until = String(Math.floor(Date.now() / 1000) + age);
  const sig = hex(await crypto.subtle.sign("HMAC", await hmacKey(env.SITE_CODE), text.encode(until)));
  return new Response(null, { status: 303, headers: {
    location: next, "cache-control": "no-store", "set-cookie": `${COOKIE}=${until}.${sig}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`,
  } });
}

// a page or one of its files. A visitor who isn't signed in gets the sign-in page in place of a
// page, and a plain refusal in place of a script or an image
async function page(request, env, url) {
  if (OPEN_PATHS.has(url.pathname)) return env.ASSETS.fetch(request);
  if (!(await signedIn(request, env))) {
    const wantsPage = request.method === "GET" && (request.headers.get("accept") || "").includes("text/html");
    return wantsPage ? signInPage(401, nextPath(url.pathname + url.search)) : refuse(401, "Sign in to open this");
  }
  const r = await env.ASSETS.fetch(request), headers = new Headers(r.headers);
  headers.set("cache-control", "private, max-age=0, must-revalidate");
  return new Response(r.body, { status: r.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const open = url.pathname.startsWith(OPEN_PREFIX);
    if (url.pathname === "/sign-in") return signIn(request, env, url);
    if (!open && !url.pathname.startsWith(PREFIX)) return page(request, env, url);
    if (request.method !== "GET" && request.method !== "HEAD") return refuse(405, "Read only", { allow: "GET, HEAD" });
    if (!open && !(await signedIn(request, env))) return refuse(401, "Sign in to read this file");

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
