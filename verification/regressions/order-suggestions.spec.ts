import {
  parseOrderCandidate,
  validateAiResponse,
} from '../../src/ai/ai-response';
import { ConversationsAiStore } from '../../src/conversations/conversations-ai.store';
import { PrismaService } from '../../src/prisma/prisma.service';
import { MessagesService } from '../../src/messages/messages.service';
import { CustomerCheckoutService } from '../../src/conversations/customer-checkout.service';
const productId = '11111111-1111-4111-8111-111111111111';
const variantId = '22222222-2222-4222-8222-222222222222';
const item = { productId, variantId, quantity: 3 };
const response = {
  intent: 'PURCHASE_INTENT',
  reply: 'Synthetic valid reply',
  requiresReview: false,
  orderCandidate: null,
};
describe('Read-only AI order suggestion contract', () => {
  it('preserves older AI responses', () =>
    expect(validateAiResponse(response)).toEqual(response));
  it.each([
    { items: [item] },
    { items: [] },
    { items: [], abandoned: true },
    {
      items: [item],
      discountRequest: 'Customer requested a discount; unapproved',
    },
  ])(
    'accepts complete snapshots and explicit clear/abandon (%j)',
    (candidate) => {
      expect(
        validateAiResponse({ ...response, orderCandidate: candidate })
          .orderCandidate,
      ).toEqual(candidate);
    },
  );
  it.each([
    { items: [{ productId, quantity: 3 }] },
    { items: [{ productId, variantId }] },
    { items: [{ ...item, quantity: 0 }] },
    { items: [{ ...item, quantity: 1.5 }] },
    { items: [{ ...item, quantity: 101 }] },
    { items: [{ ...item, quantity: '3' }] },
    { items: [{ ...item, variantId: 'invalid' }] },
    { items: [item, item] },
    { items: [item], total: '1.00' },
    { items: [{ ...item, unitPrice: '1.00' }] },
    { items: [item], abandoned: true },
    { sourceMessageId: productId },
  ])(
    'ignores malformed suggestions while preserving the otherwise valid reply (%j)',
    (candidate) => {
      expect(parseOrderCandidate(candidate)).toBeNull();
      expect(
        validateAiResponse({ ...response, orderCandidate: candidate }),
      ).toMatchObject({
        reply: response.reply,
        orderCandidate: null,
        requiresReview: true,
      });
    },
  );
  it('persists suggestion metadata on the unique AI reply and returns the first saved snapshot', async () => {
    const candidate = { items: [item] };
    const messages = {
      createAiReply: jest.fn(async (input) => ({
        content: input.content,
        aiMeta: input.aiMeta,
      })),
    };
    const store = new ConversationsAiStore(
      {} as PrismaService,
      messages as unknown as MessagesService,
      {} as CustomerCheckoutService,
    );
    const message = {
      businessId: productId,
      customerId: productId,
      conversationId: productId,
      messageId: variantId,
      message: 'Synthetic',
      createdAt: new Date().toISOString(),
      senderType: 'CUSTOMER' as const,
      messageType: 'TEXT' as const,
    };
    const result = await store.saveReply(
      message,
      validateAiResponse({ ...response, orderCandidate: candidate }),
    );
    expect(result.orderCandidate).toEqual(candidate);
    expect(
      messages.createAiReply.mock.calls[0][0].aiMeta.orderCandidate,
    ).toEqual(candidate);
    messages.createAiReply.mockResolvedValueOnce({
      content: 'First reply',
      aiMeta: {
        intent: 'PURCHASE_INTENT',
        requiresReview: false,
        orderCandidate: candidate,
      },
    });
    expect(
      (await store.saveReply(message, validateAiResponse(response)))
        .orderCandidate,
    ).toEqual(candidate);
  });
});
