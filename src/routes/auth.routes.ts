import { Router } from 'express';
import { z } from 'zod';
import { validateBody } from '../middleware/validate.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { ApiError } from '../lib/errors.js';
import * as authService from '../services/auth.service.js';
import { recordEvent } from '../services/log.service.js';

export const authRouter = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
  displayName: z.string().min(1).max(80).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

authRouter.post('/register', validateBody(registerSchema), async (req, res) => {
  const { user, tokens } = await authService.register(req.body);
  await recordEvent({
    userId: user.id,
    event: 'auth.registered',
    requestId: req.requestId,
    context: { email: user.email },
  });
  res.status(201).json({ user, ...tokens });
});

authRouter.post('/login', validateBody(loginSchema), async (req, res) => {
  const { user, tokens } = await authService.login(req.body);
  await recordEvent({
    userId: user.id,
    event: 'auth.login',
    requestId: req.requestId,
  });
  res.json({ user, ...tokens });
});

authRouter.post('/refresh', validateBody(refreshSchema), async (req, res) => {
  const tokens = await authService.refresh(req.body.refreshToken);
  res.json(tokens);
});

authRouter.post('/logout', validateBody(refreshSchema), async (req, res) => {
  await authService.logout(req.body.refreshToken);
  res.status(204).send();
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const user = await authService.getUserById(currentUser(req).id);
  if (!user) throw ApiError.notFound('User not found');
  res.json({ user });
});
