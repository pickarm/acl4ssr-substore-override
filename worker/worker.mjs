// Cloudflare Worker: GitHub App user authorization and live uncached personal rule delivery.
// Never log request URLs, authorization codes, client secrets, or tokens.
const OWNER_ID = 76402568;
const REPO_ID = 1338627461;
const REPO_SLUG = 'pickarm/acl4ssr-substore-override';
const FRONTEND = 'https://pickarm.github.io/acl4ssr-substore-override/';
const ORIGIN = new URL(FRONTEND).origin;
const RULES_PATH_RE = /^\/rules\/((?:mihomo|loon|shadowrocket)\/[a-z0-9-]+\.list|(?:direct|proxy|ai|reject|loon-geoip)\.list|(?:loon|shadowrocket)-snippet\.conf)$/;
const HEAD_TTL_MS = 3000;
const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;
const encoder = new TextEncoder();
const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const decode = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), x => x.charCodeAt(0));
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

let cachedHead = { sha: null, ts: 0 };
let headInFlight = null;

export function resetRulesCache() {
  cachedHead = { sha: null, ts: 0 };
  headInFlight = null;
}

function makeError(message, { status, reauth = false } = {}) {
  const err = Error(message);
  if (status !== undefined) err.status = status;
  err.reauth = reauth;
  return err;
}

async function key(secret, purpose = 'rule-desk-oauth-state-v1') {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${purpose}:${secret}`));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function sealWithPurpose(data, secret, purpose) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(secret, purpose), encoder.encode(JSON.stringify(data)));
  return `${base64url(iv)}.${base64url(body)}`;
}

async function unsealWithPurpose(token, secret, purpose) {
  const [iv, body] = token.split('.');
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv) }, await key(secret, purpose), decode(body));
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function seal(data, secret) {
  return sealWithPurpose(data, secret, 'rule-desk-oauth-state-v1');
}

export async function unseal(state, secret, now = Date.now()) {
  if (typeof state !== 'string' || state.length > 3000 || state.split('.').length !== 2) throw Error('授权状态无效，请重新点击登录');
  try {
    const data = await unsealWithPurpose(state, secret, 'rule-desk-oauth-state-v1');
    if (data.version !== 1 || !Number.isFinite(data.expires) || data.expires < now || data.expires > now + 601000 || !/^[A-Za-z0-9_-]{32,100}$/.test(data.nonce) || !/^[A-Za-z0-9_-]{43}$/.test(data.verifier)) throw Error();
    return data;
  } catch {
    throw Error('授权已过期或状态校验失败，请重新点击登录');
  }
}

export async function sealSession(data, secret) {
  return sealWithPurpose(data, secret, 'rule-desk-refresh-session-v1');
}

export async function unsealSession(session, secret, now = Date.now()) {
  if (typeof session !== 'string' || session.length > 4000 || session.split('.').length !== 2) {
    throw makeError('登录会话已过期或无效，请重新点击 GitHub 登录', { reauth: true });
  }
  try {
    const data = await unsealWithPurpose(session, secret, 'rule-desk-refresh-session-v1');
    if (
      data.version !== 1
      || data.uid !== OWNER_ID
      || typeof data.login !== 'string'
      || data.login.length === 0
      || data.login.length > 100
      || typeof data.refreshToken !== 'string'
      || !TOKEN_RE.test(data.refreshToken)
      || !Number.isFinite(data.expires)
      || data.expires <= now
      || data.expires > now + 366 * 86400 * 1000
    ) {
      throw Error();
    }
    return data;
  } catch {
    throw makeError('登录会话已过期或无效，请重新点击 GitHub 登录', { reauth: true });
  }
}

function reply(body, status = 200) {
  return new Response(body, { status, headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' } });
}

function jsonReply(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

async function github(path, token) {
  const res = await fetch('https://api.github.com' + path, {
    signal: AbortSignal.timeout(15000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pickarm-rule-desk',
    },
  });
  if (!res.ok) {
    throw makeError('GitHub 权限检查失败，请确认已将应用安装到规则仓库', {
      status: res.status,
      reauth: res.status === 401 || res.status === 403,
    });
  }
  return res.json();
}

export async function authorizeAccount(token, appId) {
  const user = await github('/user', token);
  if (user.id !== OWNER_ID) throw makeError('仅允许仓库所有者 pickarm 登录', { reauth: true });
  const installations = await github('/user/installations?per_page=100', token);
  const installation = installations.installations?.find(i => String(i.app_id) === String(appId) && i.permissions?.contents === 'write');
  if (!installation) throw makeError('请先安装 Rule Desk GitHub App，并授权规则仓库的 Contents 读写权限', { reauth: true });
  const accessible = await github(`/user/installations/${installation.id}/repositories?per_page=100`, token);
  if (!accessible.repositories?.some(r => r.id === REPO_ID)) throw makeError('该应用尚未获准访问 acl4ssr-substore-override 仓库', { reauth: true });
  return user;
}

async function buildAuthPayload(result, user, secret, fallbackRefreshToken = null, now = Date.now()) {
  const expiresIn = Number.isFinite(result.expires_in) && result.expires_in > 0 ? result.expires_in : null;
  const expiresAt = expiresIn ? now + expiresIn * 1000 : null;
  const refreshToken = typeof result.refresh_token === 'string' && TOKEN_RE.test(result.refresh_token)
    ? result.refresh_token
    : fallbackRefreshToken;
  let session = null;
  let sessionExpiresAt = null;
  if (refreshToken && TOKEN_RE.test(refreshToken)) {
    const refreshExpiresIn = Number.isFinite(result.refresh_token_expires_in) && result.refresh_token_expires_in > 0
      ? Math.min(result.refresh_token_expires_in, 366 * 86400)
      : 180 * 86400;
    sessionExpiresAt = now + refreshExpiresIn * 1000;
    session = await sealSession({
      version: 1,
      uid: user.id,
      login: user.login,
      refreshToken,
      expires: sessionExpiresAt,
    }, secret);
  }
  return {
    type: 'rule-desk-github-auth',
    token: result.access_token,
    user: { id: user.id, login: user.login },
    expiresIn,
    expiresAt,
    session,
    sessionExpiresAt,
  };
}

function finish(payload) {
  const nonce = random();
  const safe = JSON.stringify(payload).replaceAll('<', '\\u003c');
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>GitHub 登录成功</title><h2>GitHub 登录成功</h2><p>正在返回规则管理网页。若窗口没有关闭，请返回原来的网页。</p><script nonce="${nonce}">if(window.opener){window.opener.postMessage(${safe},${JSON.stringify(ORIGIN)});window.close();}</script></html>`;
  return new Response(html, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}

export async function resolveMainSha(force = false, now = Date.now()) {
  if (!force && cachedHead.sha && now - cachedHead.ts < HEAD_TTL_MS) return cachedHead.sha;
  if (!force && headInFlight) return headInFlight;

  const task = (async () => {
    const res = await fetch(`https://github.com/${REPO_SLUG}.git/info/refs?service=git-upload-pack`, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'git/2.45.0', 'Cache-Control': 'no-cache' },
    });
    if (!res.ok) throw Error(`info/refs HTTP ${res.status}`);
    const text = await res.text();
    const match = text.match(/([0-9a-f]{40})[ \t]+refs\/heads\/main(?:\r?\n|$)/);
    if (!match) throw Error('main ref missing');
    cachedHead = { sha: match[1], ts: Date.now() };
    return match[1];
  })();

  if (!force) headInFlight = task;
  try {
    return await task;
  } finally {
    if (headInFlight === task) headInFlight = null;
  }
}

async function serveRule(request, relPath) {
  const url = new URL(request.url);
  const force = url.searchParams.get('fresh') === '1';
  const isHead = request.method === 'HEAD';
  const ruleHeaders = {
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };

  try {
    const sha = await resolveMainSha(force);
    const etag = `"${sha}:${relPath}"`;
    const ifNoneMatch = request.headers.get('If-None-Match');
    if (ifNoneMatch && ifNoneMatch.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag)) {
      return new Response(null, { status: 304, headers: { ...ruleHeaders, ETag: etag, 'X-Rule-Commit': sha } });
    }
    const rawRes = await fetch(`https://raw.githubusercontent.com/${REPO_SLUG}/${sha}/personal/${relPath}`, {
      signal: AbortSignal.timeout(12000),
      cf: { cacheTtl: 86400, cacheEverything: true },
    });
    if (rawRes.status === 404) {
      return new Response('Rule file not found', { status: 404, headers: { ...ruleHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (!rawRes.ok) throw Error(`raw SHA HTTP ${rawRes.status}`);
    const body = isHead ? null : await rawRes.text();
    return new Response(body, {
      status: 200,
      headers: { ...ruleHeaders, 'Content-Type': 'text/plain; charset=utf-8', ETag: etag, 'X-Rule-Commit': sha },
    });
  } catch {
    try {
      const fallback = await fetch(`https://raw.githubusercontent.com/${REPO_SLUG}/main/personal/${relPath}`, {
        signal: AbortSignal.timeout(12000),
      });
      if (fallback.status === 404) {
        return new Response('Rule file not found', { status: 404, headers: { ...ruleHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      if (!fallback.ok) throw Error(`raw fallback HTTP ${fallback.status}`);
      const body = isHead ? null : await fallback.text();
      return new Response(body, {
        status: 200,
        headers: { ...ruleHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'X-Rule-Fallback': 'raw-main' },
      });
    } catch {
      return new Response('规则源暂时不可用，请稍后重试', { status: 502, headers: { ...ruleHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  }
}

async function handleRefresh(request, env) {
  if (!['OPTIONS', 'POST'].includes(request.method)) return reply('Method not allowed', 405);
  if (request.headers.get('Origin') !== ORIGIN) {
    return jsonReply({ error: '不允许的请求来源', reauth: false }, 403);
  }
  const corsHeaders = { 'Access-Control-Allow-Origin': ORIGIN, Vary: 'Origin' };
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...headers,
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.GITHUB_APP_ID) {
    return jsonReply({ error: '尚未配置 GitHub App', reauth: false }, 503, corsHeaders);
  }
  try {
    const rawBody = await request.text();
    if (rawBody.length > 8192) return jsonReply({ error: '请求体过大', reauth: false }, 400, corsHeaders);
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = null;
    }
    if (!body || typeof body.session !== 'string' || !body.session) {
      return jsonReply({ error: '缺少登录会话，请重新点击 GitHub 登录', reauth: true }, 400, corsHeaders);
    }
    const saved = await unsealSession(body.session, env.GITHUB_CLIENT_SECRET);
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'pickarm-rule-desk',
      },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        grant_type: 'refresh_token',
        refresh_token: saved.refreshToken,
      }),
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok && res.status >= 500) {
      return jsonReply({ error: 'GitHub 服务暂时不可用，请稍后重试', reauth: false }, 502, corsHeaders);
    }
    if (!res.ok || result.error || !result.access_token) {
      return jsonReply({ error: 'GitHub 授权已失效，请重新点击 GitHub 登录', reauth: true }, 401, corsHeaders);
    }
    const user = await authorizeAccount(result.access_token, env.GITHUB_APP_ID);
    const payload = await buildAuthPayload(result, user, env.GITHUB_CLIENT_SECRET, saved.refreshToken);
    return jsonReply(payload, 200, corsHeaders);
  } catch (error) {
    const isReauth = Boolean(error && error.reauth);
    const safe = error instanceof Error && /^(登录|授权|请|仅允许|GitHub|该应用)/.test(error.message)
      ? error.message
      : (isReauth ? 'GitHub 授权已失效，请重新点击 GitHub 登录' : '刷新登录会话失败，请稍后重试');
    return jsonReply({ error: safe, reauth: isReauth }, isReauth ? 401 : 502, corsHeaders);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/rules/')) {
      if (!['GET', 'HEAD'].includes(request.method)) return reply('Method not allowed', 405);
      const match = url.pathname.match(RULES_PATH_RE);
      if (!match) return reply('Rule path not found', 404);
      return serveRule(request, match[1]);
    }
    if (url.pathname === '/refresh') {
      return handleRefresh(request, env);
    }
    if (request.method !== 'GET') return reply('Method not allowed', 405);
    if (url.pathname === '/health') {
      return reply(JSON.stringify({
        service: 'rule-desk-github-login',
        configured: !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.GITHUB_APP_ID),
        refresh: true,
        rulesProxy: true,
      }));
    }
    if (!['/start', '/callback'].includes(url.pathname)) return reply('Rule Desk GitHub login service');
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.GITHUB_APP_ID) {
      return reply('尚未配置 GitHub App。请配置 GITHUB_CLIENT_ID、GITHUB_APP_ID 和加密 Secret GITHUB_CLIENT_SECRET。', 503);
    }
    try {
      const callback = url.origin + '/callback';
      if (url.pathname === '/start') {
        const nonce = url.searchParams.get('nonce');
        if (!/^[A-Za-z0-9_-]{32,100}$/.test(nonce || '')) return reply('请从规则管理网页点击 GitHub 登录', 400);
        const verifier = random();
        const challenge = base64url(await crypto.subtle.digest('SHA-256', encoder.encode(verifier)));
        const state = await seal({ version: 1, expires: Date.now() + 600000, nonce, verifier, callback }, env.GITHUB_CLIENT_SECRET);
        const target = new URL('https://github.com/login/oauth/authorize');
        for (const [name, value] of Object.entries({
          client_id: env.GITHUB_CLIENT_ID,
          redirect_uri: callback,
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          login: 'pickarm',
        })) {
          target.searchParams.set(name, value);
        }
        return new Response(null, { status: 302, headers: { ...headers, Location: target.href } });
      }
      const state = await unseal(url.searchParams.get('state'), env.GITHUB_CLIENT_SECRET);
      if (state.callback !== callback) throw Error('授权回调地址不匹配，请重新登录');
      if (url.searchParams.get('error')) throw Error('GitHub 授权已取消，请返回网页重试');
      const code = url.searchParams.get('code');
      if (!code || code.length > 512) throw Error('GitHub 没有返回有效授权码');
      const res = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'pickarm-rule-desk',
        },
        body: new URLSearchParams({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: callback,
          code_verifier: state.verifier,
        }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result.access_token) throw Error('GitHub 授权码交换失败，请重新登录');
      const user = await authorizeAccount(result.access_token, env.GITHUB_APP_ID);
      const payload = await buildAuthPayload(result, user, env.GITHUB_CLIENT_SECRET);
      return finish({ ...payload, nonce: state.nonce });
    } catch (error) {
      // Errors are deliberately small, fixed messages without external response bodies.
      const safe = error instanceof Error && /^(授权|请|仅允许|GitHub|该应用)/.test(error.message)
        ? error.message
        : '登录处理失败，请返回规则管理页重新登录';
      return reply(safe, 400);
    }
  },
};
