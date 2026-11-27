import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { db, User } from './db.js';
import { AuthRequest } from './authMiddleware.js';
import { sendVerificationEmail } from './mailer.js';

const router = Router();
const JWT_SECRET = process.env.JWT_SECRET || 'openmusic_dev_secret_change_me';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const verificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много попыток подтверждения. Попробуйте позже.' },
});

const resendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много запросов на отправку кода. Попробуйте позже.' },
});

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hashCode(code: string, email: string): string {
  // JWT secret acts as a server-side pepper: a stolen DB dump alone is not enough.
  return crypto.createHash('sha256')
    .update(`${code}:${normalizeEmail(email)}:${JWT_SECRET}`)
    .digest('hex');
}

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a || '');
  const right = Buffer.from(b || '');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function makeToken(user: User): string {
  return jwt.sign(
    { userId: user.id, email: user.email },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN as any }
  );
}

function publicUser(user: User) {
  return { id: user.id, email: user.email, verified: user.verified !== false };
}

function deliveryHint(message: string, delivery: Awaited<ReturnType<typeof sendVerificationEmail>>) {
  return {
    message,
    retryAfter: 60,
    previewUrl: delivery.previewUrl,
    devCode: delivery.devCode,
    ...(delivery.error ? { mailError: delivery.error } : {}),
  };
}

async function issueCode(user: User, purpose: 'register' | 'resend') {
  const code = String(crypto.randomInt(100000, 999999)).padStart(6, '0');
  const now = Date.now();
  user.verification = {
    codeHash: hashCode(code, user.email),
    expiresAt: now + CODE_TTL_MS,
    attempts: 0,
    lastSentAt: now,
  };
  db.users.update(user);

  const delivery = await sendVerificationEmail(user.email, code, purpose);
  return deliveryHint(
    purpose === 'resend' ? 'Новый код отправлен на почту' : 'Код подтверждения отправлен на почту',
    delivery
  );
}

function retryAfterSeconds(user: User): number {
  const last = user.verification?.lastSentAt || 0;
  return Math.max(0, Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - last)) / 1000));
}

router.post('/register', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Укажите корректный email' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Пароль должен содержать минимум 6 символов' });
    }

    const existing = db.users.findByEmail(email);
    if (existing) {
      if (existing.verified === false) {
        return res.status(409).json({
          error: 'Этот аккаунт ещё не подтверждён. Введите код или запросите новый.',
          needsVerification: true,
          email,
          retryAfter: retryAfterSeconds(existing),
        });
      }
      return res.status(400).json({ error: 'Пользователь с таким email уже существует' });
    }

    const passwordHash = await bcrypt.hash(password, await bcrypt.genSalt(10));
    const user: User = {
      id: `usr_${Date.now()}${Math.random().toString(36).slice(2, 7)}`,
      email,
      passwordHash,
      verified: false,
    };
    db.users.create(user);

    const hint = await issueCode(user, 'register');
    return res.status(201).json({
      ...hint,
      userId: user.id,
      email: user.email,
      needsVerification: true,
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Не удалось зарегистрировать аккаунт' });
  }
});

router.post('/verify-email', verificationLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code ?? '').replace(/\D/g, '');

    if (!EMAIL_RE.test(email) || code.length !== 6) {
      return res.status(400).json({ error: 'Введите email и 6-значный код', needsVerification: true });
    }

    const user = db.users.findByEmail(email);
    if (!user) {
      return res.status(404).json({ error: 'Аккаунт не найден', needsVerification: true });
    }

    // Idempotent: confirming twice simply signs in again.
    if (user.verified !== false) {
      return res.json({
        message: 'Почта уже подтверждена',
        token: makeToken(user),
        user: publicUser(user),
      });
    }

    const verification = user.verification;
    if (!verification) {
      return res.status(400).json({
        error: 'Код не найден. Запросите новый.',
        needsVerification: true,
      });
    }

    if (Date.now() > verification.expiresAt) {
      return res.status(400).json({
        error: 'Срок действия кода истёк. Запросите новый.',
        codeExpired: true,
        needsVerification: true,
      });
    }

    if (verification.attempts >= MAX_ATTEMPTS) {
      return res.status(429).json({
        error: 'Слишком много неверных попыток. Запросите новый код.',
        blocked: true,
        needsVerification: true,
      });
    }

    if (!hashesEqual(hashCode(code, user.email), verification.codeHash)) {
      verification.attempts += 1;
      db.users.update(user);
      const attemptsLeft = Math.max(0, MAX_ATTEMPTS - verification.attempts);
      if (attemptsLeft === 0) {
        return res.status(429).json({
          error: 'Слишком много неверных попыток. Запросите новый код.',
          blocked: true,
          attemptsLeft: 0,
          needsVerification: true,
        });
      }
      return res.status(400).json({
        error: `Неверный код. Осталось попыток: ${attemptsLeft}`,
        attemptsLeft,
        needsVerification: true,
      });
    }

    user.verified = true;
    delete user.verification;
    db.users.update(user);

    return res.json({
      message: 'Почта подтверждена',
      token: makeToken(user),
      user: publicUser(user),
    });
  } catch (err) {
    console.error('Verify email error:', err);
    return res.status(500).json({ error: 'Не удалось подтвердить почту' });
  }
});

router.post('/resend-code', resendLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Укажите корректный email' });
    }

    const user = db.users.findByEmail(email);
    if (!user) {
      return res.status(404).json({ error: 'Аккаунт не найден' });
    }
    if (user.verified !== false) {
      return res.status(400).json({ error: 'Почта уже подтверждена' });
    }

    const wait = retryAfterSeconds(user);
    if (wait > 0) {
      return res.status(429).json({
        error: `Повторная отправка будет доступна через ${wait} с`,
        retryAfter: wait,
      });
    }

    const hint = await issueCode(user, 'resend');
    return res.json(hint);
  } catch (err) {
    console.error('Resend code error:', err);
    return res.status(500).json({ error: 'Не удалось отправить код повторно' });
  }
});

router.post('/login', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = db.users.findByEmail(email);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (user.verified === false) {
      return res.status(403).json({
        error: 'Подтвердите почту, чтобы войти в OpenMusic',
        needsVerification: true,
        email: user.email,
        retryAfter: retryAfterSeconds(user),
      });
    }

    return res.json({
      message: 'Login successful',
      token: makeToken(user),
      user: publicUser(user),
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
