import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../../src/ai/ai.module';
import {
  AiConversationStore,
  AiMessage,
} from '../../src/ai/ai-conversation.store';
import { validateAiResponse } from '../../src/ai/ai-response';
import {
  OrderDraft,
  parseOrderDraft,
  parseConfirmedOrder,
  isCustomerCheckoutConfirmation,
} from '../../src/ai/checkout-contract';
import { CustomerCheckoutService } from '../../src/conversations/customer-checkout.service';
import { ConversationsAiStore } from '../../src/conversations/conversations-ai.store';
import { MessagesService } from '../../src/messages/messages.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { Prisma } from '../../src/generated/prisma/client';

const uuid = (n: number) =>
  `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const businessId = uuid(1),
  customerId = uuid(2),
  conversationId = uuid(3),
  productId = uuid(4),
  variantId = uuid(5);
const turn = (n: number, message = 'نعم'): AiMessage => ({
  businessId,
  customerId,
  conversationId,
  messageId: uuid(100 + n),
  message,
  createdAt: new Date(Date.UTC(2026, 10, 29, 12, n)).toISOString(),
  senderType: 'CUSTOMER',
  messageType: 'TEXT',
});
const proposal = (): OrderDraft => ({
  stage: 'CONFIRMING',
  items: [
    {
      productId,
      variantId,
      quantity: 3,
      productName: 'Invented AI name',
      variantLabel: 'Invented label',
      unitPrice: '0.01',
    },
  ],
  customerName: 'Synthetic Customer',
  customerPhone: '201000000001',
  shippingAddress: 'Synthetic street 12, Cairo',
  notes: null,
  revision: 1,
  confirmationSnapshot: null,
});
const response = (extra = {}) =>
  validateAiResponse({
    intent: 'PURCHASE_INTENT',
    reply: 'AI must not decide success',
    requiresReview: false,
    orderCandidate: null,
    ...extra,
  });
const confirmed = (draft: OrderDraft) => ({
  items: draft.items.map(({ productId, variantId, quantity }) => ({
    productId,
    variantId,
    quantity,
  })),
  customerName: draft.customerName!,
  customerPhone: draft.customerPhone!,
  shippingAddress: draft.shippingAddress!,
  notes: draft.notes,
  confirmationSnapshot: draft.confirmationSnapshot!,
});

/** In-memory synthetic persistence, including serialized transactions and rollback.
 * This checks application behavior; it does not claim PostgreSQL lock-engine coverage.
 */
function fixture() {
  let rows: any[] = [],
    orders: any[] = [],
    events: string[] = [];
  let tail = Promise.resolve();
  const variant: any = {
    isActive: true,
    unitPrice: new Prisma.Decimal('10.10'),
    optionValues: { Color: 'Blue' },
    trackInventory: true,
    stockQuantity: 20,
    product: {
      isActive: true,
      name: 'Database Product',
      basePrice: new Prisma.Decimal('30'),
    },
  };
  let conversationExists = true,
    failSave = false;
  const match = (row: any, where: any): boolean => {
    for (const key of [
      'id',
      'businessId',
      'conversationId',
      'senderType',
      'messageType',
      'replyToMessageId',
    ]) {
      if (
        where[key] !== undefined &&
        typeof where[key] !== 'object' &&
        row[key] !== where[key]
      )
        return false;
    }
    if (
      where.OR &&
      !where.OR.some(
        (term: any) =>
          (term.createdAt?.gt && row.createdAt > term.createdAt.gt) ||
          (term.id?.gt &&
            row.createdAt.getTime() === term.createdAt.getTime() &&
            row.id > term.id.gt) ||
          (term.id?.not &&
            row.createdAt.getTime() === term.createdAt.getTime() &&
            row.id !== term.id.not),
      )
    )
      return false;
    return true;
  };
  const prisma: any = {
    $queryRaw: jest.fn(async () => {
      events.push('lock');
      return [{ id: conversationId }];
    }),
    conversation: {
      findFirst: jest.fn(async ({ where }) =>
        conversationExists &&
        where.businessId === businessId &&
        where.customerId === customerId &&
        where.id === conversationId
          ? { id: conversationId }
          : null,
      ),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    productVariant: {
      findFirst: jest.fn(async ({ where }) =>
        where.businessId === businessId &&
        where.productId === productId &&
        where.id === variantId
          ? structuredCloneVariant()
          : null,
      ),
    },
    message: {
      findFirst: jest.fn(
        async ({ where }) => rows.find((row) => match(row, where)) ?? null,
      ),
      findMany: jest.fn(async ({ where }) =>
        rows.filter(
          (row) =>
            row.senderType === 'AI' &&
            row.businessId === where.businessId &&
            row.conversationId === where.conversationId &&
            row.customerId === where.conversation.customerId,
        ),
      ),
      create: jest.fn(async ({ data }) => {
        if (failSave) throw new Error('Synthetic persistence failure');
        events.push('reply');
        const row = {
          id: uuid(500 + rows.length),
          ...data,
          customerId,
          // The simulated sender finishes before the next synthetic customer turn.
          status: 'SENT',
          createdAt: new Date(
            rows
              .find((source) => source.id === data.replyToMessageId)
              .createdAt.getTime() + 1000,
          ),
          aiMeta: data.aiMeta,
        };
        rows.push(row);
        return row;
      }),
    },
    order: {
      findFirst: jest.fn(
        async ({ where }) =>
          orders.find(
            (order) =>
              order.businessId === where.businessId &&
              order.conversationId === where.conversationId &&
              (where.customerId === undefined ||
                order.customerId === where.customerId) &&
              (where.OR
                ? where.OR.some(
                    (q: any) =>
                      (q.checkoutSnapshot !== undefined &&
                        q.checkoutSnapshot === order.checkoutSnapshot) ||
                      (q.sourceMessageId !== undefined &&
                        q.sourceMessageId === order.sourceMessageId),
                  )
                : where.checkoutSnapshot !== undefined
                  ? order.checkoutSnapshot === where.checkoutSnapshot
                  : typeof where.sourceMessageId === 'object'
                    ? where.sourceMessageId.in.includes(order.sourceMessageId)
                    : order.sourceMessageId === where.sourceMessageId),
          ) ?? null,
      ),
      create: jest.fn(async ({ data }) => {
        events.push('order');
        const order = { id: uuid(900 + orders.length), ...data };
        orders.push(order);
        return order;
      }),
    },
    $transaction: jest.fn((callback) => {
      const next = tail.then(async () => {
        const oldRows = [...rows],
          oldOrders = [...orders];
        try {
          return await callback(prisma);
        } catch (error) {
          rows = oldRows;
          orders = oldOrders;
          throw error;
        }
      });
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    }),
  };
  function structuredCloneVariant() {
    return { ...variant, product: { ...variant.product } };
  }
  const messages = {
    createOutbound: jest.fn(async (data, tx) => {
      expect(tx).toBe(prisma);
      return tx.message.create({ data });
    }),
  };
  const checkout = new CustomerCheckoutService(prisma);
  const store = new ConversationsAiStore(
    prisma,
    messages as unknown as MessagesService,
    checkout,
  );
  const add = (m: AiMessage) =>
    rows.push({
      id: m.messageId,
      businessId: m.businessId,
      customerId: m.customerId,
      conversationId: m.conversationId,
      senderType: 'CUSTOMER',
      messageType: 'TEXT',
      content: m.message,
      createdAt: new Date(m.createdAt),
    });
  const draft = async (input = proposal(), m = turn(1, 'Prepare my order')) => {
    add(m);
    const saved = await store.saveReply(m, response({ orderDraft: input }));
    return saved.orderDraft!;
  };
  return {
    prisma,
    messages,
    checkout,
    store,
    add,
    draft,
    variant,
    orders: () => orders,
    rows: () => rows,
    events: () => events,
    removeConversation: () => {
      conversationExists = false;
    },
    failSaving: () => {
      failSave = true;
    },
  };
}

describe('Customer checkout response validation', () => {
  it.each([
    'تمام',
    'أيوه',
    'نعم',
    'نعم أكد الطلب',
    'ماشي يلا ابعت',
    'توكلنا على الله',
    ' YES! ',
  ])('accepts the shared explicit confirmation %s', (text) => {
    expect(isCustomerCheckoutConfirmation(text)).toBe(true);
  });
  it.each([
    'تمام بس غير اللون',
    'yes but remove one',
    'لا مش موافق',
    'do not confirm',
  ])('does not treat mixed/negative text as confirmation: %s', (text) => {
    expect(isCustomerCheckoutConfirmation(text)).toBe(false);
  });
  it('preserves the original four-field response', () =>
    expect(response()).toEqual({
      intent: 'PURCHASE_INTENT',
      reply: 'AI must not decide success',
      requiresReview: false,
      orderCandidate: null,
    }));
  it('accepts optional nullable checkout fields and valid drafts', () => {
    expect(
      response({ orderDraft: null, confirmedOrder: null }).orderDraft,
    ).toBeNull();
    expect(response({ orderDraft: proposal() }).orderDraft).toEqual(proposal());
  });
  it.each([
    { revision: 0 },
    { revision: 1.1 },
    { confirmationSnapshot: 'forged' },
    { stage: 'ORDERED' },
    { items: [{ ...proposal().items[0], quantity: 101 }] },
    { items: [{ ...proposal().items[0], quantity: 1.5 }] },
    { items: [proposal().items[0], proposal().items[0]] },
    { items: [{ ...proposal().items[0], variantId: 'invalid' }] },
    { total: '1.00' },
  ])('rejects malformed draft %j', (patch) =>
    expect(() =>
      response({ orderDraft: { ...proposal(), ...patch } }),
    ).toThrow(),
  );
  it('rejects malformed phone/address/extra price in confirmations', () => {
    const input = confirmed({
      ...proposal(),
      confirmationSnapshot: '0'.repeat(64),
    });
    expect(parseConfirmedOrder(input)).not.toBeNull();
    expect(
      parseConfirmedOrder({ ...input, customerPhone: 'invalid' }),
    ).toBeNull();
    expect(parseConfirmedOrder({ ...input, shippingAddress: 'X' })).toBeNull();
    expect(
      parseConfirmedOrder({
        ...input,
        items: [{ ...input.items[0], unitPrice: '0.01' }],
      }),
    ).toBeNull();
    expect(parseOrderDraft({ ...proposal(), customerName: '' })).toBeNull();
  });
});

describe('Backend-authoritative customer checkout with isolated persistence', () => {
  it('does not recreate a checkout consumed by an owner from an earlier message of the same draft', async () => {
    const f = fixture();
    await f.draft();
    const draft = await f.draft(
      { ...proposal(), revision: 2, notes: 'Updated customer notes' },
      turn(2, 'Change notes'),
    );
    f.orders().push({
      id: uuid(999),
      businessId,
      customerId,
      conversationId,
      sourceMessageId: turn(1).messageId,
    });
    const m = turn(3);
    f.add(m);
    expect(
      await f.checkout.confirmOrder(m, {
        draftRevision: 2,
        ...confirmed(draft),
      }),
    ).toEqual({ created: false, code: 'STALE_CONFIRMATION' });
    expect(f.prisma.order.create).not.toHaveBeenCalled();
  });
  it('uses the product fallback price, accepts free items and ignores stock when tracking is disabled', async () => {
    const f = fixture();
    f.variant.unitPrice = null;
    f.variant.product.basePrice = new Prisma.Decimal('0');
    f.variant.trackInventory = false;
    f.variant.stockQuantity = null;
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    expect(
      await f.checkout.confirmOrder(m, {
        draftRevision: 1,
        ...confirmed(draft),
      }),
    ).toMatchObject({ created: true, total: '0.00' });
    expect(f.variant.stockQuantity).toBeNull();
  });
  it('returns the current lifecycle status on a replay without resetting or duplicating the order', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    const args = { draftRevision: 1, ...confirmed(draft) };
    await f.checkout.confirmOrder(m, args);
    f.orders()[0].status = 'COMPLETED';
    expect(await f.checkout.confirmOrder(m, args)).toMatchObject({
      created: true,
      status: 'COMPLETED',
    });
    const saved = await f.store.saveReply(
      m,
      response({ confirmedOrder: confirmed(draft) }),
    );
    expect(saved.reply).toContain('مكتمل');
    expect(saved.reply).not.toContain('للمراجعة');
    expect(f.orders()).toHaveLength(1);
  });
  it.each(['PENDING', 'FAILED'])(
    'does not confirm a %s summary',
    async (status) => {
      const f = fixture();
      const draft = await f.draft();
      f.rows().find((row) => row.senderType === 'AI').status = status;
      const m = turn(2);
      f.add(m);
      expect(
        await f.checkout.confirmOrder(m, {
          draftRevision: 1,
          ...confirmed(draft),
        }),
      ).toEqual({ created: false, code: 'CONFIRMATION_REQUIRED' });
      expect(f.orders()).toHaveLength(0);
    },
  );
  it('rejects a customer yes predating the persisted summary and hides that summary from its history', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    f.rows().find((row) => row.senderType === 'AI').createdAt = new Date(
      m.createdAt,
    );
    expect(
      await f.checkout.confirmOrder(m, {
        draftRevision: 1,
        ...confirmed(draft),
      }),
    ).toEqual({ created: false, code: 'STALE_CONFIRMATION' });
    expect(await f.checkout.historyDraft(m)).toBeNull();
  });
  it('does not accept ambiguous simultaneous customer messages as confirmation', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    f.add({ ...m, messageId: uuid(999), message: 'Actually change my order' });
    expect(
      await f.checkout.confirmOrder(m, {
        draftRevision: 1,
        ...confirmed(draft),
      }),
    ).toEqual({ created: false, code: 'STALE_CONFIRMATION' });
  });
  it('can discard a draft even after its product becomes unavailable', async () => {
    const f = fixture();
    await f.draft();
    f.variant.isActive = false;
    const cancelled = await f.draft(
      { ...proposal(), revision: 2, stage: 'CANCELLED' },
      turn(2, 'Cancel the draft'),
    );
    expect(cancelled).toMatchObject({
      stage: 'CANCELLED',
      items: [],
      confirmationSnapshot: null,
    });
    expect(f.orders()).toHaveLength(0);
  });
  it('acknowledges a tool-created order from a matching confirmed draft without a second create', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    await f.checkout.confirmOrder(m, { draftRevision: 1, ...confirmed(draft) });
    const result = await f.store.saveReply(
      m,
      response({ orderDraft: { ...draft, stage: 'CONFIRMED' } }),
    );
    expect(result.orderDraft?.stage).toBe('CONFIRMED');
    expect(result.reply).toContain(f.orders()[0].id);
    expect(f.prisma.order.create).toHaveBeenCalledTimes(1);
    expect(() => validateAiResponse(result)).not.toThrow();
  });
  it('does not create an order from a confirmed-stage flag alone', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    const result = await f.store.saveReply(
      m,
      response({ orderDraft: { ...draft, stage: 'CONFIRMED' } }),
    );
    expect(result.orderDraft?.stage).not.toBe('CONFIRMED');
    expect(f.orders()).toHaveLength(0);
  });
  it('canonicalizes labels/prices, persists metadata and builds a real confirmation summary', async () => {
    const f = fixture();
    const draft = await f.draft();
    expect(draft.items[0]).toMatchObject({
      unitPrice: '10.10',
      productName: 'Database Product',
      variantLabel: 'Blue',
    });
    expect(draft.confirmationSnapshot).toMatch(/^[a-f0-9]{64}$/);
    const saved = f.rows().find((row) => row.senderType === 'AI');
    expect(saved.aiMeta.orderDraft).toEqual(draft);
    expect(saved.content).toContain('30.30 EGP');
    expect(saved.content).not.toContain('Invented');
    expect(f.orders()).toHaveLength(0);
    expect(f.events()[0]).toBe('lock');
  });
  it('recovers the highest valid revision independently of history pagination', async () => {
    const f = fixture();
    await f.draft();
    const newer = await f.draft(
      { ...proposal(), revision: 2, notes: 'New notes' },
      turn(2, 'Change notes'),
    );
    expect(await f.checkout.historyDraft(turn(3))).toEqual(newer);
    // An invalid hash with an artificially higher revision is never authoritative.
    const row = f.rows().find((row) => row.senderType === 'AI');
    row.aiMeta.orderDraft = { ...row.aiMeta.orderDraft, revision: 999 };
    expect((await f.checkout.historyDraft(turn(3)))?.revision).toBe(2);
    expect((await f.checkout.historyDraft(turn(2)))?.revision).not.toBe(2);
  });
  it('never exposes another business/customer/conversation draft', async () => {
    const f = fixture();
    await f.draft();
    for (const key of ['businessId', 'customerId', 'conversationId']) {
      expect(
        await f.checkout.historyDraft({ ...turn(2), [key]: uuid(99) }),
      ).toBeNull();
    }
  });
  it('creates a pending order with exact DB prices, contact snapshots and no inventory writes', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    const result = await f.checkout.confirmOrder(m, {
      draftRevision: 1,
      ...confirmed(draft),
    });
    expect(result).toMatchObject({
      created: true,
      status: 'PENDING_APPROVAL',
      total: '30.30',
    });
    expect(f.orders()).toHaveLength(1);
    const order = f.orders()[0];
    expect(order).toMatchObject({
      businessId,
      customerId,
      conversationId,
      shippingAddress: draft.shippingAddress,
      customerName: draft.customerName,
      customerPhone: draft.customerPhone,
    });
    expect(order.items.create[0]).toMatchObject({
      isCustomPrice: false,
      productName: 'Database Product',
      selectedOptions: { Color: 'Blue' },
    });
    expect(order.items.create[0].unitPrice.toFixed(2)).toBe('10.10');
    expect(f.variant.stockQuantity).toBe(20);
    expect(f.prisma.conversation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: conversationId, businessId, customerId },
      }),
    );
    expect((await f.checkout.historyDraft(turn(3)))?.stage).toBe('CONFIRMED');
  });
  it('retries and duplicate confirmation messages return the same order', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    const args = { draftRevision: 1, ...confirmed(draft) };
    const first = await f.checkout.confirmOrder(m, args);
    expect(await f.checkout.confirmOrder(m, args)).toEqual(first);
    const duplicate = turn(3);
    f.add(duplicate);
    expect(await f.checkout.confirmOrder(duplicate, args)).toEqual(first);
    expect(f.orders()).toHaveLength(1);
    expect(f.prisma.order.create).toHaveBeenCalledTimes(1);
  });
  it('serializes concurrent confirmations under the scoped conversation lock', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    const args = { draftRevision: 1, ...confirmed(draft) };
    const [a, b] = await Promise.all([
      f.checkout.confirmOrder(m, args),
      f.checkout.confirmOrder(m, args),
    ]);
    expect(a).toEqual(b);
    expect(f.orders()).toHaveLength(1);
    const call = f.prisma.$queryRaw.mock.calls[0];
    expect(call[0].join('')).toContain('FOR UPDATE');
    expect(call.slice(1)).toEqual([conversationId, businessId]);
  });
  it.each(['OUT_OF_STOCK', 'PRICE_CHANGED', 'ORDER_ITEM_UNAVAILABLE'])(
    'rejects %s with no order and never persists a confirmed draft',
    async (code) => {
      const f = fixture();
      const draft = await f.draft();
      const m = turn(2);
      f.add(m);
      if (code === 'OUT_OF_STOCK') f.variant.stockQuantity = 1;
      if (code === 'PRICE_CHANGED')
        f.variant.unitPrice = new Prisma.Decimal('11.00');
      if (code === 'ORDER_ITEM_UNAVAILABLE') f.variant.isActive = false;
      expect(
        await f.checkout.confirmOrder(m, {
          draftRevision: 1,
          ...confirmed(draft),
        }),
      ).toEqual({ created: false, code });
      const result = await f.store.saveReply(
        m,
        response({ confirmedOrder: confirmed(draft), reply: 'تم إنشاء الطلب' }),
      );
      expect(result.orderDraft?.stage).toBe('COLLECTING');
      expect(result.orderDraft?.confirmationSnapshot).toBeNull();
      expect(result.reply).toContain('لم يتم إنشاء الطلب');
      expect(f.orders()).toHaveLength(0);
    },
  );
  it('persists order and backend success reply atomically, and replays the same saved result', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    const input = response({
      intent: 'CONFIRMED_ORDER',
      confirmedOrder: confirmed(draft),
    });
    const saved = await f.store.saveReply(m, input);
    expect(saved.orderDraft?.stage).toBe('CONFIRMED');
    expect(saved.reply).toContain(f.orders()[0].id);
    expect(saved.reply).toContain('للمراجعة');
    expect(f.events().slice(-2)).toEqual(['order', 'reply']);
    expect(await f.store.saveReply(m, input)).toEqual(saved);
    expect(f.orders()).toHaveLength(1);
  });
  it('rolls back the order if saving its reply fails', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    f.failSaving();
    await expect(
      f.store.saveReply(m, response({ confirmedOrder: confirmed(draft) })),
    ).rejects.toThrow('Synthetic persistence failure');
    expect(f.orders()).toHaveLength(0);
    expect((await f.checkout.historyDraft(turn(3)))?.stage).toBe('CONFIRMING');
  });
  it('rejects old revisions, changed payloads, forged snapshots and missing customer confirmation', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2, 'What colors are available?');
    f.add(m);
    const args = { draftRevision: 1, ...confirmed(draft) };
    expect(await f.checkout.confirmOrder(m, args)).toEqual({
      created: false,
      code: 'CONFIRMATION_REQUIRED',
    });
    for (const patch of [
      { draftRevision: 2 },
      { notes: 'changed' },
      { confirmationSnapshot: '0'.repeat(64) },
    ]) {
      expect(await f.checkout.confirmOrder(m, { ...args, ...patch })).toEqual({
        created: false,
        code: 'STALE_CONFIRMATION',
      });
    }
    expect(f.orders()).toHaveLength(0);
  });
  it('rejects a confirmation superseded by a newer customer message', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    f.add(turn(3, 'Cancel'));
    expect(
      await f.checkout.confirmOrder(m, {
        draftRevision: 1,
        ...confirmed(draft),
      }),
    ).toEqual({ created: false, code: 'STALE_CONFIRMATION' });
  });
  it('requires a valid scoped conversation/source and leaves persistence untouched on denial', async () => {
    const f = fixture();
    const draft = await f.draft();
    const m = turn(2);
    f.add(m);
    f.removeConversation();
    await expect(
      f.checkout.confirmOrder(m, { draftRevision: 1, ...confirmed(draft) }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(f.orders()).toHaveLength(0);
    expect(f.prisma.order.create).not.toHaveBeenCalled();
  });
  it('rejects cross-business product selections and inactive or insufficiently stocked variants during drafting', async () => {
    const f = fixture();
    const draft = proposal();
    draft.items[0].productId = uuid(99);
    const result = await f.draft(draft);
    expect(result).toBeUndefined();
    expect(
      f.rows().find((row) => row.senderType === 'AI').aiMeta.checkoutResult
        .code,
    ).toBe('ORDER_ITEM_UNAVAILABLE');
    expect(f.orders()).toHaveLength(0);
  });
  it('keeps the ordinary owner-review response path intact', async () => {
    const messages = {
      createAiReply: jest.fn(async (data) => ({
        content: data.content,
        aiMeta: data.aiMeta,
      })),
    };
    const checkout = { saveReply: jest.fn() };
    const store = new ConversationsAiStore(
      {} as PrismaService,
      messages as unknown as MessagesService,
      checkout as unknown as CustomerCheckoutService,
    );
    expect(await store.saveReply(turn(1), response())).toEqual(response());
    expect(messages.createAiReply).toHaveBeenCalledTimes(1);
    expect(checkout.saveReply).not.toHaveBeenCalled();
  });
});

it('compiles the real AI module graph and injects checkout into the exported conversation adapter', async () => {
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      AiModule,
    ],
  })
    .overrideProvider(PrismaService)
    .useValue({})
    .compile();
  const checkout = module.get(CustomerCheckoutService);
  const store = module.get(AiConversationStore);
  const spy = jest
    .spyOn(checkout, 'confirmOrder')
    .mockResolvedValue({ created: false, code: 'INVALID_ORDER' });
  expect(await store.confirmCustomerOrder(turn(1), {})).toEqual({
    created: false,
    code: 'INVALID_ORDER',
  });
  expect(spy).toHaveBeenCalledWith(turn(1), {});
  await module.close();
});
