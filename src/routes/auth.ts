import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db';
import { env } from '../env';
import { ApiError, validate } from '../errors';
import { hashOtp, normalizePhone, requireAuth, signToken } from '../auth';
import { randomOtp } from '../lib/codes';
import { serializeBusiness, serializeUser } from '../serializers';

export const authRouter = Router();

const phoneSchema = z.object({ phone: z.string().min(6).max(30) });
const verifySchema = z.object({
  phone: z.string().min(6).max(30),
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
});
const updateSchema = z.object({
  name: z.string().trim().min(1).max(80).nullable().optional(),
  email: z.string().email().nullable().optional(),
  avatarUrl: z.string().url().nullable().optional(),
});

function logOtp(phone: string, code: string) {
  const line = '─'.repeat(46);
  console.log(`\n  ┌${line}┐`);
  console.log(`  │  Khamsa OTP for ${phone.padEnd(28)}│`);
  console.log(`  │  ${code.padEnd(43)}│`);
  console.log(`  └${line}┘\n`);
}

authRouter.post('/request-otp', async (req, res) => {
  const { phone: rawPhone } = validate(phoneSchema, req.body);
  const phone = normalizePhone(rawPhone);

  const recent = await prisma.otpCode.findFirst({
    where: { phone },
    orderBy: { createdAt: 'desc' },
  });

  if (recent && !recent.consumedAt && Date.now() - recent.createdAt.getTime() < 20_000) {
    throw new ApiError(429, 'OTP_RATE_LIMITED', 'Wait a few seconds before requesting another code');
  }

  const code = randomOtp();
  const expiresAt = new Date(Date.now() + env.otpTtlMinutes * 60 * 1000);

  await prisma.otpCode.create({
    data: { phone, codeHash: hashOtp(phone, code), expiresAt },
  });

  if (env.otpDevMode) logOtp(phone, code);

  res.json({
    ok: true,
    phone,
    expiresAt: expiresAt.toISOString(),
    ...(env.otpDevMode ? { devCode: code } : {}),
  });
});

authRouter.post('/verify-otp', async (req, res) => {
  const { phone: rawPhone, code } = validate(verifySchema, req.body);
  const phone = normalizePhone(rawPhone);

  const record = await prisma.otpCode.findFirst({
    where: { phone, consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });

  if (!record) {
    throw new ApiError(400, 'OTP_EXPIRED', 'That code expired — request a new one');
  }

  if (record.attempts >= 5) {
    throw new ApiError(429, 'OTP_LOCKED', 'Too many attempts — request a new code');
  }

  if (record.codeHash !== hashOtp(phone, code)) {
    await prisma.otpCode.update({
      where: { id: record.id },
      data: { attempts: { increment: 1 } },
    });
    throw new ApiError(400, 'INVALID_OTP', 'That code is not correct');
  }

  await prisma.otpCode.update({ where: { id: record.id }, data: { consumedAt: new Date() } });

  const user = await prisma.user.upsert({
    where: { phone },
    update: {},
    create: { phone },
  });

  const businesses = await prisma.business.findMany({
    where: { ownerId: user.id },
    orderBy: { createdAt: 'asc' },
  });

  res.json({
    token: signToken(user.id),
    user: serializeUser(user),
    businesses: businesses.map(serializeBusiness),
  });
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const businesses = await prisma.business.findMany({
    where: { ownerId: req.user!.id },
    orderBy: { createdAt: 'asc' },
  });

  res.json({ user: serializeUser(req.user), businesses: businesses.map(serializeBusiness) });
});

authRouter.patch('/me', requireAuth, async (req, res) => {
  const data = validate(updateSchema, req.body);
  const user = await prisma.user.update({ where: { id: req.user!.id }, data });
  res.json({ user: serializeUser(user) });
});
