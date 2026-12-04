/**
 * End-to-end smoke test for the Khamsa API.
 * Usage: node scripts/smoke.mjs
 * Requires the API on http://localhost:4000 and a seeded database.
 */
const API = process.env.API_URL ?? 'http://localhost:4000';

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function api(method, path, body, token) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    // ignore non-JSON bodies
  }
  return { status: response.status, json };
}

async function login(phone) {
  const requested = await api('POST', '/auth/request-otp', { phone });
  if (!requested.json?.devCode) throw new Error(`No dev code for ${phone}: ${JSON.stringify(requested.json)}`);
  const verified = await api('POST', '/auth/verify-otp', { phone, code: requested.json.devCode });
  if (!verified.json?.token) throw new Error(`Login failed for ${phone}: ${JSON.stringify(verified.json)}`);
  return verified.json;
}

async function main() {
  console.log(`\nKhamsa smoke test → ${API}\n`);

  const health = await api('GET', '/health');
  check('health responds', health.status === 200 && health.json.db === 'up');

  const publicList = await api('GET', '/public/businesses');
  check('public directory lists businesses', publicList.status === 200 && publicList.json.items.length >= 5);
  const pulse = publicList.json.items.find((business) => business.slug === 'pulse-fitness');

  const provider = await login('+966500000001');
  check('business owner can sign in', Boolean(provider.token) && provider.businesses.length >= 1);

  const dashboard = await api('GET', '/provider/dashboard', null, provider.token);
  check('provider dashboard loads', dashboard.status === 200 && dashboard.json.stats.members > 0);

  const customers = await api('GET', '/provider/customers', null, provider.token);
  check('provider customer list loads', customers.status === 200 && customers.json.items.length >= 1);

  const client = await login('+966500000002');
  check('member can sign in', Boolean(client.token));

  const home = await api('GET', '/client/home', null, client.token);
  check('client home loads memberships', home.status === 200 && home.json.memberships.length >= 3);

  const fiveBeans = home.json.memberships.find((membership) => membership.business.slug === 'five-beans-coffee');
  check('membership includes points and next reward', Boolean(fiveBeans) && fiveBeans.points > 0);

  const join = await api('POST', `/client/businesses/${pulse.id}/join`, null, client.token);
  check('client can join a new business', join.status === 201 && join.json.membership.memberCode.length === 8);

  const scan = await api('POST', '/provider/scan', { code: fiveBeans.memberCode }, provider.token);
  check('provider looks up the member code', scan.status === 200 && scan.json.membership.id === fiveBeans.id);
  check('lookup includes the business and does not add visits',
    scan.json.membership.business.pointsPerCurrency > 0 && scan.json.membership.visits === fiveBeans.visits);

  const badScan = await api('POST', '/provider/scan', { code: 'NOFOUND1' }, provider.token);
  check('invalid member code returns 422 (does not sign out)', badScan.status === 422);

  const visitQr = await api('GET', '/provider/visit-qr', null, provider.token);
  check('provider visit QR loads', visitQr.status === 200 && Boolean(visitQr.json.qrToken));
  const visit = await api('POST', `/client/businesses/${fiveBeans.business.id}/visits`, { qrToken: visitQr.json.qrToken }, client.token);
  check('customer records a daily visit', visit.status === 201 && visit.json.membership.visits === fiveBeans.visits + 1);
  const repeatVisit = await api('POST', `/client/businesses/${fiveBeans.business.id}/visits`, { qrToken: visitQr.json.qrToken }, client.token);
  check('same-day repeat is rejected', repeatVisit.status === 409 && repeatVisit.json.error.code === 'ALREADY_VISITED_TODAY');

  const before = scan.json.membership.points;
  const earn = await api(
    'POST',
    '/provider/transactions/earn',
    { membershipId: fiveBeans.id, points: 25, note: 'Smoke test purchase' },
    provider.token,
  );
  check('provider earns points', earn.status === 201 && earn.json.membership.points === before + 25);

  const tooMuch = await api(
    'POST',
    '/provider/transactions/adjust',
    { membershipId: fiveBeans.id, points: -(before + 10_000), note: 'Should fail' },
    provider.token,
  );
  check('over-adjustment is rejected', tooMuch.status === 409);

  const adjust = await api(
    'POST',
    '/provider/transactions/adjust',
    { membershipId: fiveBeans.id, points: -5, note: 'Smoke test correction' },
    provider.token,
  );
  check('provider can adjust points', adjust.status === 201 && adjust.json.transaction.points === -5);

  const rewards = await api('GET', '/provider/rewards', null, provider.token);
  check('provider rewards load', rewards.status === 200 && rewards.json.items.length >= 1);

  const created = await api(
    'POST',
    '/provider/rewards',
    { title: 'Smoke reward', pointsCost: 50, stock: 3 },
    provider.token,
  );
  check('provider can create a reward', created.status === 201 && created.json.reward.pointsCost === 50);

  const patched = await api(
    'PATCH',
    `/provider/rewards/${created.json.reward.id}`,
    { pointsCost: 45 },
    provider.token,
  );
  check('provider can update a reward', patched.status === 200 && patched.json.reward.pointsCost === 45);

  const removed = await api('DELETE', `/provider/rewards/${created.json.reward.id}`, null, provider.token);
  check('provider can archive a reward', removed.status === 200 && removed.json.reward.active === false);

  const espresso = rewards.json.items.find((reward) => reward.title === 'Free espresso');
  const redeem = await api(
    'POST',
    `/client/memberships/${fiveBeans.id}/redeem`,
    { rewardId: espresso.id },
    client.token,
  );
  check('client redemption is created as pending', redeem.status === 201 && redeem.json.redemption.status === 'PENDING');

  const pending = await api('GET', '/provider/redemptions?status=PENDING', null, provider.token);
  check(
    'provider sees the pending redemption',
    pending.status === 200 && pending.json.items.some((item) => item.id === redeem.json.redemption.id),
  );

  const fulfill = await api(
    'POST',
    `/provider/redemptions/${redeem.json.redemption.id}/fulfill`,
    null,
    provider.token,
  );
  check('provider fulfills the redemption', fulfill.status === 200 && fulfill.json.redemption.status === 'FULFILLED');

  const activity = await api('GET', '/client/activity', null, client.token);
  check('client activity includes the redemption', activity.status === 200 && activity.json.items.some((item) => item.type === 'REDEEM'));

  const forbidden = await api('GET', '/provider/dashboard', null, client.token);
  check('member without a business is blocked from provider routes', forbidden.status === 403);

  const providerAsClient = await api('GET', '/client/home', null, provider.token);
  check('business owner can still act as a member', providerAsClient.status === 200);

  const unauthenticated = await api('GET', '/client/home');
  check('unauthenticated request is rejected', unauthenticated.status === 401);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
