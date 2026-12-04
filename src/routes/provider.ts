import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db';
import { requireAuth, requireBusiness } from '../auth';
import { ApiError, notFound, validate } from '../errors';
import { uniqueSlug } from '../lib/codes';
import { redemptionInclude, transactionInclude } from '../lib/includes';
import { adjustPoints, earnPoints, fulfillStampClaim, redeemReward } from '../services/loyalty';
import {
  rewardExtras,
  serializeBusiness,
  serializeMembership,
  serializeRedemption,
  serializeReward,
  serializeStampClaim,
  serializeTransaction,
  serializeWheelPrize,
} from '../serializers';

export const providerRouter = Router();

providerRouter.use(requireAuth);

const createBusinessSchema = z.object({
  name: z.string().trim().min(2).max(80),
  category: z.string().trim().min(2).max(40),
  description: z.string().trim().max(500).nullable().optional(),
  address: z.string().trim().max(200).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  logoUrl: z.string().url().nullable().optional(),
  bannerUrl: z.string().url()
    .refine((value) => /^https?:\/\//i.test(value), 'Use an HTTP or HTTPS image URL')
    .nullable().optional(),
  currency: z.string().trim().length(3).optional(),
  pointsPerCurrency: z.coerce.number().positive().max(1000).optional(),
  visitTarget: z.coerce.number().int().min(0).max(1000).optional(),
  visitReward: z.string().trim().max(120).nullable().optional(),
  wheelEnabled: z.boolean().optional(),
  wheelCost: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

const updateBusinessSchema = createBusinessSchema.partial();

function assertBusinessActive(business: { active: boolean }) {
  if (!business.active) {
    throw new ApiError(
      403,
      'BUSINESS_SUSPENDED',
      'This business is suspended by Khamsa. Contact support to reactivate it.',
    );
  }
}

providerRouter.post('/business', async (req, res) => {
  const data = validate(createBusinessSchema, req.body);
  const existing = await prisma.business.count({ where: { ownerId: req.user!.id } });
  if (existing > 0) {
    throw new ApiError(409, 'BUSINESS_EXISTS', 'You already have a business');
  }

  const business = await prisma.business.create({
    data: {
      ...data,
      ownerId: req.user!.id,
      slug: await uniqueSlug(data.name),
    },
  });

  if (!req.user!.roles.includes('PROVIDER')) {
    await prisma.user.update({
      where: { id: req.user!.id },
      data: { roles: { push: 'PROVIDER' } },
    });
  }

  res.status(201).json({ business: serializeBusiness(business) });
});

providerRouter.use(requireBusiness);

providerRouter.get('/business', async (req, res) => {
  res.json({ business: serializeBusiness(req.business) });
});

providerRouter.get('/visit-qr', async (req, res) => {
  const businessId = req.business!.id;
  if (!req.business!.visitQrToken) {
    await prisma.business.updateMany({
      where: { id: businessId, visitQrToken: null },
      data: { visitQrToken: randomBytes(32).toString('base64url') },
    });
  }
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId } });
  if (!business.visitQrToken) {
    throw new ApiError(500, 'VISIT_QR_UNAVAILABLE', 'The visit QR could not be generated. Please try again.');
  }
  res.set('Cache-Control', 'no-store').json({ businessId, qrToken: business.visitQrToken });
});

providerRouter.post('/visit-qr/refresh', async (req, res) => {
  const business = await prisma.business.update({
    where: { id: req.business!.id },
    data: { visitQrToken: randomBytes(32).toString('base64url') },
  });
  res.set('Cache-Control', 'no-store').json({ businessId: business.id, qrToken: business.visitQrToken });
});

providerRouter.patch('/business', async (req, res) => {
  const data = validate(updateBusinessSchema, req.body);
  const business = await prisma.business.update({ where: { id: req.business!.id }, data });
  res.json({ business: serializeBusiness(business) });
});

providerRouter.get('/dashboard', async (req, res) => {
  const businessId = req.business!.id;

  const [
    members,
    pointsIssued,
    outstanding,
    redemptions,
    pendingRedemptions,
    activeRewards,
    recentTransactions,
    pendingList,
    topMembers,
    pendingStampClaims,
  ] = await Promise.all([
    prisma.membership.count({ where: { businessId } }),
    prisma.transaction.aggregate({ where: { businessId, type: 'EARN' }, _sum: { points: true } }),
    prisma.membership.aggregate({ where: { businessId }, _sum: { points: true, lifetimePoints: true } }),
    prisma.redemption.count({ where: { businessId } }),
    prisma.redemption.count({ where: { businessId, status: 'PENDING' } }),
    prisma.reward.count({ where: { businessId, active: true } }),
    prisma.transaction.findMany({
      where: { businessId },
      include: transactionInclude,
      orderBy: { createdAt: 'desc' },
      take: 8,
    }),
    prisma.redemption.findMany({
      where: { businessId, status: 'PENDING' },
      include: redemptionInclude,
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
    prisma.membership.findMany({
      where: { businessId },
      include: { user: true, business: true },
      orderBy: { lifetimePoints: 'desc' },
      take: 5,
    }),
    prisma.stampClaim.findMany({
      where: { businessId, status: 'PENDING' },
      include: { business: true, membership: { include: { user: true } } },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
  ]);

  res.json({
    business: serializeBusiness(req.business),
    stats: {
      members,
      pointsIssued: pointsIssued._sum.points ?? 0,
      outstandingPoints: outstanding._sum.points ?? 0,
      lifetimePoints: outstanding._sum.lifetimePoints ?? 0,
      redemptions,
      pendingRedemptions,
      activeRewards,
    },
    recentTransactions: recentTransactions.map(serializeTransaction),
    pendingRedemptions: pendingList.map(serializeRedemption),
    pendingStampClaims: pendingStampClaims.map(serializeStampClaim),
    topMembers: topMembers.map((membership) => serializeMembership(membership)),
  });
});

const scanSchema = z.object({ code: z.string().trim().min(4).max(20) });

providerRouter.post('/scan', async (req, res) => {
  const { code } = validate(scanSchema, req.body);
  assertBusinessActive(req.business!);
  const businessId = req.business!.id;

  const membership = await prisma.membership.findFirst({
    where: { memberCode: code.toUpperCase(), businessId },
    include: { business: true, user: true },
  });

  if (!membership) {
    throw new ApiError(422, 'MEMBER_NOT_FOUND', 'No member found for this code');
  }

  const rewards = await prisma.reward.findMany({
    where: { businessId, active: true },
    orderBy: { pointsCost: 'asc' },
  });

  res.json({
    membership: serializeMembership(membership, rewardExtras(membership.points, rewards)),
  });
});

providerRouter.get('/customers', async (req, res) => {
  const search = String(req.query.search ?? '').trim();
  const take = Math.min(100, Math.max(1, Number(req.query.take ?? 50) || 50));
  const businessId = req.business!.id;

  const where: Prisma.MembershipWhereInput = { businessId };
  if (search) {
    where.OR = [
      { memberCode: { contains: search.toUpperCase() } },
      { user: { name: { contains: search, mode: 'insensitive' } } },
      { user: { phone: { contains: search } } },
    ];
  }

  const [memberships, rewards] = await Promise.all([
    prisma.membership.findMany({
      where,
      include: { business: true, user: true },
      orderBy: { lastActivityAt: 'desc' },
      take,
    }),
    prisma.reward.findMany({ where: { businessId, active: true }, orderBy: { pointsCost: 'asc' } }),
  ]);

  res.json({
    items: memberships.map((membership) =>
      serializeMembership(membership, rewardExtras(membership.points, rewards)),
    ),
  });
});

providerRouter.get('/customers/:membershipId', async (req, res) => {
  const businessId = req.business!.id;
  const membership = await prisma.membership.findFirst({
    where: { id: req.params.membershipId, businessId },
    include: { business: true, user: true },
  });
  if (!membership) throw notFound('Member not found', 'MEMBER_NOT_FOUND');

  const [rewards, transactions, redemptions] = await Promise.all([
    prisma.reward.findMany({ where: { businessId, active: true }, orderBy: { pointsCost: 'asc' } }),
    prisma.transaction.findMany({
      where: { membershipId: membership.id },
      include: transactionInclude,
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
    prisma.redemption.findMany({
      where: { membershipId: membership.id },
      include: redemptionInclude,
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
  ]);

  res.json({
    membership: serializeMembership(membership, rewardExtras(membership.points, rewards)),
    rewards: rewards.map(serializeReward),
    transactions: transactions.map(serializeTransaction),
    redemptions: redemptions.map(serializeRedemption),
  });
});

const earnSchema = z
  .object({
    membershipId: z.string().min(1),
    points: z.coerce.number().int().positive().max(1_000_000).optional(),
    amount: z.coerce.number().positive().max(1_000_000).optional(),
    note: z.string().trim().max(200).optional(),
  })
  .refine((data) => Boolean(data.points || data.amount), { message: 'Provide points or an amount' });

providerRouter.post('/transactions/earn', async (req, res) => {
  const body = validate(earnSchema, req.body);
  assertBusinessActive(req.business!);
  const transaction = await earnPoints({
    business: req.business!,
    membershipId: body.membershipId,
    points: body.points,
    amount: body.amount,
    note: body.note,
    performedById: req.user!.id,
  });

  const [membership, rewards] = await Promise.all([
    prisma.membership.findUniqueOrThrow({
      where: { id: body.membershipId },
      include: { business: true, user: true },
    }),
    prisma.reward.findMany({
      where: { businessId: req.business!.id, active: true },
      orderBy: { pointsCost: 'asc' },
    }),
  ]);

  res.status(201).json({
    transaction: serializeTransaction(transaction),
    membership: serializeMembership(membership, rewardExtras(membership.points, rewards)),
  });
});

const adjustSchema = z.object({
  membershipId: z.string().min(1),
  points: z.coerce
    .number()
    .int()
    .refine((value) => value !== 0, { message: 'Adjustment must not be zero' }),
  note: z.string().trim().min(1).max(200),
});

providerRouter.post('/transactions/adjust', async (req, res) => {
  const body = validate(adjustSchema, req.body);
  assertBusinessActive(req.business!);
  const transaction = await adjustPoints({
    business: req.business!,
    membershipId: body.membershipId,
    points: body.points,
    note: body.note,
    performedById: req.user!.id,
  });

  const [membership, rewards] = await Promise.all([
    prisma.membership.findUniqueOrThrow({
      where: { id: body.membershipId },
      include: { business: true, user: true },
    }),
    prisma.reward.findMany({
      where: { businessId: req.business!.id, active: true },
      orderBy: { pointsCost: 'asc' },
    }),
  ]);

  res.status(201).json({
    transaction: serializeTransaction(transaction),
    membership: serializeMembership(membership, rewardExtras(membership.points, rewards)),
  });
});

providerRouter.get('/transactions', async (req, res) => {
  const take = Math.min(100, Math.max(1, Number(req.query.take ?? 50) || 50));
  const transactions = await prisma.transaction.findMany({
    where: { businessId: req.business!.id },
    include: transactionInclude,
    orderBy: { createdAt: 'desc' },
    take,
  });
  res.json({ items: transactions.map(serializeTransaction) });
});

providerRouter.get('/rewards', async (req, res) => {
  const rewards = await prisma.reward.findMany({
    where: { businessId: req.business!.id },
    include: { _count: { select: { redemptions: true } } },
    orderBy: [{ active: 'desc' }, { pointsCost: 'asc' }],
  });
  res.json({ items: rewards.map(serializeReward) });
});

const rewardSchema = z.object({
  title: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  pointsCost: z.coerce.number().int().positive().max(1_000_000),
  stock: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  active: z.boolean().optional(),
});
const updateRewardSchema = rewardSchema.partial();

providerRouter.post('/rewards', async (req, res) => {
  const data = validate(rewardSchema, req.body);
  const reward = await prisma.reward.create({
    data: { ...data, businessId: req.business!.id },
  });
  res.status(201).json({ reward: serializeReward(reward) });
});

providerRouter.patch('/rewards/:rewardId', async (req, res) => {
  const data = validate(updateRewardSchema, req.body);
  const existing = await prisma.reward.findFirst({
    where: { id: req.params.rewardId, businessId: req.business!.id },
  });
  if (!existing) throw notFound('Reward not found', 'REWARD_NOT_FOUND');

  const reward = await prisma.reward.update({ where: { id: existing.id }, data });
  res.json({ reward: serializeReward(reward) });
});

providerRouter.delete('/rewards/:rewardId', async (req, res) => {
  const existing = await prisma.reward.findFirst({
    where: { id: req.params.rewardId, businessId: req.business!.id },
  });
  if (!existing) throw notFound('Reward not found', 'REWARD_NOT_FOUND');

  const reward = await prisma.reward.update({
    where: { id: existing.id },
    data: { active: false },
  });
  res.json({ reward: serializeReward(reward) });
});

/* -------------------------------------------------------------------------- */
/*  Prize wheel                                                               */
/* -------------------------------------------------------------------------- */

const wheelPrizeSchema = z.object({
  label: z.string().trim().min(2).max(60),
  points: z.coerce.number().int().min(0).max(1_000_000).optional(),
  rewardId: z.string().min(1).nullable().optional(),
  weight: z.coerce.number().int().min(1).max(1000).optional(),
  active: z.boolean().optional(),
});
const updateWheelPrizeSchema = wheelPrizeSchema.partial();

async function assertRewardBelongs(rewardId: string | null | undefined, businessId: string) {
  if (!rewardId) return;
  const reward = await prisma.reward.findFirst({ where: { id: rewardId, businessId } });
  if (!reward) throw notFound('Reward not found', 'REWARD_NOT_FOUND');
}

providerRouter.get('/wheel/prizes', async (req, res) => {
  const prizes = await prisma.wheelPrize.findMany({
    where: { businessId: req.business!.id },
    include: { reward: true },
    orderBy: [{ active: 'desc' }, { createdAt: 'asc' }],
  });
  res.json({ items: prizes.map(serializeWheelPrize) });
});

providerRouter.post('/wheel/prizes', async (req, res) => {
  const data = validate(wheelPrizeSchema, req.body);
  await assertRewardBelongs(data.rewardId, req.business!.id);

  const prize = await prisma.wheelPrize.create({
    data: {
      businessId: req.business!.id,
      label: data.label,
      points: data.points ?? 0,
      rewardId: data.rewardId ?? null,
      weight: data.weight ?? 1,
      active: data.active ?? true,
    },
    include: { reward: true },
  });
  res.status(201).json({ prize: serializeWheelPrize(prize) });
});

providerRouter.patch('/wheel/prizes/:prizeId', async (req, res) => {
  const data = validate(updateWheelPrizeSchema, req.body);
  const existing = await prisma.wheelPrize.findFirst({
    where: { id: req.params.prizeId, businessId: req.business!.id },
  });
  if (!existing) throw notFound('Wheel prize not found', 'WHEEL_PRIZE_NOT_FOUND');
  await assertRewardBelongs(data.rewardId, req.business!.id);

  const prize = await prisma.wheelPrize.update({
    where: { id: existing.id },
    data,
    include: { reward: true },
  });
  res.json({ prize: serializeWheelPrize(prize) });
});

providerRouter.delete('/wheel/prizes/:prizeId', async (req, res) => {
  const existing = await prisma.wheelPrize.findFirst({
    where: { id: req.params.prizeId, businessId: req.business!.id },
  });
  if (!existing) throw notFound('Wheel prize not found', 'WHEEL_PRIZE_NOT_FOUND');

  await prisma.wheelPrize.delete({ where: { id: existing.id } });
  res.status(204).end();
});

/* -------------------------------------------------------------------------- */
/*  Stamp claims                                                              */
/* -------------------------------------------------------------------------- */

providerRouter.get('/stamp-claims', async (req, res) => {
  const status = String(req.query.status ?? 'PENDING').toUpperCase();
  const where: Prisma.StampClaimWhereInput = { businessId: req.business!.id };
  if (status !== 'ALL') {
    if (!['PENDING', 'FULFILLED', 'CANCELLED'].includes(status)) {
      throw new ApiError(400, 'INVALID_STATUS', 'Unknown stamp reward status');
    }
    where.status = status as Prisma.EnumRedemptionStatusFilter['equals'];
  }

  const claims = await prisma.stampClaim.findMany({
    where,
    include: { business: true, membership: { include: { user: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  res.json({ items: claims.map(serializeStampClaim) });
});

providerRouter.post('/stamp-claims/:claimId/fulfill', async (req, res) => {
  const claim = await fulfillStampClaim({
    business: req.business!,
    claimId: req.params.claimId,
  });
  res.json({ claim: serializeStampClaim(claim) });
});

providerRouter.get('/redemptions', async (req, res) => {
  const take = Math.min(100, Math.max(1, Number(req.query.take ?? 50) || 50));
  const status = String(req.query.status ?? 'ALL').toUpperCase();
  const where: Prisma.RedemptionWhereInput = { businessId: req.business!.id };
  if (status !== 'ALL') {
    if (!['PENDING', 'FULFILLED', 'CANCELLED'].includes(status)) {
      throw new ApiError(400, 'INVALID_STATUS', 'Unknown redemption status');
    }
    where.status = status as Prisma.EnumRedemptionStatusFilter['equals'];
  }

  const redemptions = await prisma.redemption.findMany({
    where,
    include: redemptionInclude,
    orderBy: { createdAt: 'desc' },
    take,
  });
  res.json({ items: redemptions.map(serializeRedemption) });
});

providerRouter.post('/redemptions/:redemptionId/fulfill', async (req, res) => {
  const redemption = await prisma.redemption.findFirst({
    where: { id: req.params.redemptionId, businessId: req.business!.id },
  });
  if (!redemption) throw notFound('Redemption not found', 'REDEMPTION_NOT_FOUND');
  if (redemption.status !== 'PENDING') {
    throw new ApiError(409, 'ALREADY_HANDLED', 'This redemption is already handled');
  }

  const updated = await prisma.redemption.update({
    where: { id: redemption.id },
    data: { status: 'FULFILLED', fulfilledAt: new Date() },
    include: redemptionInclude,
  });

  res.json({ redemption: serializeRedemption(updated) });
});

const providerRedeemSchema = z.object({ rewardId: z.string().min(1) });

providerRouter.post('/memberships/:membershipId/redeem', async (req, res) => {
  const { rewardId } = validate(providerRedeemSchema, req.body);
  assertBusinessActive(req.business!);
  const membership = await prisma.membership.findFirst({
    where: { id: req.params.membershipId, businessId: req.business!.id },
  });
  if (!membership) throw notFound('Member not found', 'MEMBER_NOT_FOUND');

  const result = await redeemReward({
    business: req.business!,
    membershipId: membership.id,
    rewardId,
    performedById: req.user!.id,
    autoFulfill: true,
  });

  const [updated, rewards] = await Promise.all([
    prisma.membership.findUniqueOrThrow({
      where: { id: membership.id },
      include: { business: true, user: true },
    }),
    prisma.reward.findMany({
      where: { businessId: req.business!.id, active: true },
      orderBy: { pointsCost: 'asc' },
    }),
  ]);

  res.status(201).json({
    redemption: serializeRedemption(result.redemption),
    transaction: serializeTransaction(result.transaction),
    membership: serializeMembership(updated, rewardExtras(updated.points, rewards)),
  });
});
