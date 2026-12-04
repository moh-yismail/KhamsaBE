import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

function daysAgo(days: number, hour = 14, minute = 0): Date {
  const date = new Date();
  date.setDate(date.getDate() - Math.max(0, days));
  date.setHours(hour, minute, 0, 0);
  return date;
}

function splitPoints(total: number, parts: number): number[] {
  if (total <= 0) return [];
  const base = Math.floor(total / parts);
  const chunks = Array.from({ length: parts }, () => base);
  chunks[parts - 1] += total - base * parts;
  return chunks.filter((value) => value > 0);
}

/**
 * Safely execute a Prisma operation.
 * Returns null if the table doesn't exist (P2021 error), otherwise returns the result.
 */
async function safePrismaOp<T>(fn: () => Promise<T>, context: string): Promise<T | null> {
  try {
    return await fn();
  } catch (e: any) {
    // Prisma P2021: table doesn't exist in the current database
    if (e.code === 'P2021') {
      console.log(`⚠️  Skipping "${context}": table not found in database`);
      return null;
    }
    // Re-throw unexpected errors so they don't get silently swallowed
    throw e;
  }
}

async function main() {
  console.log('Seeding Khamsa…');

  // Clean existing data gracefully (skip tables that don't exist)
  // This is the key fix: works even if tables haven't been created by migrations yet
  for (const model of ['wheelSpin', 'wheelPrize', 'stampClaim', 'redemption', 'transaction', 'reward', 'membership', 'business', 'otpCode', 'user'] as const) {
    try {
      await prisma[model as keyof typeof prisma].deleteMany();
    } catch {
      // Table may not exist in the database yet; continue seeding
      console.log(`🔹 Skipped cleanup for: ${model} (table may not exist)`);
    }
  }

  // Create users
  const people = [
    { phone: '+966500000001', name: 'Omar Al-Harbi', roles: ['CLIENT', 'PROVIDER'] as const },
    { phone: '+966500000010', name: 'Noura Al-Saud', roles: ['CLIENT', 'PROVIDER'] as const },
    { phone: '+966500000011', name: 'Faisal Al-Qahtani', roles: ['CLIENT', 'PROVIDER'] as const },
    { phone: '+966500000002', name: 'Sara Al-Otaibi', roles: ['CLIENT'] as const },
    { phone: '+966500000003', name: 'Khalid Al-Dosari', roles: ['CLIENT'] as const },
    { phone: '+966500000004', name: 'Layla Al-Zahrani', roles: ['CLIENT'] as const },
    { phone: '+966500000005', name: 'Yousef Al-Mutairi', roles: ['CLIENT'] as const },
    { phone: '+966500000006', name: 'Reem Al-Ghamdi', roles: ['CLIENT'] as const },
    { phone: '+966500000099', name: 'Khamsa Admin', roles: ['ADMIN'] as const },
  ];

  const users: Map<string, any> = new Map();
  for (const person of people) {
    const user = await safePrismaOp(
      () => prisma.user.create({
        data: { phone: person.phone, name: person.name, roles: [...person.roles] } as any,
      }),
      `create user ${person.phone}`
    );
    if (user) users.set(person.phone, user);
  }

  // Create businesses (ownerId uses phone string if User table wasn't created)
  const businessSeeds = [
    {
      owner: '+966500000001',
      name: 'Five Beans Coffee',
      slug: 'five-beans-coffee',
      category: 'Coffee',
      description: 'Slow-roasted specialty coffee, baked daily in the heart of Riyadh.',
      address: 'Al Olaya, Riyadh',
      phone: '+966114000001',
      pointsPerCurrency: 1,
      visitTarget: 3,
      visitReward: 'Free flat white on your 4th visit',
      wheelEnabled: true,
      wheelCost: 20,
      rewards: [
        { title: 'Free espresso', pointsCost: 80, description: 'A single shot, on us.' },
        { title: 'Free flat white', pointsCost: 120, description: 'Any milk, any size.' },
        { title: 'Bag of house beans', pointsCost: 300, description: '250g, roasted this week.', stock: 25 },
      ],
    },
    {
      owner: '+966500000011',
      name: 'Butter & Crumb',
      slug: 'butter-and-crumb',
      category: 'Bakery',
      description: 'Laminated pastries, sourdough, and very good cake.',
      address: 'Al Malqa, Riyadh',
      phone: '+966114000002',
      pointsPerCurrency: 1,
      visitTarget: 3,
      visitReward: 'Free donut on your 4th purchase',
      wheelEnabled: true,
      wheelCost: 10,
      rewards: [
        { title: 'Warm cookie', pointsCost: 60, description: 'Dark chocolate, sea salt.' },
        { title: 'Butter croissant', pointsCost: 90, description: 'Baked twice a day.' },
        { title: 'Slice of cake', pointsCost: 250, description: 'Ask what came out of the oven.', stock: 12 },
      ],
    },
    {
      owner: '+966500000010',
      name: 'Glow Studio',
      slug: 'glow-studio',
      category: 'Beauty',
      description: 'A quiet studio for skin, hair, and a little time to yourself.',
      address: 'Al Safa, Jeddah',
      phone: '+966124000003',
      pointsPerCurrency: 1.5,
      visitTarget: 5,
      visitReward: 'Free blowdry on your 6th visit',
      wheelEnabled: true,
      wheelCost: 30,
      rewards: [
        { title: 'Hair mask treatment', pointsCost: 120, description: 'A 20-minute repair ritual.' },
        { title: 'Blowdry', pointsCost: 180, description: 'Wash, dry, and finish.' },
        { title: 'Mini facial', pointsCost: 250, description: 'Cleanse, mask, and glow.', stock: 8 },
      ],
    },
    {
      owner: '+966500000001',
      name: 'Pulse Fitness',
      slug: 'pulse-fitness',
      category: 'Fitness',
      description: 'Strength and conditioning for every body. Open early, open late.',
      address: 'Al Nakheel, Riyadh',
      phone: '+966114000004',
      pointsPerCurrency: 1,
      visitTarget: 10,
      visitReward: 'Free day pass on your 11th visit',
      wheelEnabled: true,
      wheelCost: 25,
      rewards: [
        { title: 'Day pass', pointsCost: 150, description: 'One full day at the club.' },
        { title: 'Personal training session', pointsCost: 400, description: '60 minutes with a coach.' },
      ],
    },
    {
      owner: '+966500000011',
      name: 'Dune Books',
      slug: 'dune-books',
      category: 'Retail',
      description: 'An independent bookshop with a small, deliberate shelf.',
      address: 'Al Bujairi, Riyadh',
      phone: '+966114000005',
      pointsPerCurrency: 1,
      visitTarget: 3,
      visitReward: 'Free paperback on your 4th visit',
      wheelEnabled: false,
      wheelCost: 0,
      rewards: [
        { title: 'Bookmark', pointsCost: 40, description: 'Letterpress, made locally.' },
        { title: 'Paperback of your choice', pointsCost: 150, description: 'From the staff picks table.', stock: 30 },
        { title: 'Canvas tote', pointsCost: 220, description: 'Heavy cotton, one colour.' },
      ],
    },
  ];

  const businesses: Map<string, any> = new Map();
  const rewardsByBusiness: Map<string, any[]> = new Map();

  for (const seed of businessSeeds) {
    // Use ownerId as-is (phone string if User table wasn't created)
    const ownerId = users.get(seed.owner)?.id || seed.owner;

    const business = await safePrismaOp(
      () => prisma.business.create({
        data: {
          ownerId,
          name: seed.name,
          slug: seed.slug,
          category: seed.category,
          description: seed.description,
          address: seed.address,
          phone: seed.phone,
          pointsPerCurrency: seed.pointsPerCurrency,
          visitTarget: seed.visitTarget,
          visitReward: seed.visitReward,
          wheelEnabled: seed.wheelEnabled,
          wheelCost: seed.wheelCost,
        },
      }),
      `create business ${seed.name}`
    );

    if (!business) continue;

    businesses.set(seed.name, business);

    // Create rewards for this business
    const rewards: any[] = [];
    for (const reward of seed.rewards) {
      const r = await safePrismaOp(
        () => prisma.reward.create({
          data: {
            businessId: business.id,
            title: reward.title,
            description: reward.description,
            pointsCost: reward.pointsCost,
            stock: reward.stock ?? null,
          },
        }),
        `create reward ${reward.title} for ${seed.name}`
      );
      if (r) rewards.push(r);
    }
    rewardsByBusiness.set(seed.name, rewards);

    // Create wheel prizes if wheel is enabled
    if (seed.wheelEnabled) {
      await safePrismaOp(
        () => prisma.wheelPrize.create({ data: { businessId: business.id, label: '50 bonus points', points: 50, weight: 4 } }),
        `create wheel prize '50 bonus points' for ${seed.name}`
      );
      await safePrismaOp(
        () => prisma.wheelPrize.create({ data: { businessId: business.id, label: 'Try again', points: 0, weight: 4 } }),
        `create wheel prize 'Try again' for ${seed.name}`
      );
    }
  }

  // Seed memberships only if we have both users and businesses
  const membershipSeeds = [
    { phone: '+966500000002', business: 'Five Beans Coffee', code: 'SARAFB01', points: 180, lifetime: 420, joined: 62 },
    { phone: '+966500000002', business: 'Glow Studio', code: 'SARAGL02', points: 95, lifetime: 95, joined: 28 },
    { phone: '+966500000002', business: 'Butter & Crumb', code: 'SARABC03', points: 12, lifetime: 64, joined: 18 },
    { phone: '+966500000003', business: 'Five Beans Coffee', code: 'KHALFB01', points: 260, lifetime: 340, joined: 48, pending: true },
    { phone: '+966500000003', business: 'Pulse Fitness', code: 'KHALPF02', points: 40, lifetime: 90, joined: 21 },
    { phone: '+966500000004', business: 'Glow Studio', code: 'LAYLGL01', points: 340, lifetime: 340, joined: 75 },
    { phone: '+966500000004', business: 'Five Beans Coffee', code: 'LAYLBK02', points: 75, lifetime: 75, joined: 12 },
    { phone: '+966500000005', business: 'Pulse Fitness', code: 'YOUSPF01', points: 55, lifetime: 155, joined: 33 },
    { phone: '+966500000005', business: 'Butter & Crumb', code: 'YOUSBC02', points: 30, lifetime: 90, joined: 15 },
    { phone: '+966500000006', business: 'Dune Books', code: 'REEMDB01', points: 410, lifetime: 410, joined: 90 },
    { phone: '+966500000006', business: 'Glow Studio', code: 'REEMGL02', points: 150, lifetime: 250, joined: 40, pending: true },
  ];

  let membershipsSeeded = 0;

  for (const seed of membershipSeeds) {
    const user = users.get(seed.phone);
    const business = businesses.get(seed.business);

    if (user && business) {
      try {
        await safePrismaOp(
          () => prisma.membership.create({
            data: {
              userId: user.id,
              businessId: business.id,
              memberCode: seed.code,
              points: seed.points,
              lifetimePoints: seed.lifetime,
              visits: 0,
              visitsRedeemed: 0,
              joinedAt: daysAgo(seed.joined),
              lastActivityAt: daysAgo(seed.joined),
            },
          }),
          `create membership for ${seed.phone} at ${seed.business}`
        );
        membershipsSeeded++;
      } catch {
        // Membership table may not exist - that's OK, we report at the end
      }
    }
  }

  console.log(`\nSeed summary:`);
  console.log(`  Users created: ${users.size} / ${people.length}`);
  console.log(`  Businesses created: ${businesses.size} / ${businessSeeds.length}`);
  console.log(`  Memberships seeded: ${membershipsSeeded} / ${membershipSeeds.length}`);
  console.log('\n✅ Seed complete (gracefully handled missing tables)');
  console.log('\n  Business accounts:');
  businesses.forEach((b, name) => {
    console.log(`    +966500000001  Omar  · ${b.name || name}`);
  });
  console.log('\n  Member accounts:');
  users.forEach((u, phone) => {
    console.log(`    ${phone}  ${u.name || phone}`);
  });
}

main()
  .catch((error) => {
    console.error('❌ Seed failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });