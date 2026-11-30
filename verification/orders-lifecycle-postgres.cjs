// Explicitly opt-in. Never load .env or fall back to a shared database.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const root = path.resolve(__dirname, '..');
const cluster = process.env.ORDERS_TEST_PG_ROOT;
const port = Number(process.env.ORDERS_TEST_PG_PORT);
if (!cluster || !Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error(
    'Explicit owned disposable cluster directory and port are required.',
  );
const canonical = fs.realpathSync(cluster);
const tmp = fs.realpathSync(path.join(root, '.tmp'));
if (
  !canonical.startsWith(tmp + path.sep) ||
  !path.basename(canonical).startsWith('orders-phase2-pg-')
)
  throw new Error(
    'The owned cluster must be an exact Orders disposable directory inside .tmp.',
  );
const normalize = (value) =>
  path.resolve(value).replaceAll('\\', '/').toLowerCase();
const database = 'brandora_orders_' + randomUUID().replaceAll('-', '');
const url = `postgresql://postgres@127.0.0.1:${port}/${database}`;
const admin = new Client({
  connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
});
let app,
  db,
  orders,
  inventory,
  conversations,
  sender,
  http,
  user,
  token,
  attempts = [];
const { Test } = require('@nestjs/testing');
const { ValidationPipe } = require('@nestjs/common');
const { HttpAdapterHost } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const request = require('supertest');
let tick = Date.parse('2090-01-01T00:00:00Z');
const queuedStatus = (biz) =>
  db.message.findMany({ where: { businessId: biz, senderType: 'OWNER' } });
const migrate = (config) => {
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/prisma/build/index.js',
      'migrate',
      'deploy',
      ...(config ? ['--config', config] : []),
    ],
    {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url },
      encoding: 'utf8',
      timeout: 120000,
    },
  );
  assert.equal(
    result.status,
    0,
    'Disposable migration failed: ' + result.stderr + result.stdout,
  );
};
async function fixture(tracked = true) {
  const business = await db.business.create({
    data: { name: 'Synthetic Orders Verification' },
  });
  await db.businessMember.create({
    data: { businessId: business.id, userId: user.id },
  });
  const customer = await db.customer.create({
    data: {
      businessId: business.id,
      phone: '201000000001',
      name: 'Synthetic customer',
    },
  });
  const conversation = await db.conversation.create({
    data: { businessId: business.id, customerId: customer.id },
  });
  const product = await db.product.create({
    data: {
      businessId: business.id,
      name: 'Synthetic item',
      basePrice: '12.30',
    },
  });
  const variant = await db.productVariant.create({
    data: { businessId: business.id, productId: product.id, optionValues: {} },
  });
  const scope = {
    businessId: business.id,
    productId: product.id,
    id: variant.id,
  };
  if (tracked) await inventory.setQuantity(scope, 20);
  const f = {
    businessId: business.id,
    conversationId: conversation.id,
    productId: product.id,
    variantId: variant.id,
    scope,
  };
  f.message = await message(f);
  return f;
}
const item = (f, quantity = 2) => ({
  productId: f.productId,
  variantId: f.variantId,
  quantity,
});
async function message(f) {
  return db.message.create({
    data: {
      businessId: f.businessId,
      conversationId: f.conversationId,
      senderType: 'CUSTOMER',
      content: 'Synthetic request',
      status: 'RECEIVED',
      createdAt: new Date(tick++),
    },
  });
}
async function create(f, items = [item(f)], source = f.message) {
  return (
    await orders.create(f.businessId, user.id, {
      sourceMessageId: source.id,
      items,
    })
  ).order;
}
async function approve(f, order) {
  return orders.approve(f.businessId, order.id, user.id, false, order.version);
}
const cancel = (f, order) =>
  orders.cancel(f.businessId, order.id, user.id, {
    confirmRestock: true,
    reason: 'Synthetic resale confirmation',
  });
const stock = async (f) =>
  (await db.productVariant.findUniqueOrThrow({ where: { id: f.variantId } }))
    .stockQuantity;
const rawConversation = (f) =>
  db.conversation.findUniqueOrThrow({ where: { id: f.conversationId } });
const suggest = (f, source, candidate, intent = true) =>
  conversations.markPurchaseIntent(
    f.businessId,
    f.conversationId,
    source.id,
    source.createdAt,
    candidate,
    intent,
  );

test(
  'Orders lifecycle, migrations and suggestions on an owned disposable PostgreSQL cluster',
  { timeout: 240000 },
  async (t) => {
    await admin.connect();
    let created = false;
    try {
      const verified = await admin.query(
        "SELECT current_setting('data_directory') AS data, current_setting('port') AS port, inet_server_addr()::text AS host",
      );
      assert.equal(
        normalize(verified.rows[0].data),
        normalize(path.join(canonical, 'data')),
      );
      assert.equal(verified.rows[0].port, String(port));
      assert.match(verified.rows[0].host, /^127\.0\.0\.1(?:\/32)?$/);
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      await t.test(
        'deploy additive migrations over an existing legacy order without changing its totals',
        async () => {
          const rehearsal = fs.mkdtempSync(
            path.join(tmp, 'orders-phase2-migrations-'),
          );
          fs.mkdirSync(path.join(rehearsal, 'migrations'));
          const migrations = path.join(root, 'prisma/migrations');
          fs.copyFileSync(
            path.join(migrations, 'migration_lock.toml'),
            path.join(rehearsal, 'migrations/migration_lock.toml'),
          );
          for (const directory of fs
            .readdirSync(migrations)
            .filter((name) => /^\d/.test(name) && name < '20261127010000')) {
            fs.cpSync(
              path.join(migrations, directory),
              path.join(rehearsal, 'migrations', directory),
              { recursive: true },
            );
          }
          const config = path.join(rehearsal, 'prisma.config.cjs');
          fs.writeFileSync(
            config,
            `const { defineConfig } = require('prisma/config'); module.exports = defineConfig({schema:${JSON.stringify(path.join(root, 'prisma/schema.prisma'))},migrations:{path:${JSON.stringify(path.join(rehearsal, 'migrations'))}},datasource:{url:process.env.DATABASE_URL}});`,
          );
          migrate(config);
          const sql = new Client({ connectionString: url });
          await sql.connect();
          const biz = randomUUID(),
            customer = randomUUID(),
            chat = randomUUID(),
            order = randomUUID();
          await sql.query(
            'INSERT INTO "Business" (id,name,"updatedAt") VALUES ($1,$2,now())',
            [biz, 'Synthetic migration fixture'],
          );
          await sql.query(
            'INSERT INTO "Customer" (id,"businessId",phone,"updatedAt") VALUES ($1,$2,$3,now())',
            [customer, biz, '201000000002'],
          );
          await sql.query(
            'INSERT INTO "Conversation" (id,"businessId","customerId","purchaseMessageId","purchaseIntentAt","updatedAt") VALUES ($1,$2,$3,$4,now(),now())',
            [chat, biz, customer, randomUUID()],
          );
          await sql.query(
            'INSERT INTO "Order" (id,"businessId","customerId","conversationId","sourceMessageId",subtotal,total,"updatedAt") VALUES ($1,$2,$3,$4,$5,24.60,24.60,now())',
            [order, biz, customer, chat, randomUUID()],
          );
          await sql.query(
            'INSERT INTO "OrderItem" (id,"businessId","orderId",position,"productId","variantId","productName","unitPrice",quantity,"lineTotal") VALUES ($1,$2,$3,1,$4,$5,$6,12.30,2,24.60)',
            [
              randomUUID(),
              biz,
              order,
              randomUUID(),
              randomUUID(),
              'Historical snapshot',
            ],
          );
          migrate();
          const saved = (
            await sql.query(
              'SELECT o.total,o.version,i."catalogUnitPrice",i."isCustomPrice" FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o.id=$1',
              [order],
            )
          ).rows[0];
          assert.deepEqual(saved, {
            total: '24.60',
            version: 0,
            catalogUnitPrice: '12.30',
            isCustomPrice: false,
          });
          const watermark = (
            await sql.query(
              'SELECT "purchaseUpdatedAt"="purchaseIntentAt" AS same,"purchaseUpdateMessageId"="purchaseMessageId" AS id FROM "Conversation" WHERE id=$1',
              [chat],
            )
          ).rows[0];
          assert.deepEqual(watermark, { same: true, id: true });
          // A legacy writer can still omit the nullable catalog column.
          await sql.query(
            'INSERT INTO "OrderItem" (id,"businessId","orderId",position,"productId","variantId","productName","unitPrice",quantity,"lineTotal") VALUES ($1,$2,$3,2,$4,$5,$6,1.00,1,1.00)',
            [
              randomUUID(),
              biz,
              order,
              randomUUID(),
              randomUUID(),
              'Legacy writer',
            ],
          );
          await sql.end();
        },
      );
      Object.assign(process.env, {
        DATABASE_URL: url,
        JWT_SECRET: randomBytes(48).toString('base64'),
        JWT_ISSUER: 'orders-local-test',
        JWT_AUDIENCE: 'orders-local-test',
        AUTH_EMAIL_MODE: 'disabled',
        AI_INTEGRATION_ENABLED: 'false',
        WHATSAPP_ENABLED: 'false',
        REPLY_RECOVERY_SECONDS: '0',
      });
      const { AppModule } = require('../dist/app.module');
      const { PrismaService } = require('../dist/prisma/prisma.service');
      const { OrdersService } = require('../dist/orders/orders.service');
      const {
        InventoryService,
      } = require('../dist/inventory/inventory.service');
      const {
        ConversationsService,
      } = require('../dist/conversations/conversations.service');
      const {
        WhatsAppSenderService,
      } = require('../dist/whatsapp/whatsapp-sender.service');
      const {
        HttpExceptionFilter,
      } = require('../dist/common/errors/http-exception.filter');
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      db = module.get(PrismaService);
      orders = module.get(OrdersService);
      inventory = module.get(InventoryService);
      conversations = module.get(ConversationsService);
      sender = module.get(WhatsAppSenderService);
      sender.deliver = async (_biz, id) => {
        attempts.push(id);
        return { status: 'SENT' };
      }; // No Meta traffic, including dry-run traffic.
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
      user = await db.user.create({
        data: {
          email: 'synthetic-orders@example.invalid',
          passwordHash: 'not-a-login-fixture',
        },
      });
      const sid = randomUUID();
      await db.authSession.create({
        data: {
          userId: user.id,
          tokenFamilyId: sid,
          refreshTokenHash: randomBytes(32).toString('hex'),
          expiresAt: new Date('2099-01-01'),
        },
      });
      token = await module
        .get(JwtService)
        .signAsync({ sub: user.id, sid, ver: 0 });
      await t.test(
        'owner creation/custom edits preserve Phase 1 and completion never deducts twice',
        async () => {
          const f = await fixture(),
            order = await create(f);
          assert.equal(await stock(f), 20);
          const edited = await orders.edit(f.businessId, order.id, {
            expectedVersion: 0,
            items: [{ ...item(f, 3), customUnitPrice: '0.15' }],
          });
          assert.equal(edited.total, '0.45');
          assert.equal(await stock(f), 20);
          await approve(f, edited);
          assert.equal(await stock(f), 17);
          const result = await http
            .post(`/businesses/${f.businessId}/orders/${order.id}/complete`)
            .set('Authorization', `Bearer ${token}`);
          assert.equal(result.status, 200);
          assert.equal(result.body.status, 'COMPLETED');
          assert.equal(result.body.completedByUserId, user.id);
          assert.ok(result.body.completedAt);
          assert.equal(await stock(f), 17);
          assert.equal((await queuedStatus(f.businessId)).length, 2);
          await assert.rejects(cancel(f, order), {
            code: 'ORDER_NOT_IN_PROGRESS',
          });
          await inventory.setQuantity(
            f.scope,
            null,
            'MANUAL_ADJUSTMENT',
            undefined,
            undefined,
            false,
          );
          assert.equal(await stock(f), null); // Completion resolves the outstanding deduction.
        },
      );
      await t.test(
        'exact original deduction is restored after later absolute adjustments',
        async () => {
          const f = await fixture(),
            order = await create(f);
          await approve(f, order);
          await assert.rejects(
            inventory.setQuantity(
              f.scope,
              null,
              'MANUAL_ADJUSTMENT',
              undefined,
              undefined,
              false,
            ),
            { code: 'INVENTORY_CONFLICT' },
          );
          await inventory.setQuantity(f.scope, 7);
          await cancel(f, order);
          assert.equal(await stock(f), 9);
          const movements = await db.inventoryMovement.findMany({
            where: {
              businessId: f.businessId,
              type: { in: ['ORDER_APPROVED', 'ORDER_CANCELLED'] },
            },
            orderBy: { createdAt: 'asc' },
          });
          assert.deepEqual(
            movements.map((m) => m.quantityDelta),
            [-2, 2],
          );
          await inventory.setQuantity(
            f.scope,
            null,
            'MANUAL_ADJUSTMENT',
            undefined,
            undefined,
            false,
          );
          assert.equal(await stock(f), null);
        },
      );
      await t.test(
        'untracked approval followed by import enabling tracking does not invent a restoration',
        async () => {
          const f = await fixture(false),
            order = await create(f);
          await approve(f, order);
          await db.$transaction((tx) =>
            inventory.setQuantity(
              f.scope,
              8,
              'IMPORT_UPDATE',
              { type: 'IMPORT_ROW', id: randomUUID() },
              tx,
            ),
          );
          await cancel(f, order);
          assert.equal(await stock(f), 8);
          assert.equal(
            await db.inventoryMovement.count({
              where: { businessId: f.businessId, type: 'ORDER_CANCELLED' },
            }),
            0,
          );
        },
      );
      await t.test(
        'an absent original movement never restores stock after tracking is enabled',
        async () => {
          const f = await fixture(false),
            order = await create(f);
          await db.order.update({
            where: { id: order.id },
            data: { status: 'IN_PROGRESS' },
          }); // Synthetic legacy state, no deduction.
          await inventory.setQuantity(f.scope, 8);
          await cancel(f, order);
          assert.equal(await stock(f), 8);
          assert.equal(
            await db.inventoryMovement.count({
              where: { businessId: f.businessId, type: 'ORDER_CANCELLED' },
            }),
            0,
          );
        },
      );
      await t.test(
        'incompatible current state rolls back the entire multi-line cancellation',
        async () => {
          const f = await fixture();
          const other = await db.productVariant.create({
            data: {
              businessId: f.businessId,
              productId: f.productId,
              optionValues: { size: 'Synthetic' },
            },
          });
          await inventory.setQuantity({ ...f.scope, id: other.id }, 10);
          const order = await create(f, [
            item(f),
            { ...item(f), variantId: other.id },
          ]);
          await approve(f, order);
          const [good, incompatible] = [f.variantId, other.id].sort();
          const beforeGood = (
            await db.productVariant.findUniqueOrThrow({ where: { id: good } })
          ).stockQuantity;
          await db.productVariant.update({
            where: { id: incompatible },
            data: { trackInventory: false, stockQuantity: null },
          }); // Deliberately corrupt only this disposable fixture.
          await assert.rejects(cancel(f, order), {
            code: 'INVENTORY_CONFLICT',
          });
          assert.equal(
            (await orders.getOne(f.businessId, order.id)).status,
            'IN_PROGRESS',
          );
          assert.equal(
            (await db.productVariant.findUniqueOrThrow({ where: { id: good } }))
              .stockQuantity,
            beforeGood,
          );
          assert.equal(
            await db.inventoryMovement.count({
              where: { businessId: f.businessId, type: 'ORDER_CANCELLED' },
            }),
            0,
          );
          assert.equal((await queuedStatus(f.businessId)).length, 1);
        },
      );
      await t.test(
        'restoration overflow is a 409 conflict and leaves the entire cancellation unchanged',
        async () => {
          const f = await fixture(),
            order = await create(f);
          await approve(f, order);
          await inventory.setQuantity(f.scope, 2147483647);
          await assert.rejects(cancel(f, order), {
            code: 'INVENTORY_CONFLICT',
          });
          assert.equal(await stock(f), 2147483647);
          assert.equal(
            (await orders.getOne(f.businessId, order.id)).status,
            'IN_PROGRESS',
          );
          assert.equal((await queuedStatus(f.businessId)).length, 1);
        },
      );
      await t.test(
        'duplicate cancellation restores once and complete/cancel races have one winner',
        async () => {
          for (let i = 0; i < 5; i++) {
            const f = await fixture(),
              order = await create(f);
            await approve(f, order);
            const results = await Promise.allSettled(
              i === 0
                ? [cancel(f, order), cancel(f, order)]
                : [
                    cancel(f, order),
                    orders.complete(f.businessId, order.id, user.id),
                  ],
            );
            assert.equal(
              results.filter((r) => r.status === 'fulfilled').length,
              1,
            );
            const final = await orders.getOne(f.businessId, order.id);
            assert.equal(
              await stock(f),
              final.status === 'CANCELLED' ? 20 : 18,
            );
            assert.equal((await queuedStatus(f.businessId)).length, 2);
          }
        },
      );
      await t.test(
        'approval/tracking, completion/tracking and cancellation/tracking races are safe',
        async () => {
          for (let i = 0; i < 6; i++) {
            const f = await fixture(),
              order = await create(f);
            const disable = () =>
              inventory.setQuantity(
                f.scope,
                null,
                'MANUAL_ADJUSTMENT',
                undefined,
                undefined,
                false,
              );
            if (i % 3 === 0)
              await Promise.allSettled([approve(f, order), disable()]);
            else {
              await approve(f, order);
              await Promise.allSettled([
                i % 3 === 1
                  ? orders.complete(f.businessId, order.id, user.id)
                  : cancel(f, order),
                disable(),
              ]);
            }
            const final = await orders.getOne(f.businessId, order.id);
            const current = await db.productVariant.findUniqueOrThrow({
              where: { id: f.variantId },
            });
            const movement = await db.inventoryMovement.findFirst({
              where: { businessId: f.businessId, type: 'ORDER_APPROVED' },
            });
            if (final.status === 'IN_PROGRESS' && movement?.quantityDelta < 0)
              assert.equal(current.trackInventory, true);
            if (['COMPLETED', 'CANCELLED'].includes(final.status)) {
              await disable();
              assert.equal(await stock(f), null);
            }
          }
        },
      );
      await t.test(
        'real edit/approval and duplicate approvals cannot consume stale items or double stock',
        async () => {
          const f = await fixture(),
            order = await create(f);
          const results = await Promise.allSettled([
            orders.edit(f.businessId, order.id, {
              expectedVersion: 0,
              items: [item(f, 4)],
            }),
            approve(f, order),
          ]);
          assert.equal(
            results.filter((r) => r.status === 'fulfilled').length,
            1,
          );
          let current = await orders.getOne(f.businessId, order.id);
          if (current.status === 'PENDING_APPROVAL') {
            const outcomes = await Promise.allSettled([
              approve(f, current),
              approve(f, current),
            ]);
            assert.equal(
              outcomes.filter((r) => r.status === 'fulfilled').length,
              1,
            );
            current = await orders.getOne(f.businessId, order.id);
          }
          assert.equal(await stock(f), 20 - current.items[0].quantity);
          assert.equal(
            await db.inventoryMovement.count({
              where: { businessId: f.businessId, type: 'ORDER_APPROVED' },
            }),
            1,
          );
        },
      );
      await t.test(
        'unauthorized and cross-tenant operations cannot restore or complete another business order',
        async () => {
          const f = await fixture(),
            foreign = await fixture(),
            order = await create(f);
          await approve(f, order);
          await assert.rejects(
            orders.complete(foreign.businessId, order.id, user.id),
            { code: 'ORDER_NOT_FOUND' },
          );
          await assert.rejects(cancel(foreign, order), {
            code: 'ORDER_NOT_FOUND',
          });
          await assert.rejects(
            inventory.setQuantity(
              { ...f.scope, businessId: foreign.businessId },
              null,
              'MANUAL_ADJUSTMENT',
              undefined,
              undefined,
              false,
            ),
            { code: 'PRODUCT_NOT_FOUND' },
          );
          const response = await http
            .post(`/businesses/${f.businessId}/orders/${order.id}/cancel`)
            .send({ confirmRestock: true });
          assert.equal(response.status, 401);
          assert.equal(await stock(f), 18);
        },
      );
      await t.test(
        'delivery throws only after commit; queued message survives for existing recovery',
        async () => {
          const f = await fixture(),
            order = await create(f),
            original = sender.deliver;
          sender.deliver = async () => {
            assert.equal(
              (await orders.getOne(f.businessId, order.id)).status,
              'IN_PROGRESS',
            );
            throw new Error('Synthetic transport failure');
          };
          try {
            assert.equal(
              (await approve(f, order)).customerNotification,
              'PENDING',
            );
          } finally {
            sender.deliver = original;
          }
          assert.equal(await stock(f), 18);
          const messages = await queuedStatus(f.businessId);
          assert.equal(messages.length, 1);
          assert.equal(messages[0].status, 'PENDING');
          await assert.rejects(approve(f, order), {
            code: 'ORDER_NOT_PENDING',
          });
          assert.equal((await queuedStatus(f.businessId)).length, 1);
        },
      );
      await t.test(
        'validated suggestions expose authoritative prefill without creating orders or changing stock',
        async () => {
          const f = await fixture();
          assert.equal(
            await suggest(f, f.message, {
              items: [item(f, 3)],
              discountRequest: 'Unapproved request',
            }),
            true,
          );
          const response = await http
            .get(
              `/businesses/${f.businessId}/conversations/${f.conversationId}`,
            )
            .set('Authorization', `Bearer ${token}`);
          assert.equal(response.status, 200);
          const view = response.body.orderSuggestion;
          assert.equal(view.sourceMessageId, f.message.id);
          assert.equal(view.items[0].productName, 'Synthetic item');
          assert.equal(view.items[0].catalogUnitPrice, '12.30');
          assert.equal(view.estimatedTotal, '36.90');
          assert.equal(view.discountApproved, false);
          assert.equal(view.revision, 1);
          assert.equal(
            await db.order.count({ where: { businessId: f.businessId } }),
            0,
          );
          assert.equal(await stock(f), 20);
          assert.equal(
            await db.inventoryMovement.count({
              where: { businessId: f.businessId, type: 'ORDER_APPROVED' },
            }),
            0,
          );
        },
      );
      await t.test(
        'saved AI reply forwards valid/invalid suggestions through the real finish pipeline without blocking delivery',
        async () => {
          const {
            ConversationsAiStore,
          } = require('../dist/conversations/conversations-ai.store');
          const {
            AiReplyService,
          } = require('../dist/ai-replies/ai-reply.service');
          const { validateAiResponse } = require('../dist/ai/ai-response');
          const store = module.get(ConversationsAiStore),
            replies = module.get(AiReplyService);
          const foreign = await fixture();
          for (const kind of ['valid', 'foreign', 'incomplete', 'legacy']) {
            const f = await fixture();
            const candidate =
              kind === 'valid'
                ? { items: [item(f, 3)] }
                : kind === 'foreign'
                  ? { items: [item(foreign)] }
                  : kind === 'incomplete'
                    ? { items: [{ productId: f.productId }] }
                    : null;
            const current = await store.current(
              f.businessId,
              f.conversationId,
              f.message.id,
            );
            await store.saveReply(
              current,
              validateAiResponse({
                intent: 'PURCHASE_INTENT',
                reply: 'Synthetic AI reply',
                requiresReview: false,
                orderCandidate: candidate,
              }),
            );
            const reply = await db.message.findFirstOrThrow({
              where: {
                businessId: f.businessId,
                replyToMessageId: f.message.id,
              },
            });
            const before = attempts.length;
            await replies.finish(
              {
                businessId: f.businessId,
                conversationId: f.conversationId,
                messageId: f.message.id,
              },
              reply,
            );
            assert.equal(attempts.length, before + 1);
            const chat = await conversations.getOne(
              f.businessId,
              f.conversationId,
            );
            assert.equal(chat.orderSuggestion !== null, kind === 'valid');
            assert.equal(
              await db.order.count({ where: { businessId: f.businessId } }),
              0,
            );
            assert.equal(await stock(f), 20);
          }
        },
      );
      await t.test(
        'full suggestion snapshots update, add, remove and replace variants; legacy null preserves them',
        async () => {
          const f = await fixture();
          await suggest(f, f.message, { items: [item(f)] });
          const other = await db.productVariant.create({
            data: {
              businessId: f.businessId,
              productId: f.productId,
              optionValues: { color: 'Synthetic' },
            },
          });
          await suggest(f, await message(f), {
            items: [item(f, 4), { ...item(f), variantId: other.id }],
          });
          await suggest(f, await message(f), {
            items: [{ ...item(f, 5), variantId: other.id }],
          });
          const before = (
            await conversations.getOne(f.businessId, f.conversationId)
          ).orderSuggestion;
          assert.equal(before.items.length, 1);
          assert.equal(before.items[0].quantity, 5);
          await suggest(f, await message(f), undefined);
          const after = (
            await conversations.getOne(f.businessId, f.conversationId)
          ).orderSuggestion;
          assert.equal(after.items[0].variantId, other.id);
          assert.equal(after.sourceMessageId, before.sourceMessageId);
        },
      );
      await t.test(
        'invalid/foreign/mismatched/inactive resources do not replace valid suggestions or block replies',
        async () => {
          const f = await fixture(),
            foreign = await fixture();
          await suggest(f, f.message, { items: [item(f)] });
          const candidates = [
            { items: [item(foreign)] },
            { items: [{ ...item(f), productId: foreign.productId }] },
            { items: [item(f), item(f)] },
            { items: [{ productId: f.productId, quantity: 3 }] },
          ];
          for (const candidate of candidates)
            await suggest(f, await message(f), candidate);
          await db.productVariant.update({
            where: { id: f.variantId },
            data: { isActive: false },
          });
          await suggest(f, await message(f), { items: [item(f, 8)] });
          const view = (
            await conversations.getOne(f.businessId, f.conversationId)
          ).orderSuggestion;
          assert.equal(view.items[0].quantity, 2);
          assert.equal(view.items[0].available, false);
          assert.deepEqual(view.items[0].warnings, ['ITEM_UNAVAILABLE']);
          assert.equal(
            await db.order.count({ where: { businessId: f.businessId } }),
            0,
          );
        },
      );
      await t.test(
        'clear and abandonment preserve watermark against stale and out-of-order replies',
        async () => {
          const f = await fixture(),
            newer = await message(f);
          await suggest(f, f.message, { items: [item(f)] });
          await suggest(f, newer, { items: [] });
          assert.equal((await rawConversation(f)).orderSuggestion, null);
          assert.equal(
            await suggest(f, f.message, { items: [item(f, 9)] }),
            false,
          );
          const latest = await message(f);
          await suggest(f, latest, { items: [], abandoned: true }, false);
          assert.equal((await rawConversation(f)).purchaseMessageId, null);
          assert.equal(await suggest(f, newer, undefined), false);
        },
      );
      await t.test(
        'same-timestamp responses have a deterministic message-ID tie-breaker',
        async () => {
          const f = await fixture(),
            a = await message(f),
            b = await message(f);
          const at = new Date(tick++);
          await db.message.updateMany({
            where: { id: { in: [a.id, b.id] } },
            data: { createdAt: at },
          });
          a.createdAt = at;
          b.createdAt = at;
          const [older, newer] = [a, b].sort((x, y) =>
            x.id.localeCompare(y.id),
          );
          await suggest(f, newer, { items: [item(f, 4)] });
          assert.equal(await suggest(f, older, { items: [item(f, 1)] }), false);
          assert.equal(
            (await conversations.getOne(f.businessId, f.conversationId))
              .orderSuggestion.items[0].quantity,
            4,
          );
        },
      );
      await t.test(
        'concurrent suggestion updates retain the newest complete snapshot',
        async () => {
          const f = await fixture(),
            newer = await message(f);
          await Promise.all([
            suggest(f, newer, { items: [item(f, 5)] }),
            suggest(f, f.message, { items: [item(f, 1)] }),
          ]);
          assert.equal(
            (await conversations.getOne(f.businessId, f.conversationId))
              .orderSuggestion.items[0].quantity,
            5,
          );
        },
      );
      await t.test(
        'owner creation consumes the matching suggestion once without stock deduction',
        async () => {
          const f = await fixture();
          await suggest(f, f.message, { items: [item(f)] });
          const result = await http
            .post(`/businesses/${f.businessId}/orders`)
            .set('Authorization', `Bearer ${token}`)
            .send({
              sourceMessageId: f.message.id,
              items: [{ ...item(f, 3), customUnitPrice: '9.99' }],
            });
          assert.equal(result.status, 201);
          assert.equal(result.body.status, 'PENDING_APPROVAL');
          assert.equal(result.body.total, '29.97');
          assert.equal((await rawConversation(f)).orderSuggestion, null);
          assert.equal((await rawConversation(f)).purchaseMessageId, null);
          assert.equal(
            await suggest(f, f.message, { items: [item(f, 8)] }),
            false,
          );
          assert.equal(await stock(f), 20);
          assert.equal(
            await db.order.count({ where: { businessId: f.businessId } }),
            1,
          );
        },
      );
      await t.test(
        'creating from an older source cannot consume a newer suggestion or mutate its order',
        async () => {
          const f = await fixture();
          await suggest(f, f.message, { items: [item(f)] });
          const newer = await message(f);
          await suggest(f, newer, { items: [item(f, 5)] });
          const order = await create(f);
          assert.equal((await rawConversation(f)).purchaseMessageId, newer.id);
          assert.equal(
            (await conversations.getOne(f.businessId, f.conversationId))
              .orderSuggestion.items[0].quantity,
            5,
          );
          await suggest(f, await message(f), { items: [item(f, 8)] });
          assert.equal(
            (await orders.getOne(f.businessId, order.id)).items[0].quantity,
            2,
          );
        },
      );
      await t.test(
        'suggestion/consumption race never resurrects a consumed source',
        async () => {
          const f = await fixture();
          await Promise.all([
            suggest(f, f.message, { items: [item(f)] }),
            create(f),
          ]);
          assert.equal((await rawConversation(f)).orderSuggestion, null);
          assert.equal(
            await db.order.count({ where: { businessId: f.businessId } }),
            1,
          );
        },
      );
    } finally {
      if (app) await app.close();
      // Only this randomly named database on the already verified owned cluster.
      if (created)
        await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.end();
    }
  },
);
