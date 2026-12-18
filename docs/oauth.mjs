export const AUTH_ORIGIN = 'https://pickarm-rule-desk-auth.lclxy1231.workers.dev';
export const STORAGE_KEY = 'rule-desk-github-auth-v1';
export const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const OWNER_ID = 76402568;
const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;

function validSession(session) {
  return typeof session === 'string' && session.length > 0 && session.length <= 4000 && session.split('.').length === 2;
}

export function validAuthMessage(event, expected) {
  const data = event.data;
  if (
    event.origin !== expected.origin
    || event.source !== expected.source
    || data?.type !== 'rule-desk-github-auth'
    || data.nonce !== expected.nonce
    || data.user?.id !== OWNER_ID
    || typeof data.token !== 'string'
    || !TOKEN_RE.test(data.token)
  ) {
    return false;
  }
  if (data.session != null && !validSession(data.session)) return false;
  if (data.expiresAt != null && !Number.isFinite(data.expiresAt)) return false;
  if (data.sessionExpiresAt != null && !Number.isFinite(data.sessionExpiresAt)) return false;
  return true;
}

export function normalizeAuth(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = raw.mode === 'oauth' || raw.mode === 'pat' ? raw.mode : null;
  if (!mode) return null;
  const token = typeof raw.token === 'string' && TOKEN_RE.test(raw.token) ? raw.token : '';
  const session = validSession(raw.session) ? raw.session : null;
  if (!token && !(mode === 'oauth' && session)) return null;
  const expiresAt = Number.isFinite(raw.expiresAt) ? raw.expiresAt : null;
  const sessionExpiresAt = Number.isFinite(raw.sessionExpiresAt) ? raw.sessionExpiresAt : null;
  const user = raw.user && raw.user.id === OWNER_ID && typeof raw.user.login === 'string' && raw.user.login
    ? { id: OWNER_ID, login: raw.user.login }
    : null;
  return { mode, token, session, expiresAt, sessionExpiresAt, user };
}

export function loadStoredAuth(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    return raw ? normalizeAuth(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function saveStoredAuth(auth, storage = globalThis.localStorage) {
  try {
    const clean = normalizeAuth(auth);
    if (!clean) return false;
    storage?.setItem(STORAGE_KEY, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

export function clearStoredAuth(storage = globalThis.localStorage) {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {}
}

export function isTokenFresh(auth, now = Date.now()) {
  if (!auth?.token) return false;
  if (auth.expiresAt == null) return true;
  return auth.expiresAt - now > REFRESH_BUFFER_MS;
}

export async function refreshAuthSession(session, fetchImpl = globalThis.fetch) {
  if (!validSession(session)) {
    const err = Error('缺少登录会话，请重新点击 GitHub 登录');
    err.status = 400;
    err.reauth = true;
    throw err;
  }
  const res = await fetchImpl(`${AUTH_ORIGIN}/refresh`, {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = Error(data?.error || '登录续期失败，请稍后重试');
    err.status = res.status;
    err.reauth = Boolean(data?.reauth ?? (res.status === 401));
    throw err;
  }
  if (data?.user?.id !== OWNER_ID || typeof data?.token !== 'string' || !TOKEN_RE.test(data.token)) {
    const err = Error('登录续期返回数据无效，请重新登录');
    err.status = 502;
    err.reauth = false;
    throw err;
  }
  const expiresAt = Number.isFinite(data.expiresAt)
    ? data.expiresAt
    : (Number.isFinite(data.expiresIn) && data.expiresIn > 0 ? Date.now() + data.expiresIn * 1000 : null);
  return normalizeAuth({
    mode: 'oauth',
    token: data.token,
    session: data.session ?? session,
    expiresAt,
    sessionExpiresAt: Number.isFinite(data.sessionExpiresAt) ? data.sessionExpiresAt : null,
    user: data.user,
  });
}

let pending = false;
export function loginWithGitHub() {
  if (pending) return Promise.reject(Error('已有 GitHub 登录窗口，请在该窗口完成登录'));
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join('');
  const popup = window.open(`${AUTH_ORIGIN}/start?nonce=${nonce}`, 'rule-desk-github-login', 'popup,width=580,height=760');
  if (!popup) return Promise.reject(Error('浏览器阻止了登录弹窗，请允许本网站弹窗后重试'));
  pending = true;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      pending = false;
      window.removeEventListener('message', onMessage);
      clearInterval(closed);
      clearTimeout(timeout);
    };
    const onMessage = event => {
      if (!validAuthMessage(event, { origin: AUTH_ORIGIN, source: popup, nonce })) return;
      cleanup();
      resolve(event.data);
    };
    window.addEventListener('message', onMessage);
    const closed = setInterval(() => {
      if (popup.closed) {
        cleanup();
        reject(Error('GitHub 登录窗口已关闭；如果尚未完成，请重新点击登录'));
      }
    }, 700);
    const timeout = setTimeout(() => {
      cleanup();
      popup.close();
      reject(Error('GitHub 登录超时，请重新登录'));
    }, 610000);
  });
}
