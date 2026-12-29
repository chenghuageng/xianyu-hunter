import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';

const SESSION_COOKIE = 'xianyu_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 64;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILS = 10;

export function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  let hostname = '';
  let port = '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end <= 1) return null;
    hostname = trimmed.slice(1, end).toLowerCase();
    const rest = trimmed.slice(end + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon !== -1 && trimmed.indexOf(':') === colon) {
      hostname = trimmed.slice(0, colon).toLowerCase();
      port = trimmed.slice(colon + 1);
      if (!/^\d{1,5}$/.test(port)) return null;
    } else if (trimmed.includes(':')) {
      return null;
    } else {
      hostname = trimmed.toLowerCase();
    }
  }
  if (!hostname) return null;
  if (port) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  }
  return { hostname, port, raw: trimmed.toLowerCase() };
}

export function isPrivateOrTailscaleHost(hostname) {
  if (typeof hostname !== 'string' || !hostname) return false;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  const ipVersion = net.isIP(h);
  if (ipVersion === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 127) return true; // Loopback 127.0.0.0/8
    if (parts[0] === 10) return true; // RFC 1918 10.0.0.0/8
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // RFC 1918 172.16.0.0/12
    if (parts[0] === 192 && parts[1] === 168) return true; // RFC 1918 192.168.0.0/16
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
    if (parts[0] === 169 && parts[1] === 254) return true; // Link-local 169.254.0.0/16
    return false;
  }
  if (ipVersion === 6) {
    const normalized = h.split('%')[0];
    if (normalized === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true; // ULA fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true; // Link-local fe80::/10
    if (normalized.startsWith('::ffff:')) return isPrivateOrTailscaleHost(normalized.slice(7));
    return false;
  }
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(h)) {
    return h.endsWith('.ts.net') || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa');
  }
  return false;
}

export function createAccessPolicy({
  listenHost = '127.0.0.1',
  port = 3000,
  allowPrivateNetwork = false,
  allowedHosts = [],
  allowedOrigins = [],
} = {}) {
  const defaultHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (listenHost && !['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(listenHost)) {
    const formatted = net.isIPv6(listenHost) ? `[${listenHost}]:${port}` : `${listenHost}:${port}`;
    defaultHosts.add(formatted.toLowerCase());
  }
  const explicitHosts = new Set(
    allowedHosts.map(x => String(x || '').trim().toLowerCase()).filter(Boolean)
  );
  const explicitOrigins = new Set(
    allowedOrigins.map(x => {
      try {
        const u = new URL(String(x || '').trim());
        return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.origin.toLowerCase() : '';
      } catch {
        return '';
      }
    }).filter(Boolean)
  );

  function isValidHost(req) {
    const parsed = parseHostHeader(req?.headers?.host);
    if (!parsed) return false;
    if (defaultHosts.has(parsed.raw)) return true;
    if (explicitHosts.has(parsed.raw) || explicitHosts.has(parsed.hostname)) return true;
    if (allowPrivateNetwork && isPrivateOrTailscaleHost(parsed.hostname)) return true;
    return false;
  }

  function isValidOrigin(req, { requireOrigin = false } = {}) {
    const origin = req?.headers?.origin;
    if (!origin) return !requireOrigin;
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return false;
    }
    if (!['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.username || parsedOrigin.password) return false;
    if (parsedOrigin.origin !== origin) return false;
    if (explicitOrigins.has(parsedOrigin.origin.toLowerCase())) return true;
    const hostParsed = parseHostHeader(req?.headers?.host);
    if (!hostParsed) return false;
    return parsedOrigin.host.toLowerCase() === hostParsed.raw;
  }

  return { isValidHost, isValidOrigin, allowPrivateNetwork };
}

export function parseCookies(header) {
  const result = {};
  if (typeof header !== 'string' || !header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function sha256Buffer(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

export function createAuthGate({ password = '' } = {}) {
  const configured = typeof password === 'string' && password.length > 0;
  const expectedHash = configured ? sha256Buffer(password) : null;
  const sessions = new Map();
  const failures = new Map();

  function pruneSessions(nowMs = Date.now()) {
    for (const [token, info] of sessions) {
      if (info.expiresAt <= nowMs) sessions.delete(token);
    }
  }

  function clientIp(req) {
    return req?.socket?.remoteAddress || 'unknown';
  }

  function checkRateLimit(req) {
    const ip = clientIp(req);
    const nowMs = Date.now();
    const entry = failures.get(ip);
    if (!entry) return true;
    if (nowMs - entry.firstAt > FAIL_WINDOW_MS) {
      failures.delete(ip);
      return true;
    }
    return entry.count < MAX_FAILS;
  }

  function recordFailure(req) {
    const ip = clientIp(req);
    const nowMs = Date.now();
    const entry = failures.get(ip);
    if (!entry || nowMs - entry.firstAt > FAIL_WINDOW_MS) {
      failures.set(ip, { count: 1, firstAt: nowMs });
    } else {
      entry.count++;
    }
  }

  function clearFailures(req) {
    failures.delete(clientIp(req));
  }

  function isAuthenticated(req) {
    if (!configured) return true;
    const token = parseCookies(req?.headers?.cookie)[SESSION_COOKIE];
    if (!token) return false;
    const entry = sessions.get(token);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      sessions.delete(token);
      return false;
    }
    entry.expiresAt = Date.now() + SESSION_TTL_MS;
    return true;
  }

  function verifyPassword(candidate) {
    if (!configured) return true;
    if (typeof candidate !== 'string') return false;
    return timingSafeEqual(sha256Buffer(candidate), expectedHash);
  }

  function issueSession(res, req) {
    pruneSessions();
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest) sessions.delete(oldest);
    }
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
    const isHttps = req?.secure || req?.headers?.['x-forwarded-proto'] === 'https';
    const cookie = `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${isHttps ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', cookie);
    return token;
  }

  function clearSession(req, res) {
    const token = parseCookies(req?.headers?.cookie)[SESSION_COOKIE];
    if (token) sessions.delete(token);
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  return {
    enabled: configured,
    isAuthenticated,
    checkRateLimit,
    recordFailure,
    clearFailures,
    verifyPassword,
    issueSession,
    clearSession,
  };
}
