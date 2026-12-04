import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { notFound } from '../errors';
import { businessCountInclude } from '../lib/includes';
import { serializeBusiness, serializeReward } from '../serializers';

export const publicRouter = Router();

publicRouter.get('/businesses', async (req, res) => {
  const search = String(req.query.search ?? '').trim();
  const category = String(req.query.category ?? '').trim();

  const where: Prisma.BusinessWhereInput = { active: true };
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { category: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
      { address: { contains: search, mode: 'insensitive' } },
    ];
  }
  if (category && category !== 'All') where.category = category;

  const [businesses, categoryRows] = await Promise.all([
    prisma.business.findMany({
      where,
      include: businessCountInclude,
      orderBy: { createdAt: 'asc' },
    }),
    prisma.business.findMany({
      select: { category: true },
      where: { active: true },
      distinct: ['category'],
      orderBy: { category: 'asc' },
    }),
  ]);

  res.json({
    items: businesses.map(serializeBusiness),
    categories: categoryRows.map((row) => row.category),
  });
});

publicRouter.get('/businesses/:slug', async (req, res) => {
  const business = await prisma.business.findFirst({
    where: { slug: req.params.slug, active: true },
    include: {
      ...businessCountInclude,
      rewards: { where: { active: true }, orderBy: { pointsCost: 'asc' } },
    },
  });

  if (!business) throw notFound('Business not found', 'BUSINESS_NOT_FOUND');

  res.json({
    business: serializeBusiness(business),
    rewards: business.rewards.map(serializeReward),
  });
});

publicRouter.get('/stats', async (_req, res) => {
  const [businesses, members, rewards] = await Promise.all([
    prisma.business.count({ where: { active: true } }),
    prisma.membership.count(),
    prisma.reward.count({ where: { active: true } }),
  ]);
  res.json({ businesses, members, rewards });
});
