/**
 * Login do painel VIZORA: tela de login + sessão por cookie assinado (HMAC).
 * Protege tudo que passa pelo servidor do painel: páginas, /api, /ai, /snapshots e /socket.io.
 * Ativa somente quando UEFLUX_PANEL_PASSWORD está definida.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

const USER = process.env.UEFLUX_PANEL_USER || 'ueflux';
const PASSWORD = process.env.UEFLUX_PANEL_PASSWORD || '';
const SECRET = process.env.UEFLUX_SESSION_SECRET || randomBytes(32).toString('hex');
const COOKIE = 'ueflux_session';
const SESSION_SECONDS = 12 * 60 * 60;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 60_000;

export const authEnabled = Boolean(PASSWORD);
const loginTemplate = readFileSync(new URL('./login.html', import.meta.url), 'utf-8');
const failures = new Map<string, number[]>();

const sign = (value: string) => createHmac('sha256', SECRET).update(value).digest('base64url');

function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'cmp').update(a).digest();
  const hb = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

export function hasValidSession(req: IncomingMessage): boolean {
  if (!authEnabled) return true;
  const raw = readCookie(req, COOKIE);
  if (!raw) return false;
  const [expires, mac] = raw.split('.');
  if (!expires || !mac || Number(expires) < Date.now() / 1000) return false;
  return safeEqual(mac, sign(`${USER}|${expires}`));
}

const clientIp = (req: IncomingMessage) =>
  String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? '?');

const isHttps = (req: IncomingMessage) =>
  req.headers['x-forwarded-proto'] === 'https' || String(req.headers['cf-visitor'] ?? '').includes('https');

function safeNext(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/login') ? value : '/';
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function sendLogin(res: ServerResponse, next: string, message = '', status = 200) {
  const html = loginTemplate
    .replace('{{NEXT}}', escapeHtml(next))
    .replace('{{MESSAGE}}', message ? `<p class="login-error" role="alert">${escapeHtml(message)}</p>` : '');
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.end(html);
}

function redirect(res: ServerResponse, location: string, cookie?: string) {
  res.statusCode = 303;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  if (cookie) res.setHeader('Set-Cookie', cookie);
  res.end();
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 4096) {
        reject(new Error('corpo grande demais'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handleLoginPost(req: IncomingMessage, res: ServerResponse) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (failures.get(ip) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
  const form = new URLSearchParams(await readBody(req).catch(() => ''));
  const next = safeNext(form.get('next'));
  if (recent.length >= MAX_FAILS) {
    failures.set(ip, recent);
    return sendLogin(res, next, 'Muitas tentativas. Aguarde 1 minuto e tente novamente.', 429);
  }
  const ok = safeEqual(form.get('usuario') ?? '', USER) && safeEqual(form.get('senha') ?? '', PASSWORD);
  if (!ok) {
    recent.push(now);
    failures.set(ip, recent);
    return sendLogin(res, next, 'Usuário ou senha incorretos.', 401);
  }
  failures.delete(ip);
  const expires = Math.floor(now / 1000) + SESSION_SECONDS;
  const cookie = `${COOKIE}=${expires}.${sign(`${USER}|${expires}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}${isHttps(req) ? '; Secure' : ''}`;
  return redirect(res, next, cookie);
}

const PUBLIC = new Set(['/vizora-logo.png', '/favicon.png', '/favicon.ico']);
const isApiLike = (path: string) => /^\/(api|ai|snapshots|socket\.io)(\/|$)/.test(path);

export function panelAuth(): Plugin {
  return {
    name: 'ueflux-panel-auth',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://painel');
        const path = url.pathname;
        if (path === '/logout') {
          return redirect(res, authEnabled ? '/login' : '/', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
        }
        if (!authEnabled) return path === '/login' ? redirect(res, '/') : next();
        if (path === '/login') {
          if (req.method === 'POST') {
            void handleLoginPost(req, res);
            return;
          }
          const target = safeNext(url.searchParams.get('next'));
          return hasValidSession(req) ? redirect(res, target) : sendLogin(res, target);
        }
        if (PUBLIC.has(path) || hasValidSession(req)) return next();
        if (isApiLike(path) || req.method !== 'GET') {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          return res.end('{"error":"login necessário"}');
        }
        return redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
      });
    },
  };
}
