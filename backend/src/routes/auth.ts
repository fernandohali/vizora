import { Router } from 'express';
import { z } from 'zod';
import {
  extractActorFromRequest,
  getAuthMode,
  hashPassword,
  requireBiometricRole,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  signSessionToken,
  verifyPassword,
} from '../middleware/auth.js';
import { prisma } from '../services/prisma.js';

export const authRouter = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
  role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER']).default('OPERATOR'),
});

authRouter.get('/me', async (req, res) => {
  try {
    const mode = await getAuthMode();
    const actor = extractActorFromRequest(req);
    return res.json({
      mode,
      authenticated: Boolean(actor),
      actor: actor ?? (mode === 'compatible'
        ? { id: 'panel-operator', email: 'operator@local', name: 'Operador do Painel', role: 'OPERATOR', via: 'compatible' }
        : null),
    });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

authRouter.post('/login', async (req, res) => {
  try {
    const { email, password } = loginSchema.parse(req.body);
    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'Credenciais inválidas.' });
    }
    const role = (['ADMIN', 'OPERATOR', 'VIEWER'].includes(user.role) ? user.role : 'VIEWER') as 'ADMIN' | 'OPERATOR' | 'VIEWER';
    const token = signSessionToken({ id: user.id, email: user.email, name: user.name, role });
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.COOKIE_SECURE === '1',
      maxAge: SESSION_TTL_MS,
      path: '/',
    });
    return res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Dados de login inválidos.', issues: error.issues });
    }
    return res.status(500).json({ error: (error as Error).message });
  }
});

authRouter.post('/logout', (_req, res) => {
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  return res.json({ success: true });
});

// Cria o primeiro administrador quando ainda não há usuários ou exige ADMIN autenticado.
authRouter.post('/users', async (req, res, next) => {
  const existingUsers = await prisma.user.count();
  if (existingUsers === 0) {
    return next();
  }
  return requireBiometricRole(['ADMIN'])(req, res, next);
}, async (req, res) => {
  try {
    const existingUsers = await prisma.user.count();
    const parsed = createUserSchema.parse(req.body);
    const role = existingUsers === 0 ? 'ADMIN' : parsed.role;
    const created = await prisma.user.create({
      data: {
        email: parsed.email.toLowerCase().trim(),
        name: parsed.name.trim(),
        role,
        passwordHash: hashPassword(parsed.password),
      },
      select: { id: true, email: true, name: true, role: true, createdAt: true },
    });
    return res.status(201).json({ user: created });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Dados inválidos.', issues: error.issues });
    }
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'E-mail já cadastrado.' });
    }
    return res.status(500).json({ error: error.message });
  }
});

authRouter.get('/users', requireBiometricRole(['ADMIN']), async (_req, res) => {
  try {
    const users = await prisma.user.findMany({
      select: { id: true, email: true, name: true, role: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return res.json({ users });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

