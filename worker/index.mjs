const COMMENTS_FILE = "comments.json";
const BRANCH = "main";

let cachedToken = null;
let tokenExpiresAtMs = 0;
const rateBuckets = new Map();

function toBase64UrlFromString(str) {
  const bytes = new TextEncoder().encode(str);
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toBase64UrlFromBytes(bytes) {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function fromBase64(base64) {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function createAppJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64UrlFromString(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = toBase64UrlFromString(JSON.stringify({
    iat: now - 60,
    exp: now + 540,
    iss: env.GITHUB_APP_ID,
  }));
  const input = `${header}.${payload}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    fromBase64(env.GITHUB_PRIVATE_KEY_DER_BASE64),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    new TextEncoder().encode(input)
  );
  return `${input}.${toBase64UrlFromBytes(new Uint8Array(signature))}`;
}

async function getInstallationToken(env) {
  if (cachedToken && tokenExpiresAtMs > Date.now() + 5 * 60 * 1000) {
    return cachedToken;
  }
  const jwt = await createAppJwt(env);
  const res = await fetch(
    `https://api.github.com/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "anonymous-comments-worker",
      },
    }
  );
  if (!res.ok) {
    throw new Error(`获取 GitHub App Token 失败 (${res.status})`);
  }
  const data = await res.json();
  cachedToken = data.token;
  tokenExpiresAtMs = Date.parse(data.expires_at);
  return cachedToken;
}

async function ghContentFetch(env, token, options = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "anonymous-comments-worker",
    ...(options.headers || {}),
  };
  return fetch(
    `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${COMMENTS_FILE}`,
    { ...options, headers }
  );
}

async function readComments(env, token) {
  const res = await ghContentFetch(env, token);
  if (res.status === 404) return { comments: [], sha: null };
  if (!res.ok) throw new Error(`读取评论失败 (${res.status})`);
  const data = await res.json();
  let text;
  if (data.content && data.encoding !== "none") {
    text = new TextDecoder().decode(fromBase64(data.content));
  } else {
    const rawRes = await fetch(data.download_url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    text = await rawRes.text();
  }
  const parsed = JSON.parse(text || "[]");
  return {
    comments: Array.isArray(parsed) ? parsed : [],
    sha: data.sha,
  };
}

function cleanText(value, maxLen) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen);
}

function corsHeaders(env, request) {
  const allowed = env.ALLOWED_ORIGIN || "https://heooos.github.io";
  const origin = request.headers.get("Origin");
  const allowOrigin = !origin || origin === allowed ? allowed : "";
  return {
    ...(allowOrigin ? { "Access-Control-Allow-Origin": allowOrigin } : {}),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function checkRateLimit(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const limit = 5;
  if (rateBuckets.size > 5000) rateBuckets.clear();
  const bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > windowMs) {
    rateBuckets.set(ip, { start: now, count: 1 });
    return true;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
}

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const cors = corsHeaders(env, request);
  const allowed = env.ALLOWED_ORIGIN || "https://heooos.github.io";
  const origin = request.headers.get("Origin");

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  if (origin && origin !== allowed) {
    return jsonResponse({ ok: false, error: "来源不被允许" }, 403, cors);
  }

  if (request.method === "GET" && (url.pathname === "/api/comments" || url.pathname === "/")) {
    if (url.pathname === "/") {
      return jsonResponse({ ok: true, service: "anonymous-comments-api" }, 200, cors);
    }
    try {
      const cache = caches.default;
      const cacheKey = new Request(`${url.origin}/api/comments?branch=${BRANCH}`, { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedBody = await cached.json();
        return jsonResponse(cachedBody, 200, cors);
      }
      const token = await getInstallationToken(env);
      const { comments } = await readComments(env, token);
      const payload = { ok: true, comments };
      const cacheResponse = new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=15" },
      });
      ctx.waitUntil(cache.put(cacheKey, cacheResponse));
      return jsonResponse(payload, 200, cors);
    } catch (err) {
      return jsonResponse({ ok: false, error: "评论加载失败，请稍后重试" }, 502, cors);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/comments") {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!checkRateLimit(ip)) {
      return jsonResponse({ ok: false, error: "提交太频繁，请 10 分钟后再试" }, 429, cors);
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求格式不正确" }, 400, cors);
    }

    // 蜜罐字段：正常用户不可见，机器人填了则静默丢弃
    if (cleanText(body.website, 200)) {
      return jsonResponse({ ok: true, ignored: true }, 200, cors);
    }

    const name = cleanText(body.name, 30) || "匿名用户";
    const message = cleanText(body.message, 2000);
    if (message.length < 2) {
      return jsonResponse({ ok: false, error: "评论至少需要 2 个字符" }, 400, cors);
    }
    const linkCount = (message.match(/https?:\/\//gi) || []).length;
    if (linkCount > 5) {
      return jsonResponse({ ok: false, error: "评论包含过多链接" }, 400, cors);
    }

    const entry = {
      id: crypto.randomUUID(),
      name,
      message,
      createdAt: new Date().toISOString(),
    };

    try {
      const token = await getInstallationToken(env);
      for (let attempt = 0; attempt < 5; attempt++) {
        const { comments, sha } = await readComments(env, token);
        const next = [entry, ...comments];
        const contentBytes = new TextEncoder().encode(JSON.stringify(next, null, 2) + "\n");
        const putRes = await ghContentFetch(env, token, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: `comment: ${entry.id.slice(0, 8)}`,
            content: toBase64(contentBytes),
            branch: BRANCH,
            ...(sha ? { sha } : {}),
          }),
        });
        if (putRes.status === 409 || putRes.status === 422) {
          await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
          continue;
        }
        if (!putRes.ok) {
          const errText = await putRes.text();
          console.error("GitHub write failed", putRes.status, errText.slice(0, 300));
          return jsonResponse({ ok: false, error: "保存到仓库失败，请稍后重试" }, 502, cors);
        }

        // 清除读取缓存，让页面刷新后立即看到新评论
        const cacheKey = new Request(`${url.origin}/api/comments?branch=${BRANCH}`, { method: "GET" });
        ctx.waitUntil(caches.default.delete(cacheKey));
        return jsonResponse({ ok: true, comment: entry }, 201, cors);
      }
      return jsonResponse({ ok: false, error: "当前提交人数较多，请再试一次" }, 503, cors);
    } catch (err) {
      console.error(err);
      return jsonResponse({ ok: false, error: "评论服务暂时不可用" }, 502, cors);
    }
  }

  return jsonResponse({ ok: false, error: "Not Found" }, 404, cors);
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
