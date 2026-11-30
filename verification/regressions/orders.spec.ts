import { INestApplication, ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { Prisma, OrderStatus } from '../../src/generated/prisma/client';
import { OrdersService } from '../../src/orders/orders.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { ProductsService } from '../../src/products/products.service';
import { VariantsService } from '../../src/variants/variants.service';
import { InventoryService } from '../../src/inventory/inventory.service';
import { WhatsAppSenderService } from '../../src/whatsapp/whatsapp-sender.service';
import { ReplyRecoveryService } from '../../src/ai-replies/reply-recovery.service';
import { HttpExceptionFilter } from '../../src/common/errors/http-exception.filter';
import { AppHttpException } from '../../src/common/errors/app-http.exception';
import { ErrorCode } from '../../src/common/errors/error-code';
import { OrderRow } from '../../src/orders/order-presenter';

// Synthetic state, serialized transactions and rollback; no database or network services.
describe('Orders pricing, edits and approval safety', () => {
  const biz = '11111111-1111-4111-8111-111111111111';
  const id = '22222222-2222-4222-8222-222222222222';
  const user = '33333333-3333-4333-8333-333333333333';
  const productId = '44444444-4444-4444-8444-444444444444';
  const variantId = '55555555-5555-4555-8555-555555555555';
  const second = '66666666-6666-4666-8666-666666666666';
  const input = (extra = {}) => ({
    productId,
    variantId,
    quantity: 2,
    ...extra,
  });
  const money = (value: string | number) => new Prisma.Decimal(value);
  let row: OrderRow | null, stock: number, catalog: string, active: boolean;
  let app: INestApplication, token: string, service: OrdersService;
  let tail: Promise<unknown>;
  const root = {
    user: { findUnique: jest.fn() },
    authSession: { findUnique: jest.fn() },
    businessMember: { findUnique: jest.fn() },
    message: { findFirst: jest.fn() },
    conversation: { updateMany: jest.fn(), findFirst: jest.fn() },
    order: {
      findFirst: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    orderItem: {
      findMany: jest.fn(),
      deleteMany: jest.fn(),
      update: jest.fn(),
    },
    productVariant: { findFirst: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  const products = { get: jest.fn() },
    variants = { get: jest.fn() };
  const inventory = { deductForOrder: jest.fn(), restoreForOrder: jest.fn() },
    sender = { send: jest.fn(), enqueue: jest.fn(), deliver: jest.fn() };
  const lines = (items: any[]) =>
    items.map((line, i) => ({
      ...line,
      id: `line-${i}`,
      businessId: biz,
      orderId: id,
    }));
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(root)
      .overrideProvider(ProductsService)
      .useValue(products)
      .overrideProvider(VariantsService)
      .useValue(variants)
      .overrideProvider(InventoryService)
      .useValue(inventory)
      .overrideProvider(WhatsAppSenderService)
      .useValue(sender)
      .overrideProvider(ReplyRecoveryService)
      .useValue({})
      .compile();
    service = module.get(OrdersService);
    token = await module
      .get(JwtService)
      .signAsync({ sub: user, sid: user, ver: 0 });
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
  });
  afterAll(() => app.close());
  beforeEach(() => {
    jest.resetAllMocks();
    tail = Promise.resolve();
    stock = 20;
    catalog = '10.10';
    active = true;
    row = {
      id,
      businessId: biz,
      conversationId: id,
      customerId: id,
      sourceMessageId: id,
      status: OrderStatus.PENDING_APPROVAL,
      version: 0,
      currency: 'EGP',
      subtotal: money('20.20'),
      total: money('20.20'),
      notes: 'keep',
      requiresReview: false,
      reviewReason: null,
      createdByUserId: user,
      approvedAt: null,
      approvedByUserId: null,
      cancelledAt: null,
      cancelReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: { id, phone: '201000000001', name: 'Synthetic' },
      items: lines([
        {
          ...input(),
          position: 1,
          productName: 'Synthetic',
          selectedOptions: {},
          unitPrice: money(catalog),
          catalogUnitPrice: money(catalog),
          isCustomPrice: false,
          lineTotal: money('20.20'),
        },
      ]),
    } as OrderRow;
    root.user.findUnique.mockResolvedValue({ id: user, authVersion: 0 });
    root.authSession.findUnique.mockResolvedValue({
      userId: user,
      expiresAt: new Date('2099-01-01'),
      revokedAt: null,
    });
    root.businessMember.findUnique.mockResolvedValue({
      role: 'OWNER',
      isActive: true,
    });
    root.message.findFirst.mockImplementation(async ({ where }) =>
      where.businessId === biz
        ? {
            conversationId: id,
            createdAt: new Date(),
            conversation: { customerId: id },
          }
        : null,
    );
    root.order.findFirst.mockImplementation(async ({ where }) =>
      row && where.businessId === biz ? row : null,
    );
    root.order.create.mockImplementation(async ({ data }) => {
      row = {
        ...row!,
        ...data,
        id,
        version: 0,
        items: lines(data.items.create),
      };
      return row;
    });
    root.order.updateMany.mockImplementation(async ({ where, data }) => {
      if (
        !row ||
        where.businessId !== biz ||
        where.id !== row.id ||
        where.status !== row.status ||
        (where.version !== undefined && where.version !== row.version)
      )
        return { count: 0 };
      const { version, ...rest } = data;
      row = {
        ...row,
        ...rest,
        ...(version ? { version: row.version + version.increment } : {}),
      };
      return { count: 1 };
    });
    root.order.update.mockImplementation(async ({ data }) => {
      const { items, ...rest } = data;
      row = {
        ...row!,
        ...rest,
        ...(items ? { items: lines(items.create) } : {}),
      };
      return row;
    });
    root.orderItem.findMany.mockImplementation(async () => [...row!.items]);
    root.orderItem.deleteMany.mockImplementation(async () => {
      row!.items = [];
      return { count: 1 };
    });
    root.orderItem.update.mockImplementation(async ({ where, data }) => {
      Object.assign(
        row!.items.find((i) => i.id === where.id)!,
        data,
      );
    });
    root.$transaction.mockImplementation((fn) => {
      const operation = tail.then(async () => {
        const before = row && {
          ...row,
          items: row.items.map((i) => ({ ...i })),
        };
        const previousStock = stock;
        try {
          return await fn(root);
        } catch (e) {
          row = before;
          stock = previousStock;
          throw e;
        }
      });
      tail = operation.catch(() => {});
      return operation;
    });
    products.get.mockImplementation(async (businessId) => {
      if (businessId !== biz)
        throw new AppHttpException(
          ErrorCode.PRODUCT_NOT_FOUND,
          404,
          'Product not found',
        );
      return { name: 'Synthetic', isActive: active };
    });
    variants.get.mockImplementation(async (businessId, requestedProduct) => {
      if (businessId !== biz || requestedProduct !== productId)
        throw new AppHttpException(
          ErrorCode.VARIANT_NOT_FOUND,
          404,
          'Variant not found',
        );
      return {
        isActive: active,
        effectivePrice: catalog,
        trackInventory: true,
        stockQuantity: stock,
        optionValues: {},
      };
    });
    root.productVariant.findFirst.mockImplementation(async () => ({
      isActive: active,
      unitPrice: money(catalog),
      product: { isActive: active, basePrice: money(catalog) },
    }));
    inventory.deductForOrder.mockImplementation(
      async (_tx, _scope, quantity) => {
        if (stock < quantity)
          throw new AppHttpException(
            ErrorCode.INVENTORY_INSUFFICIENT_STOCK,
            409,
            'Insufficient variant stock',
          );
        stock -= quantity;
      },
    );
    sender.send.mockResolvedValue({ status: 'SENT' });
    sender.enqueue.mockResolvedValue({ id: 'queued' });
    sender.deliver.mockResolvedValue({ status: 'SENT' });
  });
  const edit = (items = [input()], expectedVersion = 0) =>
    service.edit(biz, id, { items, expectedVersion });
  const url = `/businesses/${biz}/orders/${id}`;
  const patch = (body: object, auth = token) =>
    request(app.getHttpServer())
      .patch(url)
      .set('Authorization', `Bearer ${auth}`)
      .send(body);
  it.each([undefined, null, '0', '9.99'])(
    'creates exact prices without taking stock (%s)',
    async (customUnitPrice) => {
      root.order.findFirst.mockResolvedValue(null);
      const result = await service.create(biz, user, {
        sourceMessageId: id,
        items: [input({ customUnitPrice })],
      });
      expect(result.order.items[0]).toMatchObject({
        catalogUnitPrice: '10.10',
        unitPrice:
          customUnitPrice === '0' ? '0.00' : (customUnitPrice ?? '10.10'),
        isCustomPrice: customUnitPrice != null,
      });
      expect(result.order.total).toBe(
        customUnitPrice === '9.99'
          ? '19.98'
          : customUnitPrice === '0'
            ? '0.00'
            : '20.20',
      );
      expect(inventory.deductForOrder).not.toHaveBeenCalled();
      expect(stock).toBe(20);
    },
  );
  it('replays creation idempotently', async () => {
    expect(
      (
        await service.create(biz, user, {
          sourceMessageId: id,
          items: [input()],
        })
      ).created,
    ).toBe(false);
    expect(root.order.create).not.toHaveBeenCalled();
  });
  it('sets, preserves omitted custom price, and explicitly resets with null', async () => {
    expect((await edit([input({ customUnitPrice: '8.25' })])).total).toBe(
      '16.50',
    );
    catalog = '12.00';
    expect((await edit([input({ quantity: 3 })], 1)).total).toBe('24.75');
    const reset = await edit([input({ customUnitPrice: null })], 2);
    expect(reset.items[0]).toMatchObject({
      isCustomPrice: false,
      unitPrice: '12.00',
      catalogUnitPrice: '12.00',
    });
    expect(reset.notes).toBe('keep');
    expect(reset.customer.id).toBe(id);
    expect(reset.conversationId).toBe(id);
    expect(inventory.deductForOrder).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });
  it('adds, removes and replaces variants with the complete final list', async () => {
    expect(
      (await edit([input(), input({ variantId: second, quantity: 1 })])).items,
    ).toHaveLength(2);
    const result = await edit([input({ variantId: second, quantity: 4 })], 1);
    expect(result.items.map((i) => i.variantId)).toEqual([second]);
    expect(result.total).toBe('40.40');
  });
  it('recomputes stock warnings without reserving stock', async () => {
    stock = 1;
    expect((await edit()).reviewReason).toBe('LOW_STOCK');
    stock = 10;
    expect((await edit([input()], 1)).requiresReview).toBe(false);
    expect(stock).toBe(10);
  });
  it('rejects duplicate variants and rolls back version and lines', async () => {
    await expect(edit([input(), input()])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(row!.version).toBe(0);
    expect(row!.items).toHaveLength(1);
  });
  it.each(
    [
      [],
      [input({ quantity: 0 })],
      [input({ quantity: 1.5 })],
      [input({ quantity: 101 })],
      [input({ customUnitPrice: -1 })],
      [input({ customUnitPrice: '-1' })],
      [input({ customUnitPrice: 'NaN' })],
      [input({ customUnitPrice: '1.001' })],
      [input({ customUnitPrice: '1e2' })],
      [input({ customUnitPrice: '10000000000' })],
      [input({ variantId: 'invalid' })],
    ].map((items) => ({ items })),
  )('rejects invalid HTTP items %#', async ({ items }) => {
    expect((await patch({ expectedVersion: 0, items })).status).toBe(400);
    expect(root.$transaction).not.toHaveBeenCalled();
  });
  it.each([{}, { expectedVersion: null }, { expectedVersion: -1 }])(
    'requires a valid edit revision %#',
    async (fields) => {
      expect((await patch({ items: [input()], ...fields })).status).toBe(400);
    },
  );
  it('rejects decimal total overflow atomically', async () => {
    await expect(
      edit([input({ customUnitPrice: '9999999999.99' })]),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(row!.version).toBe(0);
  });
  it('rejects missing/cross-business order before reading products', async () => {
    await expect(
      service.edit(second, id, { expectedVersion: 0, items: [input()] }),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
    expect(products.get).not.toHaveBeenCalled();
  });
  it('rejects cross-business variant and restores previous items', async () => {
    await expect(edit([input({ productId: second })])).rejects.toMatchObject({
      code: 'VARIANT_NOT_FOUND',
    });
    expect(row!.items[0].productId).toBe(productId);
    expect(row!.version).toBe(0);
  });
  it.each([
    OrderStatus.IN_PROGRESS,
    OrderStatus.CANCELLED,
    OrderStatus.COMPLETED,
  ])('freezes edits in %s', async (status) => {
    row!.status = status;
    await expect(edit()).rejects.toMatchObject({ code: 'ORDER_NOT_PENDING' });
    expect(root.orderItem.deleteMany).not.toHaveBeenCalled();
  });
  it('requires price-change confirmation and retains original catalog snapshot', async () => {
    catalog = '11.25';
    await expect(service.approve(biz, id, user)).rejects.toMatchObject({
      code: 'ORDER_PRICE_CHANGED',
    });
    expect(row!.status).toBe('PENDING_APPROVAL');
    expect(stock).toBe(20);
    const result = await service.approve(biz, id, user, true);
    expect(result.total).toBe('22.50');
    expect(result.items[0].catalogUnitPrice).toBe('10.10');
    expect(stock).toBe(18);
  });
  it('preserves explicit custom price on approval after catalog changes', async () => {
    await edit([input({ customUnitPrice: '9.00' })]);
    catalog = '100.00';
    const result = await service.approve(biz, id, user, false, 1);
    expect(result.total).toBe('18.00');
    expect(stock).toBe(18);
  });
  it('also preserves an explicit custom price equal to the old catalog price', async () => {
    await edit([input({ customUnitPrice: catalog })]);
    catalog = '99.00';
    expect((await service.approve(biz, id, user, false, 1)).total).toBe(
      '20.20',
    );
  });
  it.each(['inactive', 'stock', 'missing'])(
    'approval availability failure rolls back (%s)',
    async (kind) => {
      if (kind === 'inactive') active = false;
      if (kind === 'stock') stock = 1;
      if (kind === 'missing')
        root.productVariant.findFirst.mockResolvedValue(null);
      await expect(service.approve(biz, id, user)).rejects.toBeInstanceOf(
        AppHttpException,
      );
      expect(row!.status).toBe('PENDING_APPROVAL');
      expect(row!.version).toBe(0);
      expect(sender.send).not.toHaveBeenCalled();
    },
  );
  it('rolls back earlier deductions and repricing when a later line fails', async () => {
    await edit([input(), input({ variantId: second })]);
    stock = 3;
    catalog = '11.00';
    await expect(service.approve(biz, id, user, true, 1)).rejects.toMatchObject(
      { code: 'INVENTORY_INSUFFICIENT_STOCK' },
    );
    expect(stock).toBe(3);
    expect(row!.version).toBe(1);
    expect(row!.total.toFixed(2)).toBe('40.40');
    expect(row!.items[0].unitPrice.toFixed(2)).toBe('10.10');
  });
  it('only one concurrent approval deducts inventory', async () => {
    const results = await Promise.allSettled([
      service.approve(biz, id, user),
      service.approve(biz, id, user),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(stock).toBe(18);
    expect(inventory.deductForOrder).toHaveBeenCalledTimes(1);
  });
  it('only one concurrent edit of the same revision succeeds', async () => {
    const results = await Promise.allSettled([edit(), edit()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(row!.version).toBe(1);
  });
  it('rejects stale approval racing with edit, even with acceptCurrentPrices', async () => {
    const results = await Promise.allSettled([
      edit(),
      service.approve(biz, id, user, true),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: { code: 'ORDER_VERSION_CONFLICT' },
    });
    expect(stock).toBe(20);
  });
  it('rejects edit racing after approval', async () => {
    const results = await Promise.allSettled([
      service.approve(biz, id, user),
      edit(),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: { code: 'ORDER_NOT_PENDING' },
    });
    expect(stock).toBe(18);
  });
  it('preserves rejection reason with no stock deduction', async () => {
    const result = await service.reject(biz, id, 'Unavailable');
    expect(result.cancelReason).toBe('Unavailable');
    expect(stock).toBe(20);
    expect(inventory.deductForOrder).not.toHaveBeenCalled();
  });
  it('permits the owner HTTP edit and exposes revision and price fields', async () => {
    const result = await patch({ expectedVersion: 0, items: [input()] });
    expect(result.status).toBe(200);
    expect(result.body.version).toBe(1);
    expect(result.body.items[0].catalogUnitPrice).toBe('10.10');
  });
  it('accepts owner custom prices through the real creation DTO', async () => {
    root.order.findFirst.mockResolvedValue(null);
    const result = await request(app.getHttpServer())
      .post(`/businesses/${biz}/orders`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        sourceMessageId: id,
        items: [input({ customUnitPrice: '0.15' })],
      });
    expect(result.status).toBe(201);
    expect(result.body.total).toBe('0.30');
    expect(inventory.deductForOrder).not.toHaveBeenCalled();
  });
  it('reads historical lines written without the new catalog column', async () => {
    row!.items[0].catalogUnitPrice = null;
    expect((await service.getOne(biz, id)).items[0].catalogUnitPrice).toBe(
      '10.10',
    );
  });
  it('rejects a missing or foreign source message before creation', async () => {
    root.message.findFirst.mockResolvedValue(null);
    await expect(
      service.create(biz, user, { sourceMessageId: id, items: [input()] }),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(root.order.create).not.toHaveBeenCalled();
    expect(products.get).not.toHaveBeenCalled();
  });
  it('rolls back deletion and revision if replacement item persistence fails', async () => {
    root.order.update.mockRejectedValueOnce(
      new Error('synthetic write failure'),
    );
    await expect(edit()).rejects.toThrow('synthetic write failure');
    expect(row!.version).toBe(0);
    expect(row!.items).toHaveLength(1);
    expect(stock).toBe(20);
  });
  it('returns HTTP 409 for stale approval and rejects null revision', async () => {
    await edit();
    const approve = (body: object) =>
      request(app.getHttpServer())
        .post(`${url}/approve`)
        .set('Authorization', `Bearer ${token}`)
        .send(body);
    const stale = await approve({ acceptCurrentPrices: true });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('ORDER_VERSION_CONFLICT');
    expect((await approve({ expectedVersion: null })).status).toBe(400);
    expect(stock).toBe(20);
  });
  it('completes without another deduction and records the owner and timestamp', async () => {
    await service.approve(biz, id, user);
    const result = await service.complete(biz, id, user);
    expect(result.status).toBe('COMPLETED');
    expect(result.completedByUserId).toBe(user);
    expect(result.completedAt).toBeInstanceOf(Date);
    expect(inventory.deductForOrder).toHaveBeenCalledTimes(1);
    expect(inventory.restoreForOrder).not.toHaveBeenCalled();
  });
  it('cancels only after explicit confirmation and calls restoration in the same transaction', async () => {
    await service.approve(biz, id, user);
    await expect(
      service.cancel(biz, id, user, { confirmRestock: false }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const result = await service.cancel(biz, id, user, {
      confirmRestock: true,
      reason: 'Owner confirmed resale',
    });
    expect(result.status).toBe('CANCELLED');
    expect(result.cancelledByUserId).toBe(user);
    expect(inventory.restoreForOrder).toHaveBeenCalledWith(
      root,
      { businessId: biz, productId, id: variantId },
      2,
      'line-0',
    );
  });
  it.each(['complete', 'cancel'] as const)(
    'rejects repeated %s and queues only the winning transition',
    async (operation) => {
      await service.approve(biz, id, user);
      const invoke = () =>
        operation === 'complete'
          ? service.complete(biz, id, user)
          : service.cancel(biz, id, user, { confirmRestock: true });
      const outcomes = await Promise.allSettled([invoke(), invoke()]);
      expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(sender.enqueue).toHaveBeenCalledTimes(2); // approval plus one terminal event
    },
  );
  it('rolls back a cancellation when restoration is incompatible', async () => {
    await service.approve(biz, id, user);
    inventory.restoreForOrder.mockRejectedValue(
      new AppHttpException(ErrorCode.INVENTORY_CONFLICT, 409, 'incompatible'),
    );
    await expect(
      service.cancel(biz, id, user, { confirmRestock: true }),
    ).rejects.toMatchObject({ code: 'INVENTORY_CONFLICT' });
    expect(row!.status).toBe('IN_PROGRESS');
    expect(sender.enqueue).toHaveBeenCalledTimes(1);
  });
  it('preserves the committed state and pending message when delivery throws', async () => {
    sender.deliver.mockRejectedValue(new Error('synthetic delivery failure'));
    const result = await service.approve(biz, id, user);
    expect(result.status).toBe('IN_PROGRESS');
    expect(result.customerNotification).toBe('PENDING');
    expect(stock).toBe(18);
  });
  it('returns FAILED without undoing the committed order', async () => {
    sender.deliver.mockResolvedValue({ status: 'FAILED' });
    expect((await service.approve(biz, id, user)).customerNotification).toBe(
      'FAILED',
    );
    expect(row!.status).toBe('IN_PROGRESS');
  });
  it('outbound persistence failure rolls back the approval and deduction', async () => {
    sender.enqueue.mockRejectedValue(
      new Error('synthetic persistence failure'),
    );
    await expect(service.approve(biz, id, user)).rejects.toThrow(
      'synthetic persistence failure',
    );
    expect(row!.status).toBe('PENDING_APPROVAL');
    expect(stock).toBe(20);
    expect(sender.deliver).not.toHaveBeenCalled();
  });
  it.each(['complete', 'cancel'] as const)(
    'terminal operations hide foreign orders (%s)',
    async (operation) => {
      const promise =
        operation === 'complete'
          ? service.complete(second, id, user)
          : service.cancel(second, id, user, { confirmRestock: true });
      await expect(promise).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
      expect(inventory.restoreForOrder).not.toHaveBeenCalled();
    },
  );
  it('cancel HTTP requires the literal confirmation true', async () => {
    for (const body of [
      {},
      { confirmRestock: false },
      { confirmRestock: 'true' },
    ]) {
      const result = await request(app.getHttpServer())
        .post(`${url}/cancel`)
        .set('Authorization', `Bearer ${token}`)
        .send(body);
      expect(result.status).toBe(400);
    }
    expect(root.$transaction).not.toHaveBeenCalled();
  });
  it.each(['none', 'member', 'foreign', 'revoked'])(
    'rejects unauthorized HTTP writes before Orders persistence (%s)',
    async (kind) => {
      if (kind === 'member')
        root.businessMember.findUnique.mockResolvedValue({
          role: 'MEMBER',
          isActive: true,
        });
      if (kind === 'foreign')
        root.businessMember.findUnique.mockResolvedValue(null);
      if (kind === 'revoked')
        root.authSession.findUnique.mockResolvedValue(null);
      const result = await patch(
        { expectedVersion: 0, items: [input()] },
        kind === 'none' ? 'invalid' : token,
      );
      expect([401, 404]).toContain(result.status);
      expect(root.$transaction).not.toHaveBeenCalled();
      const create = await request(app.getHttpServer())
        .post(`/businesses/${biz}/orders`)
        .set('Authorization', `Bearer ${kind === 'none' ? 'invalid' : token}`)
        .send({ sourceMessageId: id, items: [input()] });
      expect([401, 404]).toContain(create.status);
      expect(root.message.findFirst).not.toHaveBeenCalled();
    },
  );
});
