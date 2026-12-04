import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { prisma } from './db';
import { env } from './env';
import { ApiError } from './errors';

export interface QrPayload {
  membershipId: string;
  businessId: string;
  expiresAt: number;
}

export const QR_TTL_MS = 3 * 60 * 1000;

export function signToken(userId: string): string {
  return jwt.sign({ sub: userId }, env.jwtSecret, { expiresIn: '30d' });
}

export function normalizePhone(input: string): string {
  let digits = String(input).trim().replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!digits.startsWith('+')) {
    if (digits.startsWith('966')) digits = `+${digits}`;
    else if (digits.startsWith('05')) digits = `+966${digits.slice(1)}`;
    else if (digits.startsWith('5') && digits.length === 9) digits = `+966${digits}`;
    else digits = `+${digits}`;
  }
  return digits;
}

export function hashOtp(phone: string, code: string): string {
  return crypto.createHmac('sha256', env.otpSecret).update(`${phone}:${code}`).digest('hex');
}

export function createQrToken(membershipId: string, businessId: string): { token: string; expiresAt: string } {
  const expiresAt = Date.now() + QR_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ m: membershipId, b: businessId, e: expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', env.qrSecret).update(payload).digest('base64url');
  return { token: `${payload}.${signature}`, expiresAt: new Date(expiresAt).toISOString() };
}

export function verifyQrToken(token: string): QrPayload {
  const [payload, signature] = String(token).split('.');
  if (!payload || !signature) {
    throw new ApiError(422, 'INVALID_QR', 'This QR code is not valid');
  }

  const expected = crypto.createHmac('sha256', env.qrSecret).update(payload).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new ApiError(422, 'INVALID_QR', 'This QR code is not valid');
  }

  let parsed: { m?: string; b?: string; e?: number };
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new ApiError(422, 'INVALID_QR', 'This QR code is not valid');
  }

  if (!parsed.m || !parsed.b || !parsed.e) {
    throw new ApiError(422, 'INVALID_QR', 'This QR code is not valid');
  }
  if (Date.now() > parsed.e) {
    throw new ApiError(422, 'QR_EXPIRED', 'This QR code expired — ask the member to refresh');
  }

  return { membershipId: parsed.m, businessId: parsed.b, expiresAt: parsed.e };
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Sign in to continue');
    }

    const token = header.slice('Bearer '.length).trim();
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(token, env.jwtSecret) as jwt.JwtPayload;
    } catch {
      throw new ApiError(401, 'INVALID_TOKEN', 'Your session expired — sign in again');
    }

    if (!payload.sub) {
      throw new ApiError(401, 'INVALID_TOKEN', 'Your session expired — sign in again');
    }

    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) {
      throw new ApiError(401, 'INVALID_TOKEN', 'Your account no longer exists');
    }

    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

export async function requireBusiness(req: Request, _res: Response, next: NextFunction) {
  try {
    if (!req.user) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Sign in to continue');
    }

    const business = await prisma.business.findFirst({
      where: { ownerId: req.user.id },
      orderBy: { createdAt: 'asc' },
    });

    if (!business) {
      throw new ApiError(403, 'NO_BUSINESS', 'Create a business to use the business dashboard');
    }

    req.business = business;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  const user = req.user as { roles: string[]; id: string; phone: string; name: string | null } | undefined;

  if (!user || !user.roles.includes('ADMIN')) {
    next(new ApiError(403, 'FORBIDDEN', 'This area is for Khamsa administrators'));
    return;
  }

  next();
}
