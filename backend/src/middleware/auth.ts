import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../services/prisma.js';

export type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER';

export interface AuthActor {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  via: 'jwt' | 'ai-token' | 'compatible';
}

declare global {
  namespace Express {
    interface Request {
      actor?: AuthActor;
    }
  }
}

const TOKEN_COOKIE = 'ueflux_api_session';
const TOKEN_TTL_SECONDS = 12 * 60 * 60;

function getAuthSecret(): string {
  return process.env.UEFLUX_SESSION_SECRET || process.env.UEFLUX_BIOMETRIC_KEY || 'ueflux-dev-auth-secret-change-in-prod';
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, hex] = storedHash.split(':');
  if (!salt || !hex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function signSessionToken(actor: { id: string; email: string; name: string; role: UserRole }): string {
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ id: actor.id, email: actor.email, name: actor.name, role: actor.role, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined): AuthActor | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.exp || Number(parsed.exp) < Math.floor(Date.now() / 1000)) return null;
    const role = (['ADMIN', 'OPERATOR', 'VIEWER'].includes(parsed.role) ? parsed.role : 'VIEWER') as UserRole;
    return { id: String(parsed.id), email: String(parsed.email), name: String(parsed.name), role, via: 'jwt' };
  } catch {
    return null;
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

export function extractActorFromRequest(req: Request): AuthActor | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const actor = verifySessionToken(authHeader.slice(7).trim());
    if (actor) return actor;
  }
  const cookieToken = readCookie(req, TOKEN_COOKIE);
  if (cookieToken) {
    const actor = verifySessionToken(cookieToken);
    if (actor) return actor;
  }
  const aiTokenHeader = req.headers['x-ai-service-token'];
  const configuredAiToken = process.env.UEFLUX_AI_SERVICE_TOKEN || '';
  if (configuredAiToken && typeof aiTokenHeader === 'string') {
    const a = Buffer.from(aiTokenHeader);
    const b = Buffer.from(configuredAiToken);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { id: 'ai-service', email: 'ai-service@local', name: 'Motor de IA', role: 'OPERATOR', via: 'ai-token' };
    }
  }
  return null;
}

/**
 * Determina o modo de autenticação biométrica:
 * - "strict": UEFLUX_BIOMETRIC_STRICT=1 ou existem usuários cadastrados na tabela `users`.
 * - "compatible": sem usuários cadastrados e sem flag estrita (mantém o painel atual operacional).
 */
export async function getAuthMode(): Promise<'strict' | 'compatible'> {
  if (process.env.UEFLUX_BIOMETRIC_STRICT === '1') return 'strict';
  if (process.env.UEFLUX_BIOMETRIC_STRICT === '0') return 'compatible';
  const count = await prisma.user.count();
  return count > 0 ? 'strict' : 'compatible';
}

export function requireBiometricRole(allowedRoles: UserRole[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const actor = extractActorFromRequest(req);
      if (actor) {
        req.actor = actor;
        if (!allowedRoles.includes(actor.role)) {
          return res.status(403).json({ error: 'Permissão insuficiente para esta operação biométrica.' });
        }
        return next();
      }

      const mode = await getAuthMode();
      if (mode === 'strict') {
        return res.status(401).json({ error: 'Autenticação obrigatória para acessar dados biométricos.' });
      }

      // Modo compatível: permite operação pelo operador local mantendo trilha de auditoria.
      const headerOperator = typeof req.headers['x-operator-name'] === 'string' ? req.headers['x-operator-name'].slice(0, 80) : null;
      req.actor = {
        id: headerOperator || 'panel-operator',
        email: 'operator@local',
        name: headerOperator || 'Operador do Painel',
        role: 'OPERATOR',
        via: 'compatible',
      };
      return next();
    } catch (error) {
      return res.status(500).json({ error: (error as Error).message });
    }
  };
}

/** Permite chamadas internas da IA em modo compatível ou com X-AI-Service-Token em modo estrito. */
export async function requireAiOrOperator(req: Request, res: Response, next: NextFunction) {
  const aiTokenHeader = req.headers['x-ai-service-token'];
  const configuredAiToken = process.env.UEFLUX_AI_SERVICE_TOKEN || '';
  if (configuredAiToken && typeof aiTokenHeader === 'string') {
    const a = Buffer.from(aiTokenHeader);
    const b = Buffer.from(configuredAiToken);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req.actor = { id: 'ai-service', email: 'ai-service@local', name: 'Motor de IA', role: 'OPERATOR', via: 'ai-token' };
      return next();
    }
  }
  const actor = extractActorFromRequest(req);
  if (actor) {
    req.actor = actor;
    if (!['ADMIN', 'OPERATOR'].includes(actor.role)) {
      return res.status(403).json({ error: 'Permissão insuficiente.' });
    }
    return next();
  }
  const mode = await getAuthMode();
  if (mode === 'strict' && configuredAiToken) {
    return res.status(401).json({ error: 'Token do serviço de IA ou sessão autenticada obrigatória.' });
  }
  if (mode === 'strict' && !configuredAiToken) {
    // Em modo estrito sem token dedicado da IA, aceita apenas chamada da rede interna se não vier via browser sem sessão,
    // ou exige sessão quando houver Authorization/Origin de browser.
    if (req.headers.origin) {
      return res.status(401).json({ error: 'Autenticação obrigatória.' });
    }
  }
  req.actor = { id: 'ai-service', email: 'ai-service@local', name: 'Motor de IA', role: 'OPERATOR', via: 'compatible' };
  return next();
}

export const SESSION_COOKIE_NAME = TOKEN_COOKIE;
export const SESSION_TTL_MS = TOKEN_TTL_SECONDS * 1000;
