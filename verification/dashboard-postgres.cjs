// Dashboard on a real PostgreSQL: which orders count, Cairo days, previous
// period, top product by units, revenue without delivery, business isolation.
// Needs DATABASE_URL in .env (or TEST_POSTGRES_URL) pointing at a localhost server.
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { Client } = require('pg');
const request = require('supertest');
const dotenv = require('dotenv');
const {
  isLocalDatabaseUrl,
} = require('../dist/common/database/is-local-database-url');

const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env');
const raw =
  process.env.TEST_POSTGRES_URL ||
  (fs.existsSync(envFile)
    ? dotenv.parse(fs.readFileSync(envFile)).DATABASE_URL
    : undefined);
if (!isLocalDatabaseUrl(raw))
  throw new Error('Set DATABASE_URL in .env to a localhost PostgreSQL server.');
const database = 'brandora_dashboard_' + randomUUID().replaceAll('-', '');
const urlFor = (name) => {
  const u = new URL(raw);
  u.pathname = '/' + name;
  u.search = '';
  return u.toString();
};
const url = urlFor(database);
const admin = new Client({ connectionString: urlFor('postgres') });

/** 29 Nov 2026, 15:35 in Cairo. Every number below is worked out by hand from it. */
const NOW = new Date('2026-11-29T13:35:00.000Z');
const P1 = { id: randomUUID(), name: 'تيشيرت قطن أسود', price: '200.00' };
const P2 = { id: randomUUID(), name: 'بنطلون جينز واسع', price: '450.00' };
const P3 = { id: randomUUID(), name: 'كاب قطن', price: '120.00' };

let sql, app, http, service, ownerA, ownerB, bizA, bizB, bizEmpty;

async function call(method, route, { status = 200, as = ownerA } = {}) {
  let r = http[method](route);
  if (as) r = r.set('Authorization', 'Bearer ' + as);
  const res = await r;
  assert.equal(
    res.status,
    status,
    `${method.toUpperCase()} ${route} -> ${res.status} ${JSON.stringify(res.body)}`,
  );
  return res.body;
}

/** One order straight in the table (the dashboard only reads). */
async function order(businessId, status, approvedAt, lines, extra = {}) {
  const customerId = randomUUID();
  const conversationId = randomUUID();
  const orderId = randomUUID();
  await sql.query(
    `INSERT INTO "Customer" (id, "businessId", phone, "updatedAt") VALUES ($1, $2, $3, now())`,
    [customerId, businessId, '2010' + String(Math.random()).slice(2, 10)],
  );
  await sql.query(
    `INSERT INTO "Conversation" (id, "businessId", "customerId", "updatedAt") VALUES ($1, $2, $3, now())`,
    [conversationId, businessId, customerId],
  );
  const subtotal = lines
    .reduce((sum, [p, qty]) => sum + Number(p.price) * qty, 0)
    .toFixed(2);
  await sql.query(
    `INSERT INTO "Order" (id, "businessId", "customerId", "conversationId", "sourceMessageId",
       status, subtotal, total, "approvedAt", "cancelledAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
    [
      orderId,
      businessId,
      customerId,
      conversationId,
      randomUUID(),
      status,
      subtotal,
      extra.total ?? subtotal,
      approvedAt,
      extra.cancelledAt ?? null,
    ],
  );
  for (const [i, [p, qty]] of lines.entries())
    await sql.query(
      `INSERT INTO "OrderItem" (id, "businessId", "orderId", position, "productId", "variantId",
         "productName", "unitPrice", quantity, "lineTotal")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        randomUUID(),
        businessId,
        orderId,
        i + 1,
        p.id,
        randomUUID(),
        p.name,
        p.price,
        qty,
        (Number(p.price) * qty).toFixed(2),
      ],
    );
  return orderId;
}

before(
  async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    sql = new Client({ connectionString: url });
    await sql.connect();
    const deploy = spawnSync(
      process.execPath,
      ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
      {
        cwd: root,
        env: { ...process.env, DATABASE_URL: url },
        encoding: 'utf8',
      },
    );
    assert.equal(deploy.status, 0, deploy.stdout + deploy.stderr);

    Object.assign(process.env, {
      DATABASE_URL: url,
      JWT_SECRET: randomBytes(48).toString('base64'),
      AUTH_RATE_LIMIT_SECRET: randomBytes(48).toString('base64'),
      JWT_ISSUER: 'dashboard-test',
      JWT_AUDIENCE: 'android-test',
      AUTH_EMAIL_MODE: 'disabled',
      AUTH_TRUSTED_PROXY_CIDRS: '',
      IMPORT_STORAGE_DIR: path.join(tmpdir(), database),
      WHATSAPP_ENABLED: 'false',
      AI_INTEGRATION_ENABLED: 'false',
      REPLY_RECOVERY_SECONDS: '0',
    });
    require('reflect-metadata');
    const { Test } = require('@nestjs/testing');
    const { ValidationPipe } = require('@nestjs/common');
    const { HttpAdapterHost } = require('@nestjs/core');
    const { AppModule } = require('../dist/app.module');
    const {
      HttpExceptionFilter,
    } = require('../dist/common/errors/http-exception.filter');
    const { DashboardService } = require('../dist/dashboard/dashboard.service');
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    // Same pipe and filter as src/main.ts.
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
    await app.init();
    http = request(app.getHttpServer());
    service = app.get(DashboardService);

    const register = async (email) =>
      (
        await request(app.getHttpServer())
          .post('/auth/register')
          .send({ email, password: 'SecurePassword123!' })
          .expect(201)
      ).body.accessToken;
    const business = async (name, as) =>
      (
        await request(app.getHttpServer())
          .post('/businesses')
          .set('Authorization', 'Bearer ' + as)
          .send({ name })
          .expect(201)
      ).body.id;
    ownerA = await register('dash-owner-a@example.test');
    ownerB = await register('dash-owner-b@example.test');
    bizA = await business('Store A', ownerA);
    bizB = await business('Store B', ownerB);
    bizEmpty = await business('Store Empty', ownerB);

    // ---- Today (29 Nov, Cairo) ----
    // 09:10, delivery charged on top: total 450, but revenue is the 400 subtotal.
    await order(bizA, 'IN_PROGRESS', '2026-11-29T07:10:00Z', [[P1, 2]], {
      total: '450.00',
    });
    await order(bizA, 'COMPLETED', '2026-11-29T11:00:00Z', [[P2, 1]]); // 13:00
    // 00:30 Cairo = 28 Nov in UTC: still today's sale.
    await order(bizA, 'IN_PROGRESS', '2026-11-28T22:30:00Z', [[P3, 4]]);
    // Approved, then cancelled: out.
    await order(bizA, 'CANCELLED', '2026-11-29T12:00:00Z', [[P1, 5]], {
      cancelledAt: '2026-11-29T12:30:00Z',
    });
    // Waiting for the owner: not a sale yet.
    await order(bizA, 'PENDING_APPROVAL', null, [[P1, 3]]);
    // After NOW: not in the period.
    await order(bizA, 'IN_PROGRESS', '2026-11-29T13:40:00Z', [[P1, 1]]);

    // ---- Yesterday (28 Nov) ----
    await order(bizA, 'COMPLETED', '2026-11-28T08:00:00Z', [[P1, 1]]); // 10:00, before 15:35
    await order(bizA, 'IN_PROGRESS', '2026-11-28T14:00:00Z', [[P2, 2]]); // 16:00, after 15:35
    await order(bizA, 'IN_PROGRESS', '2026-11-28T21:30:00Z', [[P1, 1]]); // 23:30

    // ---- Earlier ----
    await order(bizA, 'COMPLETED', '2026-11-22T22:00:00Z', [[P3, 1]]); // 23 Nov 00:00: first 7d day
    await order(bizA, 'COMPLETED', '2026-11-22T10:00:00Z', [[P2, 1]]); // 22 Nov 12:00: previous 7d
    await order(bizA, 'COMPLETED', '2025-11-20T10:00:00Z', [[P1, 1]]); // a year ago

    // Another owner's sale today never shows up in Store A.
    await order(bizB, 'COMPLETED', '2026-11-29T09:00:00Z', [[P1, 10]]);
  },
  { timeout: 300000 },
);

after(async () => {
  await app?.close();
  await sql?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.end();
});

test('1. today: approved, not cancelled, Cairo midnight, revenue without delivery', async () => {
  const d = await service.summary(bizA, 'today', NOW);
  assert.equal(d.range, 'today');
  assert.equal(d.timeZone, 'Africa/Cairo');
  assert.equal(d.period.from, '2026-11-28T22:00:00.000Z');
  assert.deepEqual(d.kpis.totalSales, {
    value: 3,
    previous: 1,
    changePct: 200,
    unitsSold: 7,
  });
  assert.deepEqual(d.kpis.revenue, {
    value: '1330.00',
    previous: '200.00',
    changePct: 565,
  });
  assert.deepEqual(d.kpis.averageOrderValue, {
    value: '443.33',
    previous: '200.00',
    changePct: 121.7,
  });
});

test('2. top product is by units, not by money', async () => {
  const d = await service.summary(bizA, 'today', NOW);
  assert.deepEqual(d.kpis.topProduct, {
    productId: P3.id,
    name: P3.name,
    quantity: 4,
    revenue: '480.00',
    sharePct: 57.1,
  });
  assert.deepEqual(
    d.topProducts.map((p) => [p.name, p.quantity, p.revenue]),
    [
      [P3.name, 4, '480.00'],
      [P1.name, 2, '400.00'],
      [P2.name, 1, '450.00'],
    ],
  );
});

test('3. today trend: one point per hour until now, yesterday beside it', async () => {
  const d = await service.summary(bizA, 'today', NOW);
  assert.equal(d.trend.granularity, 'hour');
  assert.equal(d.trend.points.length, 16);
  const at = (hour) => d.trend.points[hour];
  assert.equal(at(0).bucketStart, '2026-11-28T22:00:00.000Z');
  assert.deepEqual(
    [at(0).revenue, at(9).revenue, at(13).revenue],
    ['480.00', '400.00', '450.00'],
  );
  // 14:00 is the cancelled order's hour: nothing there.
  assert.deepEqual([at(14).revenue, at(14).orders], ['0.00', 0]);
  assert.equal(at(10).previousRevenue, '200.00');
  assert.equal(at(10).previousOrders, 1);
  // 16:00 yesterday is after "now" yesterday, so it is not compared.
  assert.ok(d.trend.points.every((p) => p.previousRevenue !== '900.00'));
});

test('4. 7d: Cairo days, the first day starts at Cairo midnight, previous 7 days', async () => {
  const d = await service.summary(bizA, '7d', NOW);
  assert.equal(d.trend.points.length, 7);
  assert.deepEqual(d.kpis.totalSales, {
    value: 7,
    previous: 1,
    changePct: 600,
    unitsSold: 12,
  });
  assert.equal(d.kpis.revenue.value, '2750.00');
  assert.equal(d.kpis.revenue.previous, '450.00');
  assert.deepEqual(
    d.trend.points.map((p) => p.revenue),
    ['120.00', '0.00', '0.00', '0.00', '0.00', '1300.00', '1330.00'],
  );
  assert.equal(d.trend.points[6].previousRevenue, '450.00'); // 22 Nov
  // P2 made the most money (1350) but P3 sold the most pieces (5).
  assert.equal(d.kpis.topProduct.productId, P3.id);
  assert.equal(d.kpis.topProduct.quantity, 5);
  assert.equal(d.topProducts[2].revenue, '1350.00');
});

test('5. 12m: month buckets against the same months a year before', async () => {
  const d = await service.summary(bizA, '12m', NOW);
  assert.equal(d.trend.granularity, 'month');
  assert.equal(d.trend.points.length, 12);
  const nov = d.trend.points[11];
  assert.equal(nov.revenue, '3200.00');
  assert.equal(nov.orders, 8);
  assert.equal(nov.previousRevenue, '200.00');
  assert.equal(d.kpis.revenue.changePct, 1500);
});

test('6. a business with no sales: zeros, no average, no top product, no % change', async () => {
  const d = await service.summary(bizEmpty, '30d', NOW);
  assert.deepEqual(d.kpis.totalSales, {
    value: 0,
    previous: 0,
    changePct: null,
    unitsSold: 0,
  });
  assert.deepEqual(d.kpis.revenue, {
    value: '0.00',
    previous: '0.00',
    changePct: null,
  });
  assert.deepEqual(d.kpis.averageOrderValue, {
    value: null,
    previous: null,
    changePct: null,
  });
  assert.equal(d.kpis.topProduct, null);
  assert.deepEqual(d.topProducts, []);
  assert.equal(d.trend.points.length, 30);
  assert.ok(d.trend.points.every((p) => p.revenue === '0.00'));
});

test('7. HTTP: owner only, range checked, 7d by default', async () => {
  const d = await call('get', `/businesses/${bizA}/dashboard`);
  assert.equal(d.range, '7d');
  assert.equal(d.trend.points.length, 7);
  assert.equal(typeof d.kpis.revenue.value, 'string');
  for (const range of ['today', '7d', '30d', '12m'])
    assert.equal(
      (await call('get', `/businesses/${bizA}/dashboard?range=${range}`)).range,
      range,
    );
  const bad = await call('get', `/businesses/${bizA}/dashboard?range=1y`, {
    status: 400,
  });
  assert.equal(bad.code, 'VALIDATION_ERROR');
  await call('get', `/businesses/${bizA}/dashboard?range=7d&from=2026-01-01`, {
    status: 400,
  });
  // Another owner's business is "not found", like every other owner route.
  await call('get', `/businesses/${bizA}/dashboard`, {
    status: 404,
    as: ownerB,
  });
  await call('get', `/businesses/${bizA}/dashboard`, { status: 401, as: null });
  await call('get', `/businesses/not-a-uuid/dashboard`, { status: 404 });
});

test('8. Store B only sees its own sale', async () => {
  const d = await service.summary(bizB, 'today', NOW);
  assert.equal(d.kpis.totalSales.value, 1);
  assert.equal(d.kpis.totalSales.unitsSold, 10);
  assert.equal(d.kpis.revenue.value, '2000.00');
});