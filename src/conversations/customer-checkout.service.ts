import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AiMessage } from '../ai/ai-conversation.store';
import { AiResponse, identifier, object } from '../ai/ai-response';
import {
  CheckoutResult,
  ConfirmedOrder,
  OrderDraft,
  parseConfirmedOrder,
  parseOrderDraft,
  isCustomerCheckoutConfirmation,
} from '../ai/checkout-contract';
import { denied } from '../ai/ai-security';
import { Prisma } from '../generated/prisma/client';
import { MessagesService } from '../messages/messages.service';
import { PrismaService } from '../prisma/prisma.service';

type Context = Pick<
  AiMessage,
  'businessId' | 'customerId' | 'conversationId' | 'messageId' | 'createdAt'
> & { originMessageId?: string };
type State = {
  draft: OrderDraft;
  context: Context;
  savedAt: Date;
  status: string;
  sourceMessageIds: string[];
};
class CheckoutFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
function fail(code: string): never {
  throw new CheckoutFailure(code);
}
const selection = (items: ConfirmedOrder['items']) =>
  items.map(({ productId, variantId, quantity }) => ({
    productId,
    variantId,
    quantity,
  }));
const payload = (draft: OrderDraft | ConfirmedOrder) => ({
  items: selection(draft.items),
  customerName: draft.customerName,
  customerPhone: draft.customerPhone,
  shippingAddress: draft.shippingAddress,
  notes: draft.notes,
});
const isBefore = (a: Context, b: Context) => a.createdAt < b.createdAt;

/** Customer checkout remains inside the existing signed AI / message-persistence boundary.
 * Conversation locking serializes draft updates, owner creation and confirmation.
 * No inventory writes occur here: the existing owner approval takes stock.
 */
@Injectable()
export class CustomerCheckoutService {
  constructor(private readonly prisma: PrismaService) {}

  private snapshot(context: Context, draft: OrderDraft) {
    return createHash('sha256')
      .update(
        JSON.stringify({
          businessId: context.businessId,
          customerId: context.customerId,
          conversationId: context.conversationId,
          revision: draft.revision,
          ...payload(draft),
          prices: draft.items.map((item) => item.unitPrice),
        }),
      )
      .digest('hex');
  }

  private async latest(
    db: Prisma.TransactionClient,
    message: AiMessage,
    before = false,
  ): Promise<State | null> {
    const rows = await db.message.findMany({
      where: {
        businessId: message.businessId,
        conversationId: message.conversationId,
        conversation: { customerId: message.customerId },
        senderType: 'AI',
        aiMeta: { path: ['checkoutContext'], not: Prisma.AnyNull },
      },
      select: {
        aiMeta: true,
        replyToMessageId: true,
        createdAt: true,
        status: true,
      },
    });
    const states: State[] = [];
    for (const row of rows) {
      const meta = row.aiMeta;
      if (!object(meta) || !object(meta.checkoutContext)) continue;
      const draft = parseOrderDraft(meta.orderDraft);
      const context = meta.checkoutContext as unknown as Context;
      if (
        !draft ||
        context.businessId !== message.businessId ||
        context.customerId !== message.customerId ||
        context.conversationId !== message.conversationId ||
        context.messageId !== row.replyToMessageId ||
        (context.originMessageId !== undefined &&
          !identifier(context.originMessageId)) ||
        typeof context.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(context.createdAt)) ||
        context.createdAt !== new Date(context.createdAt).toISOString() ||
        !(row.createdAt instanceof Date) ||
        (['CONFIRMING', 'CONFIRMED'].includes(draft.stage) &&
          !draft.confirmationSnapshot) ||
        (before &&
          (!isBefore(context, message) ||
            row.createdAt >= new Date(message.createdAt))) ||
        (draft.confirmationSnapshot !== null &&
          draft.confirmationSnapshot !== this.snapshot(context, draft))
      )
        continue;
      states.push({
        draft,
        context,
        savedAt: row.createdAt,
        status: row.status,
        sourceMessageIds: [context.messageId],
      });
    }
    states.sort(
      (a, b) =>
        b.draft.revision - a.draft.revision ||
        (isBefore(a.context, b.context) ? 1 : -1),
    );
    const latest = states[0] ?? null;
    if (latest) {
      const origin = latest.context.originMessageId ?? latest.context.messageId;
      latest.sourceMessageIds = [
        ...new Set(
          states
            .filter(
              (state) =>
                (state.context.originMessageId ?? state.context.messageId) ===
                origin,
            )
            .map((state) => state.context.messageId),
        ),
      ];
    }
    return latest;
  }

  async historyDraft(message: AiMessage): Promise<OrderDraft | null> {
    const state = await this.latest(this.prisma, message, true);
    if (!state) return null;
    if (state.draft.confirmationSnapshot) {
      const order = await this.prisma.order.findFirst({
        where: {
          businessId: message.businessId,
          customerId: message.customerId,
          conversationId: message.conversationId,
          checkoutSnapshot: state.draft.confirmationSnapshot,
          createdAt: { lt: new Date(message.createdAt) },
        },
        select: { sourceMessageId: true },
      });
      if (order) {
        const source = await this.prisma.message.findFirst({
          where: {
            id: order.sourceMessageId,
            businessId: message.businessId,
            conversationId: message.conversationId,
            senderType: 'CUSTOMER',
          },
          select: { createdAt: true },
        });
        if (
          source &&
          isBefore(
            {
              ...message,
              messageId: order.sourceMessageId,
              createdAt: source.createdAt.toISOString(),
            },
            message,
          )
        )
          return { ...state.draft, stage: 'CONFIRMED' };
      }
    }
    return state.draft;
  }

  private async lock(tx: Prisma.TransactionClient, message: AiMessage) {
    await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id"=${message.conversationId}::uuid AND "businessId"=${message.businessId}::uuid FOR UPDATE`;
    const conversation = await tx.conversation.findFirst({
      where: {
        id: message.conversationId,
        businessId: message.businessId,
        customerId: message.customerId,
        aiEnabled: true,
        status: 'OPEN',
      },
      select: { id: true },
    });
    const source = await tx.message.findFirst({
      where: {
        id: message.messageId,
        businessId: message.businessId,
        conversationId: message.conversationId,
        senderType: 'CUSTOMER',
        messageType: 'TEXT',
      },
      select: { content: true, createdAt: true },
    });
    if (
      !conversation ||
      !source ||
      source.content !== message.message ||
      source.createdAt.toISOString() !== message.createdAt
    )
      throw denied();
  }

  private async catalog(
    tx: Prisma.TransactionClient,
    message: AiMessage,
    input: OrderDraft['items'],
  ) {
    const resolved = new Map<string, OrderDraft['items'][number]>();
    const options = new Map<string, Prisma.InputJsonObject>();
    for (const item of [...input].sort(
      (a, b) =>
        a.productId.localeCompare(b.productId) ||
        a.variantId.localeCompare(b.variantId),
    )) {
      // This is a pending request, not a reservation. Fresh catalog/stock reads
      // do not take product locks in the reverse order of owner approval, which
      // locks products before updating the conversation. Approval checks again.
      const variant = await tx.productVariant.findFirst({
        where: {
          id: item.variantId,
          productId: item.productId,
          businessId: message.businessId,
        },
        select: {
          isActive: true,
          unitPrice: true,
          optionValues: true,
          trackInventory: true,
          stockQuantity: true,
          product: { select: { name: true, isActive: true, basePrice: true } },
        },
      });
      if (!variant || !variant.isActive || !variant.product.isActive)
        fail('ORDER_ITEM_UNAVAILABLE');
      const price = variant.unitPrice ?? variant.product.basePrice;
      if (price === null) fail('ORDER_ITEM_UNAVAILABLE');
      if (
        variant.trackInventory &&
        (variant.stockQuantity === null ||
          variant.stockQuantity < item.quantity)
      )
        fail('OUT_OF_STOCK');
      resolved.set(item.variantId, {
        ...item,
        productName: variant.product.name,
        variantLabel: Object.values(
          (variant.optionValues ?? {}) as Record<string, string>,
        ).join(' / '),
        unitPrice: new Prisma.Decimal(price!).toFixed(2),
      });
      options.set(
        item.variantId,
        (variant.optionValues ?? {}) as Prisma.InputJsonObject,
      );
    }
    const items = input.map((item) => resolved.get(item.variantId)!);
    const total = items.reduce(
      (sum, item) =>
        sum.add(new Prisma.Decimal(item.unitPrice).mul(item.quantity)),
      new Prisma.Decimal(0),
    );
    if (!total.isFinite() || total.isNegative() || total.gt('9999999999.99'))
      fail('INVALID_ORDER');
    return { items, total, options };
  }

  private async canonical(
    tx: Prisma.TransactionClient,
    message: AiMessage,
    input: OrderDraft,
    previous: State | null,
  ): Promise<OrderDraft> {
    if (previous && !isBefore(previous.context, message))
      fail('STALE_CONFIRMATION');
    if (input.revision !== (previous?.draft.revision ?? 0) + 1)
      fail('STALE_CONFIRMATION');
    if (input.stage === 'CANCELLED')
      return { ...input, items: [], confirmationSnapshot: null };
    const { items } = await this.catalog(tx, message, input.items);
    const draft: OrderDraft = {
      ...input,
      items,
      confirmationSnapshot: null,
      stage: input.stage === 'CONFIRMED' ? 'CONFIRMING' : input.stage,
    };
    if (draft.stage === 'CONFIRMING') {
      const test = parseConfirmedOrder({
        ...payload(draft),
        confirmationSnapshot: '0'.repeat(64),
      });
      if (!test) fail('INVALID_CUSTOMER_DETAILS');
      draft.confirmationSnapshot = this.snapshot(message, draft);
    }
    if (!parseOrderDraft(draft)) fail('INVALID_ORDER');
    return draft;
  }

  private async confirm(
    tx: Prisma.TransactionClient,
    message: AiMessage,
    confirmed: ConfirmedOrder,
    revision: number,
    previous: State | null,
    allowCreate = true,
  ): Promise<CheckoutResult> {
    // Match a persisted backend-priced snapshot, never an AI-generated hash/price.
    if (
      !previous ||
      previous.draft.revision !== revision ||
      previous.draft.confirmationSnapshot !== confirmed.confirmationSnapshot ||
      JSON.stringify(payload(previous.draft)) !==
        JSON.stringify(payload(confirmed))
    )
      fail('STALE_CONFIRMATION');
    const existing = await tx.order.findFirst({
      where: {
        businessId: message.businessId,
        customerId: message.customerId,
        conversationId: message.conversationId,
        OR: [
          { checkoutSnapshot: confirmed.confirmationSnapshot },
          { sourceMessageId: message.messageId },
        ],
      },
      select: { id: true, status: true, total: true, checkoutSnapshot: true },
    });
    if (existing) {
      if (existing.checkoutSnapshot !== confirmed.confirmationSnapshot)
        fail('STALE_CONFIRMATION');
      return {
        created: true,
        orderId: existing.id,
        status: existing.status,
        total: existing.total.toFixed(2),
      };
    }
    if (!allowCreate) fail('CONFIRMATION_REQUIRED');
    if (
      previous.draft.stage !== 'CONFIRMING' ||
      !isBefore(previous.context, message) ||
      previous.savedAt >= new Date(message.createdAt)
    )
      fail('STALE_CONFIRMATION');
    if (!['SENT', 'DELIVERED', 'READ'].includes(previous.status))
      fail('CONFIRMATION_REQUIRED');
    // An unambiguous customer confirmation is required independently of AI flags.
    if (!isCustomerCheckoutConfirmation(message.message))
      fail('CONFIRMATION_REQUIRED');
    const newer = await tx.message.findFirst({
      where: {
        businessId: message.businessId,
        conversationId: message.conversationId,
        senderType: 'CUSTOMER',
        OR: [
          { createdAt: { gt: new Date(message.createdAt) } },
          {
            createdAt: new Date(message.createdAt),
            id: { not: message.messageId },
          },
        ],
      },
      select: { id: true },
    });
    if (newer) fail('STALE_CONFIRMATION');
    // Owner-created orders also consume the conversation's purchase watermark.
    const consumed = await tx.order.findFirst({
      where: {
        businessId: message.businessId,
        conversationId: message.conversationId,
        sourceMessageId: { in: previous.sourceMessageIds },
      },
      select: { id: true },
    });
    if (consumed) fail('STALE_CONFIRMATION');
    const { items, total, options } = await this.catalog(
      tx,
      message,
      previous.draft.items,
    );
    if (
      items.some(
        (item, index) =>
          item.unitPrice !== previous.draft.items[index].unitPrice,
      )
    )
      fail('PRICE_CHANGED');
    const order = await tx.order.create({
      data: {
        businessId: message.businessId,
        customerId: message.customerId,
        conversationId: message.conversationId,
        sourceMessageId: message.messageId,
        checkoutSnapshot: confirmed.confirmationSnapshot,
        customerName: confirmed.customerName,
        customerPhone: confirmed.customerPhone,
        shippingAddress: confirmed.shippingAddress,
        notes: confirmed.notes,
        subtotal: total,
        total,
        status: 'PENDING_APPROVAL',
        items: {
          create: items.map((item, index) => ({
            position: index + 1,
            productId: item.productId,
            variantId: item.variantId,
            productName: item.productName,
            selectedOptions: options.get(item.variantId)!,
            quantity: item.quantity,
            unitPrice: new Prisma.Decimal(item.unitPrice),
            catalogUnitPrice: new Prisma.Decimal(item.unitPrice),
            isCustomPrice: false,
            lineTotal: new Prisma.Decimal(item.unitPrice).mul(item.quantity),
          })),
        },
      },
      select: { id: true, status: true, total: true },
    });
    await tx.conversation.updateMany({
      where: {
        id: message.conversationId,
        businessId: message.businessId,
        customerId: message.customerId,
      },
      data: {
        orderSuggestion: Prisma.JsonNull,
        purchaseMessageId: null,
        purchaseIntentAt: null,
        purchaseRevision: { increment: 1 },
        purchaseUpdatedAt: new Date(message.createdAt),
        purchaseUpdateMessageId: message.messageId,
      },
    });
    return {
      created: true,
      orderId: order.id,
      status: order.status,
      total: order.total.toFixed(2),
    };
  }

  async confirmOrder(
    message: AiMessage,
    args: Record<string, unknown>,
  ): Promise<CheckoutResult> {
    const { draftRevision, ...input } = args;
    const confirmed = parseConfirmedOrder(input);
    if (
      !confirmed ||
      !Number.isSafeInteger(draftRevision) ||
      Number(draftRevision) < 1
    )
      return { created: false, code: 'INVALID_ORDER' };
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lock(tx, message);
        return this.confirm(
          tx,
          message,
          confirmed,
          Number(draftRevision),
          await this.latest(tx, message),
        );
      });
    } catch (error) {
      if (error instanceof CheckoutFailure)
        return { created: false, code: error.code };
      throw error;
    }
  }

  async saveReply(
    message: AiMessage,
    response: AiResponse,
    messages: MessagesService,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, message);
      const saved = await tx.message.findFirst({
        where: {
          businessId: message.businessId,
          conversationId: message.conversationId,
          replyToMessageId: message.messageId,
          senderType: 'AI',
        },
      });
      if (saved) return saved;
      const previous = await this.latest(tx, message);
      let draft: OrderDraft | null = null;
      let result: CheckoutResult | null = null;
      let content: string;
      try {
        if (
          response.confirmedOrder ||
          response.orderDraft?.stage === 'CONFIRMED'
        ) {
          const confirmation =
            response.confirmedOrder ??
            parseConfirmedOrder({
              ...payload(response.orderDraft!),
              confirmationSnapshot: response.orderDraft!.confirmationSnapshot,
            });
          if (!confirmation) fail('STALE_CONFIRMATION');
          result = await this.confirm(
            tx,
            message,
            confirmation,
            response.orderDraft?.revision ?? previous?.draft.revision ?? 0,
            previous,
            !!response.confirmedOrder,
          );
          draft = { ...previous!.draft, stage: 'CONFIRMED' };
          content =
            result.created && result.status === 'PENDING_APPROVAL'
              ? `تم تسجيل طلبك للمراجعة من صاحب المحل. رقم الطلب: ${result.orderId}`
              : `طلبك مسجل بالفعل. رقم الطلب: ${result.created ? result.orderId : ''}. الحالة: ${result.created ? ({ IN_PROGRESS: 'قيد التنفيذ', COMPLETED: 'مكتمل', CANCELLED: 'ملغي' } as Record<string, string>)[result.status] : ''}`;
        } else {
          draft = await this.canonical(
            tx,
            message,
            response.orderDraft!,
            previous,
          );
          content =
            draft.stage === 'CONFIRMING'
              ? `${draft.items.map((item) => `${item.productName} (${item.variantLabel}) × ${item.quantity} — ${item.unitPrice} EGP`).join('\n')}\nالإجمالي: ${draft.items.reduce((sum, item) => sum.add(new Prisma.Decimal(item.unitPrice).mul(item.quantity)), new Prisma.Decimal(0)).toFixed(2)} EGP\nالاسم: ${draft.customerName}\nالهاتف: ${draft.customerPhone}\nالعنوان: ${draft.shippingAddress}\nملاحظات: ${draft.notes ?? 'لا يوجد'}\nهل تؤكد الطلب؟`
              : draft.stage === 'CANCELLED'
                ? 'تم إلغاء مسودة الطلب.'
                : 'من فضلك أكمل بيانات طلبك والاسم ورقم الهاتف وعنوان الشحن.';
        }
      } catch (error) {
        if (!(error instanceof CheckoutFailure)) throw error;
        result = { created: false, code: error.code };
        // The old confirmation is invalidated durably; never persist CONFIRMED on failure.
        if (
          previous &&
          isBefore(previous.context, message) &&
          previous.draft.stage !== 'CONFIRMED' &&
          error.code !== 'STALE_CONFIRMATION'
        ) {
          draft = {
            ...previous.draft,
            stage: 'COLLECTING',
            revision: previous.draft.revision + 1,
            confirmationSnapshot: null,
          };
        }
        content =
          'لم يتم إنشاء الطلب. من فضلك راجع المنتجات والأسعار والمخزون وبيانات الشحن ثم أكد الطلب من جديد.';
      }
      if (Array.from(content).length > 4096) {
        draft = draft
          ? { ...draft, stage: 'COLLECTING', confirmationSnapshot: null }
          : null;
        content =
          'تفاصيل الطلب أطول من رسالة التأكيد. من فضلك قلل عدد المنتجات أو طول البيانات ثم راجع الطلب من جديد.';
        result = { created: false, code: 'SUMMARY_TOO_LONG' };
      }
      const meta = {
        intent:
          response.intent === 'CONFIRMED_ORDER'
            ? 'PURCHASE_INTENT'
            : response.intent,
        source: 'ai',
        requiresReview: response.requiresReview,
        orderCandidate: response.orderCandidate,
        ...(draft
          ? {
              orderDraft: draft,
              checkoutContext: {
                businessId: message.businessId,
                customerId: message.customerId,
                conversationId: message.conversationId,
                messageId: message.messageId,
                createdAt: message.createdAt,
                originMessageId:
                  previous &&
                  ['COLLECTING', 'CONFIRMING'].includes(previous.draft.stage)
                    ? (previous.context.originMessageId ??
                      previous.context.messageId)
                    : message.messageId,
              },
            }
          : {}),
        ...(result ? { checkoutResult: result } : {}),
      };
      return messages.createOutbound(
        {
          businessId: message.businessId,
          conversationId: message.conversationId,
          replyToMessageId: message.messageId,
          senderType: 'AI',
          content,
          aiMeta: meta as unknown as Prisma.InputJsonValue,
        },
        tx,
      );
    });
  }
}
