import { Request, Response, NextFunction } from 'express';
import {
  AuthenticatedSession,
  getSessionByToken,
} from '../db/auth-repository.ts';

export const SESSION_COOKIE_NAME = 'deskport_session';
const SESSION_COOKIE_MAX_AGE_SEC = 12 * 60 * 60; // 12 hours (matches SESSION_TTL_MS)

export interface AuthRequest extends Request {
  session?: AuthenticatedSession;
  rawToken?: string;
  authSource?: 'bearer' | 'cookie';
}

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return forwardedProto === 'https';
}

function buildSessionCookieHeader(
  req: Request,
  value: string,
  maxAgeSec: number
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
  ];

  if (isHttpsRequest(req)) {
    // Supports both top-level HTTPS tabs and cross-site preview iframes.
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    // Plain HTTP closed-contour LAN deployment (browsers drop Secure/SameSite=None over HTTP).
    parts.push('SameSite=Lax');
  }

  return parts.join('; ');
}

export function setSessionCookie(
  req: Request,
  res: Response,
  token: string
): void {
  res.append(
    'Set-Cookie',
    buildSessionCookieHeader(req, token, SESSION_COOKIE_MAX_AGE_SEC)
  );
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', buildSessionCookieHeader(req, '', 0));
}

export function extractCookieToken(req: Request): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawVal) return null;
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return null;
    }
  }
  return null;
}

function isMutatingMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return (
    upper === 'POST' ||
    upper === 'PUT' ||
    upper === 'PATCH' ||
    upper === 'DELETE'
  );
}

export function verifyCookieCsrf(req: Request): boolean {
  const originHeader = req.headers.origin;
  const forwardedHost = String(req.headers['x-forwarded-host'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const hostHeader = String(req.headers.host || '')
    .trim()
    .toLowerCase();
  const expectedHost = forwardedHost || hostHeader;

  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    if (!expectedHost) return false;
    try {
      const originUrl = new URL(originHeader.trim());
      return originUrl.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const xRequestedWith = String(req.headers['x-requested-with'] || '').trim();
  return xRequestedWith.length > 0;
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  let token: string | null = null;
  let authSource: 'bearer' | 'cookie' | null = null;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice('Bearer '.length).trim();
    if (bearer) {
      token = bearer;
      authSource = 'bearer';
    }
  }

  if (!token) {
    const cookieToken = extractCookieToken(req);
    if (cookieToken) {
      token = cookieToken;
      authSource = 'cookie';
    }
  }

  if (!token || !authSource) {
    res.status(401).json({ error: 'Требуется авторизация' });
    return;
  }

  if (authSource === 'cookie' && isMutatingMethod(req.method)) {
    if (!verifyCookieCsrf(req)) {
      res.status(403).json({ error: 'Отклонён небезопасный межсайтовый запрос.' });
      return;
    }
  }

  try {
    const session = await getSessionByToken(token);
    if (!session) {
      if (authSource === 'cookie') {
        clearSessionCookie(req, res);
      }
      res.status(401).json({ error: 'Сессия недействительна или истекла' });
      return;
    }
    req.session = session;
    req.rawToken = token;
    req.authSource = authSource;
    next();
  } catch (error) {
    console.error('Session verification error:', error);
    res.status(500).json({ error: 'Ошибка проверки сессии' });
  }
};
