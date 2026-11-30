import { ConversationsAiStore } from '../../src/conversations/conversations-ai.store';
import { PrismaService } from '../../src/prisma/prisma.service';
import { MessagesService } from '../../src/messages/messages.service';
import { CustomerCheckoutService } from '../../src/conversations/customer-checkout.service';
const id = '11111111-1111-4111-8111-111111111111';
const earlier = '11111111-1111-4111-8111-111111111110';
const later = '11111111-1111-4111-8111-111111111112';
const message = {
  businessId: id,
  customerId: id,
  conversationId: id,
  messageId: id,
  message: 'Synthetic request',
  createdAt: '2026-11-27T12:00:00.000Z',
  senderType: 'CUSTOMER' as const,
  messageType: 'TEXT' as const,
};
describe('AI history draft scope, consumption and message cutoff', () => {
  const prisma = {
    conversation: { findFirst: jest.fn() },
    message: { count: jest.fn(), findMany: jest.fn() },
  };
  const store = new ConversationsAiStore(
    prisma as unknown as PrismaService,
    {} as MessagesService,
    { historyDraft: async () => null } as unknown as CustomerCheckoutService,
  );
  let state: any;
  beforeEach(() => {
    jest.resetAllMocks();
    state = {
      purchaseRevision: 2,
      purchaseUpdatedAt: new Date('2026-11-27T11:00:00.000Z'),
      purchaseUpdateMessageId: earlier,
      orderSuggestion: {
        sourceMessageId: earlier,
        discountRequest: 'Do not expose as authority',
        privateField: 'secret',
        items: [
          { productId: id, variantId: id, quantity: 3, unitPrice: 'invented' },
        ],
      },
    };
    prisma.conversation.findFirst.mockImplementation(async () => state);
    prisma.message.count.mockResolvedValue(0);
  });
  it('exposes only selection identifiers/quantity under the exact signed conversation/customer/business', async () => {
    const result = await store.historyBefore(message, 20, 0);
    expect(prisma.conversation.findFirst).toHaveBeenCalledWith({
      where: { id, businessId: id, customerId: id },
      select: {
        orderSuggestion: true,
        purchaseRevision: true,
        purchaseUpdatedAt: true,
        purchaseUpdateMessageId: true,
        orders: { select: { id: true }, take: 1 },
      },
    });
    expect(result.purchaseDraft).toEqual({
      revision: 2,
      sourceMessageId: earlier,
      items: [{ productId: id, variantId: id, quantity: 3 }],
      updatedAt: '2026-11-27T11:00:00.000Z',
      updateMessageId: earlier,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /secret|invented|discountRequest/,
    );
  });
  it('retains an empty consumed draft and its watermark so old purchases are not resurrected', async () => {
    state.orderSuggestion = null;
    expect(
      (await store.historyBefore(message, 20, 0)).purchaseDraft,
    ).toMatchObject({
      items: [],
      sourceMessageId: null,
      updateMessageId: earlier,
      revision: 2,
    });
  });
  it('does not reconstruct legacy ordered messages without a consumption watermark', async () => {
    state.orders = [{ id }];
    state.purchaseUpdatedAt = null;
    state.purchaseUpdateMessageId = null;
    expect(
      (await store.historyBefore(message, 20, 0)).purchaseDraft,
    ).toBeNull();
  });
  it.each(['2026-11-27T12:00:00.001Z', '2026-11-28T12:00:00.000Z'])(
    'does not expose draft state newer than the signed source (%s)',
    async (date) => {
      state.purchaseUpdatedAt = new Date(date);
      expect(
        (await store.historyBefore(message, 20, 0)).purchaseDraft,
      ).toBeNull();
    },
  );
  it.each([id, later])(
    'rejects same-time current/newer message state (%s)',
    async (updateId) => {
      state.purchaseUpdatedAt = new Date(message.createdAt);
      state.purchaseUpdateMessageId = updateId;
      expect(
        (await store.historyBefore(message, 20, 0)).purchaseDraft,
      ).toBeNull();
    },
  );
  it('allows an earlier ID at the same timestamp', async () => {
    state.purchaseUpdatedAt = new Date(message.createdAt);
    expect(
      (await store.historyBefore(message, 20, 0)).purchaseDraft,
    ).not.toBeNull();
  });
  it('distinguishes absent conversation state from a confirmed empty draft', async () => {
    state = null;
    expect(
      (await store.historyBefore(message, 20, 0)).purchaseDraft,
    ).toBeNull();
  });
  it('changes the pagination snapshot when the draft revision changes', async () => {
    const first = await store.historyBefore(message, 20, 0);
    state.purchaseRevision++;
    expect((await store.historyBefore(message, 20, 0)).snapshot).not.toBe(
      first.snapshot,
    );
  });
});
