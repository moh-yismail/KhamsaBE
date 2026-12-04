import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db';
import { normalizePhone, requireAdmin, requireAuth } from '../auth';
import { ApiError, notFound, validate } from '../errors';
import { uniqueSlug } from '../lib/codes';
import { transactionInclude } from '../lib/includes';
import {
  serializeBusiness,
  serializeMembership,
  serializeReward,
  serializeTransaction,
  serializeUser,
} from '../serializers';

export const adminRouter = Router();

adminRouter.use(requireAuth, requireAdmin);

function adminBusiness(business: any) {
  return {
    ...serializeBusiness(business),
    owner: business.owner ? serializeUser(business.owner) : null,
  };
}

function adminUser(user: any) {
  return {
    ...serializeUser(user),
    membershipCount: user._count?.memberships ?? 0,
    businessCount: user._count?.ownedBusinesses ?? 0,
  };
}

const userCountInclude = {
  _count: { select: { memberships: true, ownedBusinesses: true } },
} satisfies Prisma.UserInclude;

const businessInclude = {
  owner: true,
  _count: { select: { memberships: true, rewards: true } },
} satisfies Prisma.BusinessInclude;

const rewardInclude = {
  _count: { select: { redemptions: true } },
} satisfies Prisma.RewardInclude;

adminRouter.get('/overview', async (_req, res) => {
  const [
    businesses,
    activeBusinesses,
    users,
    providers,
    admins,
    memberships,
    activeRewards,
    pointsIssued,
    outstanding,
    redemptions,
    pendingRedemptions,
    recentBusinesses,
    recentUsers,
  ] = await Promise.all([
    prisma.business.count(),
    prisma.business.count({ where: { active: true } as any }),
    prisma.user.count(),
    prisma.user.count({ where: { roles: { has: 'PROVIDER' } } as any }),
    prisma.user.count({ where: { roles: { has: 'ADMIN' } } as any }),
    prisma.membership.count(),
    prisma.reward.count({ where: { active: true } }),
    prisma.transaction.aggregate({ where: { type: 'EARN' }, _sum: { points: true } }),
    prisma.membership.aggregate({ _sum: { points: true, lifetimePoints: true } }),
    prisma.redemption.count(),
    prisma.redemption.count({ where: { status: 'PENDING' } }),
    prisma.business.findMany({
      include: businessInclude,
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
    prisma.user.findMany({
      include: userCountInclude,
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
  ]);

  res.json({
    stats: {
      businesses,
      activeBusinesses,
      suspendedBusinesses: businesses - activeBusinesses,
      users,
      providers,
      admins,
      memberships,
      activeRewards,
      pointsIssued: pointsIssued._sum.points ?? 0,
      outstandingPoints: outstanding._sum.points ?? 0,
      lifetimePoints: outstanding._sum.lifetimePoints ?? 0,
      redemptions,
      pendingRedemptions,
    },
    recentBusinesses: recentBusinesses.map(adminBusiness),
    recentUsers: recentUsers.map(adminUser),
  });
});

/* -------------------------------------------------------------------------- */
/*  Users                                                                     */
/* -------------------------------------------------------------------------- */

const rolesSchema = z.array(z.enum(['CLIENT', 'PROVIDER', 'ADMIN'])).min(1);

const createUserSchema = z.object({
  phone: z.string().trim().min(6).max(30),
  name: z.string().trim().max(80).nullable().optional(),
  email: z.string().email().nullable().optional(),
  roles: rolesSchema.optional(),
});

const updateUserSchema = z.object({
  phone: z.string().trim().min(6).max(30).optional(),
  name: z.string().trim().max(80).nullable().optional(),
  email: z.string().email().nullable().optional(),
  roles: rolesSchema.optional(),
});

adminRouter.get('/users', async (req, res) => {
  const search = String(req.query.search ?? '').trim();

  const where: Prisma.UserWhereInput = {};
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search } },
      { email: { contains: search, mode: 'insensitive' } },
    ];
  }

  const users = await prisma.user.findMany({
    where,
    include: userCountInclude,
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  res.json({ items: users.map(adminUser) });
});

adminRouter.post('/users', async (req, res) => {
  const data = validate(createUserSchema, req.body);
  const phone = normalizePhone(data.phone);

  const existing = await prisma.user.findUnique({ where: { phone }, select: { id: true } });
  if (existing) {
    throw new ApiError(409, 'PHONE_TAKEN', 'A user with that phone already exists');
  }

  const user = await prisma.user.create({
    data: {
      phone,
      name: data.name ?? null,
      email: data.email ?? null,
      roles: data.roles ?? ['CLIENT'],
    },
    include: userCountInclude,
  });

  res.status(201).json({ user: adminUser(user) });
});

adminRouter.patch('/users/:userId', async (req, res) => {
  const data = validate(updateUserSchema, req.body);
  const existing = await prisma.user.findUnique({ where: { id: req.params.userId } });
  if (!existing) throw notFound('User not found', 'USER_NOT_FOUND');

  const update: Prisma.UserUpdateInput = {};

  if (data.phone !== undefined) {
    const phone = normalizePhone(data.phone);
    if (phone !== existing.phone) {
      const clash = await prisma.user.findUnique({ where: { phone }, select: { id: true } });
      if (clash) {
        throw new ApiError(409, 'PHONE_TAKEN', 'A user with that phone already exists');
      }
    }
    update.phone = phone;
  }
  if (data.name !== undefined) update.name = data.name;
  if (data.email !== undefined) update.email = data.email;
  if (data.roles !== undefined) update.roles = data.roles;

  if (Object.keys(update).length === 0) {
    throw new ApiError(400, 'NO_CHANGES', 'Provide at least one field to update');
  }

  const user = await prisma.user.update({
    where: { id: existing.id },
    data: update,
    include: userCountInclude,
  });

  res.json({ user: adminUser(user) });
});

adminRouter.delete('/users/:userId', async (req, res) => {
  if (req.user?.id === req.params.userId) {
    throw new ApiError(400, 'CANNOT_DELETE_SELF', 'You cannot delete your own admin account');
  }

  const existing = await prisma.user.findUnique({ where: { id: req.params.userId } });
  if (!existing) throw notFound('User not found', 'USER_NOT_FOUND');

  await prisma.user.delete({ where: { id: existing.id } });
  res.status(204).end();
});

/* -------------------------------------------------------------------------- */
/*  Businesses                                                                */
/* -------------------------------------------------------------------------- */

adminRouter.get('/businesses', async (req, res) => {
  const search = String(req.query.search ?? '').trim();

  const where: Prisma.BusinessWhereInput = {};
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { category: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
      { owner: { name: { contains: search, mode: 'insensitive' } } },
      { owner: { phone: { contains: search } } },
    ];
  }

  const businesses = await prisma.business.findMany({
    where,
    include: businessInclude,
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  res.json({ items: businesses.map(adminBusiness) });
});

adminRouter.get('/businesses/:businessId', async (req, res) => {
  const business = await prisma.business.findUnique({
    where: { id: req.params.businessId },
    include: businessInclude,
  });
  if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');

  const businessId = business.id;
  const [
    pointsIssued,
    outstanding,
    pendingRedemptions,
    recentTransactions,
    topMembers,
  ] = await Promise.all([
    prisma.transaction.aggregate({ where: { businessId, type: 'EARN' }, _sum: { points: true } }),
    prisma.membership.aggregate({ where: { businessId }, _sum: { points: true, lifetimePoints: true } }),
    prisma.redemption.count({ where: { businessId, status: 'PENDING' } }),
    prisma.transaction.findMany({
      where: { businessId },
      include: transactionInclude,
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
    prisma.membership.findMany({
      where: { businessId },
      include: { business: true, user: true },
      orderBy: { lifetimePoints: 'desc' },
      take: 8,
    }),
  ]);

  res.json({
    business: adminBusiness(business),
    stats: {
      members: business._count.memberships,
      rewards: business._count.rewards,
      pointsIssued: pointsIssued._sum.points ?? 0,
      outstandingPoints: outstanding._sum.points ?? 0,
      lifetimePoints: outstanding._sum.lifetimePoints ?? 0,
      pendingRedemptions,
    },
    recentTransactions: recentTransactions.map(serializeTransaction),
    topMembers: topMembers.map((membership) => serializeMembership(membership)),
  });
});

const updateBusinessSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    category: z.string().trim().min(2).max(40).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    address: z.string().trim().max(200).nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    logoUrl: z.string().url().nullable().optional(),
    currency: z.string().trim().length(3).optional(),
    pointsPerCurrency: z.coerce.number().positive().max(1000).optional(),
    visitTarget: z.coerce.number().int().min(0).max(1000).optional(),
    visitReward: z.string().trim().max(120).nullable().optional(),
    wheelEnabled: z.boolean().optional(),
    wheelCost: z.coerce.number().int().min(0).max(1_000_000).optional(),
    active: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Provide at least one field' });

adminRouter.patch('/businesses/:businessId', async (req, res) => {
  const data = validate(updateBusinessSchema, req.body);
  const existing = await prisma.business.findUnique({ where: { id: req.params.businessId } });
  if (!existing) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');

  const update: Prisma.BusinessUpdateInput = { ...data };
  if (data.name && data.name !== existing.name) {
    update.slug = await uniqueSlug(data.name);
  }

  const business = await prisma.business.update({
    where: { id: existing.id },
    data: update,
    include: businessInclude,
  });

  res.json({ business: adminBusiness(business) });
});

/* -------------------------------------------------------------------------- */
/*  Rewards                                                                   */
/* -------------------------------------------------------------------------- */

adminRouter.get('/rewards', async (req, res) => {
  const search = String(req.query.search ?? '').trim();
  const businessId = String(req.query.businessId ?? '').trim();

  const where: Prisma.RewardWhereInput = {};
  if (businessId) where.businessId = businessId;
  if (search) {
    where.OR = [
      { title: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
      { business: { name: { contains: search, mode: 'insensitive' } } },
    ];
  }

  const rewards = await prisma.reward.findMany({
    where,
    include: rewardInclude,
    orderBy: [{ active: 'desc' }, { createdAt: 'desc' }],
    ...(businessId ? {} : { take: 200 }),
  });

  res.json({ items: rewards.map(serializeReward) });
});

const createRewardSchema = z.object({
  businessId: z.string().min(1),
  title: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  pointsCost: z.coerce.number().int().positive().max(1_000_000),
  stock: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  active: z.boolean().optional(),
});

const updateRewardSchema = createRewardSchema.partial();

adminRouter.post('/rewards', async (req, res) => {
  const data = validate(createRewardSchema, req.body);

  const business = await prisma.business.findUnique({
    where: { id: data.businessId },
    select: { id: true },
  });
  if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');

  const reward = await prisma.reward.create({ data });
  res.status(201).json({ reward: serializeReward(reward) });
});

adminRouter.patch('/rewards/:rewardId', async (req, res) => {
  const data = validate(updateRewardSchema, req.body);
  const existing = await prisma.reward.findUnique({ where: { id: req.params.rewardId } });
  if (!existing) throw notFound('Reward not found', 'REWARD_NOT_FOUND');

  if (data.businessId) {
    const business = await prisma.business.findUnique({
      where: { id: data.businessId },
      select: { id: true },
    });
    if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');
  }

  const reward = await prisma.reward.update({
    where: { id: existing.id },
    data,
    include: rewardInclude,
  });

  res.json({ reward: serializeReward(reward) });
});

adminRouter.delete('/rewards/:rewardId', async (req, res) => {
  const existing = await prisma.reward.findUnique({ where: { id: req.params.rewardId } });
  if (!existing) throw notFound('Reward not found', 'REWARD_NOT_FOUND');

  await prisma.$transaction([
    prisma.redemption.deleteMany({ where: { rewardId: existing.id } }),
    prisma.reward.delete({ where: { id: existing.id } }),
  ]);

  res.status(204).end();
});
