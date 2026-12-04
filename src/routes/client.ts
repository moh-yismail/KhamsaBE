import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db';
import { requireAuth } from '../auth';
import { ApiError, notFound, validate } from '../errors';
import { membershipInclude, redemptionInclude, transactionInclude } from '../lib/includes';
import { uniqueMemberCode } from '../lib/codes';
import { claimStampReward, recordVisit, redeemReward, spinWheel } from '../services/loyalty';
import {
  rewardExtras,
  serializeBusiness,
  serializeMembership,
  serializeRedemption,
  serializeStampClaim,
  serializeTransaction,
  serializeUser,
  serializeWheelPrize,
  serializeWheelSpin,
} from '../serializers';

export const clientRouter = Router();

clientRouter.use(requireAuth);

async function rewardsByBusiness(businessIds: string[]) {
  const map = new Map<string, any[]>();
  if (businessIds.length === 0) return map;

  const rewards = await prisma.reward.findMany({
    where: { businessId: { in: businessIds }, active: true },
    orderBy: { pointsCost: 'asc' },
  });

  for (const reward of rewards) {
    const list = map.get(reward.businessId) ?? [];
    list.push(reward);
    map.set(reward.businessId, list);
  }
  return map;
}

clientRouter.get('/home', async (req, res) => {
  const userId = req.user!.id;

  const memberships = await prisma.membership.findMany({
    where: { userId },
    include: { business: true },
    orderBy: { lastActivityAt: 'desc' },
  });

  const rewards = await rewardsByBusiness(memberships.map((membership) => membership.businessId));
  const serialized = memberships.map((membership) =>
    serializeMembership(membership, rewardExtras(membership.points, rewards.get(membership.businessId) ?? [])),
  );

  const joinedIds = memberships.map((membership) => membership.businessId);
  const [businesses, activity, pendingRedemptions] = await Promise.all([
    prisma.business.findMany({
      where: { active: true, ...(joinedIds.length ? { id: { notIn: joinedIds } } : {}) } as any,
      include: { _count: { select: { memberships: true, rewards: true } } },
      orderBy: { createdAt: 'asc' },
      take: 6,
    }),
    prisma.transaction.findMany({
      where: { membership: { userId } },
      include: transactionInclude,
      orderBy: { createdAt: 'desc' },
      take: 6,
    }),
    prisma.redemption.findMany({
      where: { membership: { userId }, status: 'PENDING' },
      include: redemptionInclude,
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
  ]);

  const totalPoints = memberships.reduce((sum, membership) => sum + membership.points, 0);
  const rewardsAvailable = serialized.reduce((sum, membership) => sum + membership.rewardsAvailable, 0);

  res.json({
    user: serializeUser(req.user),
    memberships: serialized,
    businesses: businesses.map(serializeBusiness),
    activity: activity.map(serializeTransaction),
    pendingRedemptions: pendingRedemptions.map(serializeRedemption),
    stats: {
      businesses: memberships.length,
      points: totalPoints,
      lifetimePoints: memberships.reduce((sum, membership) => sum + membership.lifetimePoints, 0),
      rewardsAvailable,
    },
  });
});

clientRouter.get('/businesses', async (req, res) => {
  const search = String(req.query.search ?? '').trim();
  const category = String(req.query.category ?? '').trim();

  const where: Prisma.BusinessWhereInput = { active: true } as any;
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { category: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
    ];
  }
  if (category && category !== 'All') where.category = category;

  const [businesses, categoryRows, memberships] = await Promise.all([
    prisma.business.findMany({
      where,
      include: { _count: { select: { memberships: true, rewards: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.business.findMany({
      select: { category: true },
      where: { active: true } as any,
      distinct: ['category'],
      orderBy: { category: 'asc' },
    }),
    prisma.membership.findMany({ where: { userId: req.user!.id }, select: { businessId: true } }),
  ]);

  const joined = new Set(memberships.map((membership) => membership.businessId));

  res.json({
    items: businesses.map((business) => ({ ...serializeBusiness(business), joined: joined.has(business.id) })),
    categories: categoryRows.map((row) => row.category),
  });
});

clientRouter.get('/businesses/:slug', async (req, res) => {
  const business = await prisma.business.findFirst({
    where: { slug: req.params.slug, active: true } as any,
    include: {
      _count: { select: { memberships: true, rewards: true } },
      rewards: { where: { active: true }, orderBy: { pointsCost: 'asc' } },
    },
  });
  if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');

  const membership = await prisma.membership.findUnique({
    where: { userId_businessId: { userId: req.user!.id, businessId: business.id } },
    include: { business: true },
  });

  res.json({
    business: serializeBusiness(business),
    rewards: business.rewards.map((reward) => ({
      id: reward.id,
      businessId: reward.businessId,
      title: reward.title,
      description: reward.description,
      pointsCost: reward.pointsCost,
      stock: reward.stock,
      active: reward.active,
      createdAt: reward.createdAt.toISOString(),
    })),
    membership: membership
      ? serializeMembership(membership, rewardExtras(membership.points, business.rewards))
      : null,
  });
});

clientRouter.post('/businesses/:businessId/join', async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.params.businessId } });
  if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');
  if (!business.active) {
    throw new ApiError(403, 'BUSINESS_SUSPENDED', 'This business is not accepting new members right now');
  }

  const existing = await prisma.membership.findUnique({
    where: { userId_businessId: { userId: req.user!.id, businessId: business.id } },
    include: { business: true },
  });

  const membership =
    existing ??
    (await prisma.membership.create({
      data: {
        userId: req.user!.id,
        businessId: business.id,
        memberCode: await uniqueMemberCode(),
      },
      include: { business: true },
    }));

  const rewards = await prisma.reward.findMany({
    where: { businessId: business.id, active: true },
    orderBy: { pointsCost: 'asc' },
  });

  const status = existing ? 200 : 201;
  res.status(status).json({
    membership: serializeMembership(membership, rewardExtras(membership.points, rewards)),
  });
});

clientRouter.post('/businesses/:businessId/visits', async (req, res) => {
  const { qrToken } = validate(z.object({ qrToken: z.string().regex(/^[a-zA-Z0-9_-]{16,128}$/) }), req.body);
  const business = await prisma.business.findUnique({ where: { id: req.params.businessId } });
  if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');

  const rewards = await prisma.reward.findMany({
    where: { businessId: business.id, active: true },
    orderBy: { pointsCost: 'asc' },
  });
  const result = await recordVisit({ business, userId: req.user!.id, qrToken });
  res.status(201).json({
    membership: serializeMembership(result.membership, rewardExtras(result.membership.points, rewards)),
    claim: result.claim ? serializeStampClaim(result.claim) : null,
    visitIncrement: 1,
  });
});

clientRouter.get('/memberships', async (req, res) => {
  const memberships = await prisma.membership.findMany({
    where: { userId: req.user!.id },
    include: { business: true },
    orderBy: { lastActivityAt: 'desc' },
  });
  const rewards = await rewardsByBusiness(memberships.map((membership) => membership.businessId));

  res.json({
    items: memberships.map((membership) =>
      serializeMembership(membership, rewardExtras(membership.points, rewards.get(membership.businessId) ?? [])),
    ),
  });
});

clientRouter.get('/memberships/:membershipId', async (req, res) => {
  const membership = await prisma.membership.findFirst({
    where: { id: req.params.membershipId, userId: req.user!.id },
    include: membershipInclude,
  });
  if (!membership) throw notFound('Membership not found', 'MEMBERSHIP_NOT_FOUND');

  const [rewards, transactions, redemptions, wheelPrizes, wheelSpins, stampClaims] = await Promise.all([
    prisma.reward.findMany({
      where: { businessId: membership.businessId, active: true },
      orderBy: { pointsCost: 'asc' },
    }),
    prisma.transaction.findMany({
      where: { membershipId: membership.id },
      include: transactionInclude,
      orderBy: { createdAt: 'desc' },
      take: 30,
    }),
    prisma.redemption.findMany({
      where: { membershipId: membership.id },
      include: redemptionInclude,
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
    prisma.wheelPrize.findMany({
      where: { businessId: membership.businessId, active: true },
      include: { reward: true },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.wheelSpin.findMany({
      where: { membershipId: membership.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
    prisma.stampClaim.findMany({
      where: { membershipId: membership.id },
      include: { business: true, membership: { include: { user: true } } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
  ]);

  res.json({
    membership: serializeMembership(membership, rewardExtras(membership.points, rewards)),
    rewards: rewards.map((reward) => ({
      id: reward.id,
      businessId: reward.businessId,
      title: reward.title,
      description: reward.description,
      pointsCost: reward.pointsCost,
      stock: reward.stock,
      active: reward.active,
      createdAt: reward.createdAt.toISOString(),
    })),
    transactions: transactions.map(serializeTransaction),
    redemptions: redemptions.map(serializeRedemption),
    wheelPrizes: wheelPrizes.map(serializeWheelPrize),
    wheelSpins: wheelSpins.map(serializeWheelSpin),
    stampClaims: stampClaims.map(serializeStampClaim),
  });
});

const redeemSchema = z.object({ rewardId: z.string().min(1) });

clientRouter.post('/memberships/:membershipId/redeem', async (req, res) => {
  const { rewardId } = validate(redeemSchema, req.body);

  const membership = await prisma.membership.findFirst({
    where: { id: req.params.membershipId, userId: req.user!.id },
    include: { business: true },
  });
  if (!membership) throw notFound('Membership not found', 'MEMBERSHIP_NOT_FOUND');
  if (!membership.business.active) {
    throw new ApiError(403, 'BUSINESS_SUSPENDED', 'This business is not accepting redemptions right now');
  }

  const result = await redeemReward({
    business: membership.business,
    membershipId: membership.id,
    rewardId,
    performedById: req.user!.id,
    autoFulfill: false,
  });

  res.status(201).json({
    redemption: serializeRedemption(result.redemption),
    transaction: serializeTransaction(result.transaction),
  });
});

clientRouter.post('/memberships/:membershipId/stamps/claim', async (req, res) => {
  const membership = await prisma.membership.findFirst({
    where: { id: req.params.membershipId, userId: req.user!.id },
    include: { business: true },
  });
  if (!membership) throw notFound('Membership not found', 'MEMBERSHIP_NOT_FOUND');

  const claim = await claimStampReward({
    business: membership.business,
    membershipId: membership.id,
  });

  res.status(201).json({ claim: serializeStampClaim(claim) });
});

clientRouter.post('/memberships/:membershipId/wheel/spin', async (req, res) => {
  const membership = await prisma.membership.findFirst({
    where: { id: req.params.membershipId, userId: req.user!.id },
    include: { business: true },
  });
  if (!membership) throw notFound('Membership not found', 'MEMBERSHIP_NOT_FOUND');
  if (!membership.business.active) {
    throw new ApiError(403, 'BUSINESS_SUSPENDED', 'This business is not accepting spins right now');
  }

  const result = await spinWheel({
    business: membership.business,
    membershipId: membership.id,
    performedById: req.user!.id,
  });

  res.status(201).json({
    prize: serializeWheelPrize(result.prize),
    spin: serializeWheelSpin(result.spin),
    transaction: serializeTransaction(result.transaction),
    redemption: result.redemption ? serializeRedemption(result.redemption) : null,
    membership: serializeMembership(result.membership),
  });
});

clientRouter.get('/activity', async (req, res) => {
  const take = Math.min(50, Math.max(1, Number(req.query.take ?? 30) || 30));
  const transactions = await prisma.transaction.findMany({
    where: { membership: { userId: req.user!.id } },
    include: transactionInclude,
    orderBy: { createdAt: 'desc' },
    take,
  });
  res.json({ items: transactions.map(serializeTransaction) });
});
