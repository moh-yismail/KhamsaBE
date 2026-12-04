import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import express from 'express';

const require = createRequire(import.meta.url);
const { signToken } = require('../src/auth.ts');
const { prisma } = require('../src/db.ts');
const { providerRouter } = require('../src/routes/provider.ts');
const { clientRouter } = require('../src/routes/client.ts');
const { earnPoints, recordVisit } = require('../src/services/loyalty.ts');
const { errorHandler } = require('../src/errors.ts');

function stub(t, model, method, implementation) {
  const original = model[method];
  model[method] = implementation;
  t.after(() => { model[method] = original; });
}

function fixture(t, target = 2) {
  const now = new Date();
  const user = { id: 'visit-test-user', name: 'Test member', phone: '+966500000000', roles: ['PROVIDER'], createdAt: now };
  const business = {
    id: 'visit-test-business', name: 'Test business', slug: 'test-business',
    category: 'Coffee', currency: 'SAR', pointsPerCurrency: 2,
    active: true, visitTarget: target, visitReward: 'Free coffee', createdAt: now,
    visitQrToken: 'test-qr-token-original-123456',
  };
  const membership = {
    id: 'visit-test-membership', memberCode: 'TESTSCAN', points: 50,
    lifetimePoints: 50, visits: 0, visitsRedeemed: 0, lastVisitAt: null,
    joinedAt: now, lastActivityAt: now,
  };
  const claims = [];
  const related = (include) => ({
    ...membership,
    ...(include?.business ? { business } : {}),
    ...(include?.user ? { user } : {}),
  });
  const tx = {
    business: { findUnique: async () => business },
    membership: {
      upsert: async () => membership,
      updateMany: async ({ where, data }) => {
        if (where.business.visitQrToken !== business.visitQrToken) return { count: 0 };
        if (membership.lastVisitAt && membership.lastVisitAt >= where.OR[1].lastVisitAt.lt) {
          return { count: 0 };
        }
        membership.visits += data.visits.increment;
        membership.lastVisitAt = data.lastVisitAt;
        membership.lastActivityAt = data.lastActivityAt;
        return { count: 1 };
      },
      findUniqueOrThrow: async ({ include }) => related(include),
      update: async ({ data, include }) => {
        membership.visitsRedeemed += data.visitsRedeemed.increment;
        return related(include);
      },
    },
    stampClaim: {
      create: async () => {
        const claim = {
          id: `claim-${claims.length}`, businessId: business.id, membershipId: membership.id,
          status: 'PENDING', createdAt: new Date(), business, membership: { user },
        };
        claims.push(claim);
        return claim;
      },
    },
  };
  stub(t, prisma, '$transaction', async (callback) => callback(tx));
  stub(t, prisma.membership, 'findUnique', async () => null);
  stub(t, prisma.user, 'findUnique', async () => user);
  stub(t, prisma.business, 'findFirst', async () => business);
  stub(t, prisma.business, 'findUnique', async () => business);
  stub(t, prisma.business, 'findUniqueOrThrow', async () => business);
  stub(t, prisma.business, 'updateMany', async ({ where, data }) => {
    if (business.visitQrToken !== where.visitQrToken) return { count: 0 };
    Object.assign(business, data);
    return { count: 1 };
  });
  stub(t, prisma.business, 'update', async ({ data }) => Object.assign(business, data));
  stub(t, prisma.membership, 'findFirst', async ({ include }) => related(include));
  stub(t, prisma.reward, 'findMany', async () => []);
  return { user, business, membership, claims };
}

async function serve(t) {
  const app = express();
  app.use(express.json());
  app.use('/provider', providerRouter);
  app.use('/client', clientRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

test('provider lookup includes member and business details without adding visits', async (t) => {
  const { user, membership } = fixture(t);
  stub(t, prisma.membership, 'update', async () => { throw new Error('Lookup must not modify membership'); });
  const url = await serve(t);
  const response = await fetch(`${url}/provider/scan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${signToken(user.id)}` },
    body: JSON.stringify({ code: membership.memberCode }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.membership.business.pointsPerCurrency, 2);
  assert.equal(result.membership.business.currency, 'SAR');
  assert.equal(result.membership.member.name, user.name);
  assert.equal(result.membership.visits, 0);
});

test('daily visits reject repeats and award exactly one prize per completed cycle', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T20:59:00Z') });
  const { user, business, membership, claims } = fixture(t);
  const visit = () => recordVisit({ business, userId: user.id, qrToken: business.visitQrToken });
  const first = await visit();
  assert.equal(first.membership.visits, 1);
  assert.equal(first.claim, null);
  await assert.rejects(visit, { code: 'ALREADY_VISITED_TODAY', status: 409 });
  assert.equal(membership.visits, 1);

  t.mock.timers.setTime(Date.parse('2026-12-03T21:00:00Z'));
  const prize = await visit();
  assert.equal(prize.membership.visits, 2);
  assert.equal(prize.membership.visitsRedeemed, 1);
  assert.equal(prize.claim.status, 'PENDING');
  await assert.rejects(visit, { code: 'ALREADY_VISITED_TODAY' });
  assert.equal(claims.length, 1);

  t.mock.timers.setTime(Date.parse('2026-12-04T21:00:00Z'));
  assert.equal((await visit()).claim, null);
  t.mock.timers.setTime(Date.parse('2026-12-05T21:00:00Z'));
  assert.equal((await visit()).membership.visitsRedeemed, 2);
  assert.equal(claims.length, 2);
});

test('two simultaneous scans count only one daily visit', async (t) => {
  const { user, business, membership, claims } = fixture(t, 1);
  const results = await Promise.allSettled([
    recordVisit({ business, userId: user.id, qrToken: business.visitQrToken }),
    recordVisit({ business, userId: user.id, qrToken: business.visitQrToken }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(rejected.reason.code, 'ALREADY_VISITED_TODAY');
  assert.equal(membership.visits, 1);
  assert.equal(claims.length, 1);
});

test('customer visit response includes the unlocked prize and customers cannot mint QR codes', async (t) => {
  const { user, business, membership } = fixture(t, 1);
  const url = await serve(t);
  const headers = { authorization: `Bearer ${signToken(user.id)}`, 'content-type': 'application/json' };
  const response = await fetch(`${url}/client/businesses/visit-test-business/visits`, {
    method: 'POST', headers, body: JSON.stringify({ qrToken: business.visitQrToken }),
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.membership.business.visitReward, 'Free coffee');
  assert.equal(Object.hasOwn(result.membership.business, 'visitQrToken'), false);
  assert.equal(result.membership.visitsRedeemed, 1);
  assert.equal(result.claim.status, 'PENDING');
  assert.equal(result.visitIncrement, 1);
  const qr = await fetch(`${url}/client/memberships/${membership.id}/qr`, { method: 'POST', headers });
  assert.equal(qr.status, 404);
});

test('suspended businesses and unconfigured visit prizes do not count visits', async (t) => {
  const { user, business, membership } = fixture(t);
  await assert.rejects(() => recordVisit({ business: { ...business, active: false }, userId: user.id, qrToken: business.visitQrToken }), {
    code: 'BUSINESS_SUSPENDED',
  });
  await assert.rejects(() => recordVisit({ business: { ...business, visitReward: null }, userId: user.id, qrToken: business.visitQrToken }), {
    code: 'NO_VISIT_PROGRAM',
  });
  assert.equal(membership.visits, 0);
});

test('provider refresh invalidates old QR codes without resetting the daily visit limit', async (t) => {
  const { user, business, membership, claims } = fixture(t, 1);
  business.visitQrToken = null;
  const url = await serve(t);
  const headers = { authorization: `Bearer ${signToken(user.id)}`, 'content-type': 'application/json' };
  const getQr = async () => (await fetch(`${url}/provider/visit-qr`, { headers })).json();
  const first = await getQr();
  assert.match(first.qrToken, /^[a-zA-Z0-9_-]{43}$/);
  assert.equal((await getQr()).qrToken, first.qrToken);
  const refresh = async () => (await fetch(`${url}/provider/visit-qr/refresh`, { method: 'POST', headers })).json();
  const visit = (qrToken) => fetch(`${url}/client/businesses/${business.id}/visits`, {
    method: 'POST', headers, body: JSON.stringify({ qrToken }),
  });
  const second = await refresh();
  assert.notEqual(second.qrToken, first.qrToken);
  assert.equal((await getQr()).qrToken, second.qrToken);
  const expired = await visit(first.qrToken);
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).error.code, 'VISIT_QR_EXPIRED');
  assert.equal(membership.visits, 0);
  assert.equal((await visit(second.qrToken)).status, 201);
  const third = await refresh();
  assert.equal((await visit(second.qrToken)).status, 410);
  const duplicate = await visit(third.qrToken);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error.code, 'ALREADY_VISITED_TODAY');
  assert.equal((await visit(undefined)).status, 400);
  assert.equal(membership.visits, 1);
  assert.equal(claims.length, 1);
  assert.equal((await fetch(`${url}/provider/visit-qr`)).status, 401);
});

test('a QR refreshed after the initial business lookup cannot count a visit', async (t) => {
  const { user, business, membership, claims } = fixture(t);
  const staleBusiness = { ...business };
  business.visitQrToken = 'test-qr-token-refreshed-123456';
  await assert.rejects(() => recordVisit({
    business: staleBusiness, userId: user.id, qrToken: staleBusiness.visitQrToken,
  }), { code: 'VISIT_QR_EXPIRED', status: 410 });
  assert.equal(membership.visits, 0);
  assert.equal(claims.length, 0);
});

test('points earning does not add a visit', async (t) => {
  const membership = { id: 'earn-test-membership', points: 0, visits: 0 };
  stub(t, prisma, '$transaction', async (callback) => callback({
    membership: {
      findFirst: async () => ({ id: membership.id }),
      update: async ({ data }) => {
        membership.points += data.points.increment;
        membership.visits += data.visits?.increment ?? 0;
        return membership;
      },
    },
    transaction: { create: async ({ data }) => data },
  }));
  await earnPoints({
    business: { id: 'earn-test-business', pointsPerCurrency: 1 },
    membershipId: membership.id,
    points: 10,
    performedById: 'earn-test-user',
  });
  assert.equal(membership.points, 10);
  assert.equal(membership.visits, 0);
});

test('provider profiles persist business logo and banner URLs and reject invalid banners', async (t) => {
  const { user, business } = fixture(t);
  const url = await serve(t);
  const headers = { authorization: `Bearer ${signToken(user.id)}`, 'content-type': 'application/json' };
  const update = (body) => fetch(`${url}/provider/business`, {method: 'PATCH', headers, body: JSON.stringify(body)});
  const branding = { logoUrl: 'https://images.example/business-logo.png', bannerUrl: 'https://images.example/business-banner.png' };
  const response = await update(branding);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.business.logoUrl, branding.logoUrl);
  assert.equal(result.business.bannerUrl, branding.bannerUrl);
  const reloaded = await (await fetch(`${url}/provider/business`, {headers})).json();
  assert.equal(reloaded.business.bannerUrl, branding.bannerUrl);
  assert.equal((await update({bannerUrl: 'javascript:alert(1)'})).status, 400);
  assert.equal(business.bannerUrl, branding.bannerUrl);
  const cleared = await (await update({bannerUrl: null})).json();
  assert.equal(cleared.business.bannerUrl, null);
});
