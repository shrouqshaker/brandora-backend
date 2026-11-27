import { OrderCandidate, parseOrderCandidate } from '../ai/ai-response';
import { HttpStatus, Injectable } from '@nestjs/common';
import { AppHttpException } from '../common/errors/app-http.exception';
import { isUniqueViolation } from '../common/database/is-unique-violation';
import { ErrorCode } from '../common/errors/error-code';
import { normalizePhone } from '../common/phone/normalize-phone';
import { createPagination } from '../common/pagination/pagination';
import { PaginationQueryDto } from '../common/pagination/pagination-query.dto';
import {
  CustomersService,
  customerSelect,
} from '../customers/customers.service';
import {
  ConversationChannel,
  ConversationStatus,
  MessageType,
  Prisma,
} from '../generated/prisma/client';
import { MessagesService, messageSelect } from '../messages/messages.service';
import { WhatsAppSenderService } from '../whatsapp/whatsapp-sender.service';
import { PrismaService } from '../prisma/prisma.service';
import { ListConversationsDto } from './dto/list-conversations.dto';

export const conversationSelect = {
  id: true,
  businessId: true,
  customerId: true,
  channel: true,
  status: true,
  aiEnabled: true,
  handoffReason: true,
  handoffAt: true,
  lastMessageAt: true,
  lastCustomerMessageAt: true,
  purchaseMessageId: true,
  purchaseIntentAt: true,
  orderSuggestion: true,
  purchaseRevision: true,
  purchaseUpdatedAt: true,
  purchaseUpdateMessageId: true,
  createdAt: true,
  updatedAt: true,
  customer: { select: { id: true, phone: true, name: true } },
} satisfies Prisma.ConversationSelect;

export interface InboundMessageInput {
  businessId: string;
  phone: string;
  name?: string | null;
  /** WhatsApp messages[].id (wamid...). Makes the call idempotent. */
  externalMessageId?: string | null;
  content: string;
  messageType?: MessageType;
}

export interface IngestResult {
  /** true when this externalMessageId was already stored; nothing was written. */
  duplicate: boolean;
  customer: Prisma.CustomerGetPayload<{ select: typeof customerSelect }>;
  conversation: Prisma.ConversationGetPayload<{
    select: typeof conversationSelect;
  }>;
  message: Prisma.MessageGetPayload<{ select: typeof messageSelect }>;
}

const MAX_ATTEMPTS = 2;
/** WhatsApp lets a business write freely for 24 hours after the customer's last message. */
const CUSTOMER_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomersService,
    private readonly messages: MessagesService,
    private readonly sender: WhatsAppSenderService,
  ) {}

  /**
   * The single entry point for "a customer wrote to a business".
   * Called by the dev endpoint and by the WhatsApp webhook.
   * Safe to call twice with the same externalMessageId.
   */
  async ingestInboundMessage(
    input: InboundMessageInput,
  ): Promise<IngestResult> {
    const phone = normalizePhone(input.phone);
    if (!phone)
      throw new AppHttpException(
        ErrorCode.INVALID_PHONE_NUMBER,
        HttpStatus.BAD_REQUEST,
        'phone must be an international number with 8 to 15 digits, e.g. 201000000001',
      );
    const { businessId } = input;
    const externalMessageId = input.externalMessageId?.trim() || null;
    const name = input.name?.trim() || undefined;

    await this.requireBusiness(businessId);

    if (externalMessageId) {
      const existing = await this.findDuplicate(externalMessageId, businessId);
      if (existing) return existing;
    }

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const customer = await this.customers.findOrCreateByPhone(
            tx,
            businessId,
            phone,
            name,
          );
          const conversation = await tx.conversation.upsert({
            where: {
              businessId_customerId_channel: {
                businessId,
                customerId: customer.id,
                channel: ConversationChannel.WHATSAPP,
              },
            },
            create: {
              businessId,
              customerId: customer.id,
              channel: ConversationChannel.WHATSAPP,
            },
            // A new customer message reopens a closed conversation.
            update: { status: ConversationStatus.OPEN },
            select: { id: true },
          });
          // Also moves lastMessageAt / lastCustomerMessageAt forward.
          const message = await this.messages.createInbound(tx, {
            businessId,
            conversationId: conversation.id,
            externalMessageId,
            content: input.content,
            messageType: input.messageType ?? MessageType.TEXT,
          });
          const touched = await tx.conversation.findUniqueOrThrow({
            where: { id: conversation.id },
            select: conversationSelect,
          });
          return {
            duplicate: false,
            customer,
            conversation: touched,
            message,
          };
        });
      } catch (error: unknown) {
        if (!isUniqueViolation(error)) throw error;
        // Two requests raced (same wamid, or same new customer). Whoever lost
        // either finds the winner's message, or simply retries on top of it.
        if (externalMessageId) {
          const existing = await this.findDuplicate(
            externalMessageId,
            businessId,
          );
          if (existing) return existing;
        }
        if (attempt >= MAX_ATTEMPTS)
          throw new AppHttpException(
            ErrorCode.CONFLICT,
            HttpStatus.CONFLICT,
            'The message could not be stored because of a concurrent change; retry the request',
          );
      }
    }
  }

  async list(businessId: string, query: ListConversationsDto) {
    await this.requireBusiness(businessId);
    const where: Prisma.ConversationWhereInput = {
      businessId,
      ...(query.status ? { status: query.status } : {}),
    };
    const totalCount = await this.prisma.conversation.count({ where });
    const rows =
      query.offset >= totalCount
        ? []
        : await this.prisma.conversation.findMany({
            where,
            select: {
              ...conversationSelect,
              messages: {
                select: messageSelect,
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: 1,
              },
            },
            orderBy: [
              { lastMessageAt: { sort: 'desc', nulls: 'last' } },
              { id: 'desc' },
            ],
            take: query.limit,
            skip: query.offset,
          });
    const items = await Promise.all(
      rows.map(async ({ messages, ...conversation }) => ({
        ...conversation,
        orderSuggestion: await this.presentSuggestion(
          businessId,
          conversation.orderSuggestion,
          conversation.purchaseRevision,
        ),
        lastMessage: messages[0] ?? null,
      })),
    );
    return { pagination: createPagination(query, totalCount), items };
  }

  async getOne(businessId: string, conversationId: string) {
    // id + businessId together: another business's conversation is "not found".
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, businessId },
      select: conversationSelect,
    });
    if (!conversation) throw this.conversationNotFound();
    return {
      ...conversation,
      orderSuggestion: await this.presentSuggestion(
        businessId,
        conversation.orderSuggestion,
        conversation.purchaseRevision,
      ),
    };
  }

  async listMessages(
    businessId: string,
    conversationId: string,
    pagination: PaginationQueryDto,
  ) {
    await this.getOne(businessId, conversationId);
    return this.messages.listForConversation(
      businessId,
      conversationId,
      pagination,
    );
  }

  /**
   * The owner's switch in the app. Off = she answers herself (OWNER_TOOK_OVER).
   * Only changes a conversation that is not already in that state, so turning
   * it off twice keeps the first reason.
   */
  async setAiEnabled(
    businessId: string,
    conversationId: string,
    aiEnabled: boolean,
  ) {
    await this.prisma.conversation.updateMany({
      where: { id: conversationId, businessId, aiEnabled: !aiEnabled },
      data: aiEnabled
        ? { aiEnabled: true, handoffReason: null, handoffAt: null }
        : {
            aiEnabled: false,
            handoffReason: 'OWNER_TOOK_OVER',
            handoffAt: new Date(),
          },
    });
    return this.getOne(businessId, conversationId); // 404 if not this business's
  }

  /**
   * The AI steps back in this conversation. True only for the call that
   * actually switched it off, so the owner is notified once, not per message.
   */
  async startHandoff(
    businessId: string,
    conversationId: string,
    reason: string,
  ): Promise<boolean> {
    const changed = await this.prisma.conversation.updateMany({
      where: { id: conversationId, businessId, aiEnabled: true },
      data: { aiEnabled: false, handoffReason: reason, handoffAt: new Date() },
    });
    return changed.count === 1;
  }

  /**
   * The owner's alert "this customer wants to buy" (PURCHASE_INTENT). Only
   * a newer customer message replaces it, so a late run never brings back an
   * old one. True only when it changed: the owner is notified once.
   */
  async markPurchaseIntent(
    businessId: string,
    conversationId: string,
    messageId: string,
    at: Date,
    candidate?: OrderCandidate,
    purchaseIntent = true,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // Shared with owner consumption. A persistent watermark survives clears.
      await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id"=${conversationId}::uuid AND "businessId"=${businessId}::uuid FOR UPDATE`;
      const conversation = await tx.conversation.findFirst({
        where: { id: conversationId, businessId },
      });
      const source = await tx.message.findFirst({
        where: {
          id: messageId,
          businessId,
          conversationId,
          senderType: 'CUSTOMER',
        },
        select: { createdAt: true },
      });
      if (!conversation || !source) return false;
      at = source.createdAt;
      if (
        conversation.purchaseUpdatedAt &&
        (conversation.purchaseUpdatedAt > at ||
          (conversation.purchaseUpdatedAt.getTime() === at.getTime() &&
            (conversation.purchaseUpdateMessageId ?? '') >= messageId))
      )
        return false;
      if (
        await tx.order.findFirst({
          where: { businessId, sourceMessageId: messageId },
          select: { id: true },
        })
      )
        return false;
      const parsed =
        candidate === undefined ? null : parseOrderCandidate(candidate);
      let suggestion:
        Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined;
      if (parsed) {
        if (parsed.items.length === 0) suggestion = Prisma.JsonNull;
        else if (await this.resolveSuggestion(tx, businessId, parsed, true))
          suggestion = {
            ...parsed,
            sourceMessageId: messageId,
          } as unknown as Prisma.InputJsonValue;
      }
      const abandoned = parsed?.abandoned === true;
      const isIntent =
        purchaseIntent || (!!parsed?.items.length && suggestion !== undefined);
      await tx.conversation.updateMany({
        where: { id: conversationId, businessId },
        data: {
          purchaseUpdatedAt: at,
          purchaseUpdateMessageId: messageId,
          purchaseRevision: { increment: 1 },
          ...(suggestion !== undefined ? { orderSuggestion: suggestion } : {}),
          ...(abandoned
            ? { purchaseMessageId: null, purchaseIntentAt: null }
            : isIntent
              ? { purchaseMessageId: messageId, purchaseIntentAt: at }
              : {}),
        },
      });
      return !abandoned && isIntent;
    });
  }

  private async presentSuggestion(
    businessId: string,
    stored: Prisma.JsonValue | undefined,
    revision: number,
  ) {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored))
      return null;
    const { sourceMessageId, ...candidate } = stored;
    const parsed = parseOrderCandidate(candidate);
    if (!parsed || !parsed.items.length || typeof sourceMessageId !== 'string')
      return null;
    const details = await this.resolveSuggestion(
      this.prisma,
      businessId,
      parsed,
      false,
    );
    return details
      ? {
          sourceMessageId,
          revision,
          discountRequest: parsed.discountRequest ?? null,
          discountApproved: false,
          ...details,
        }
      : null;
  }

  private async resolveSuggestion(
    db: Prisma.TransactionClient,
    businessId: string,
    candidate: OrderCandidate,
    strict: boolean,
  ) {
    const variants = await db.productVariant.findMany({
      where: {
        businessId,
        OR: candidate.items.map((item) => ({
          id: item.variantId,
          productId: item.productId,
        })),
      },
      select: {
        id: true,
        productId: true,
        isActive: true,
        unitPrice: true,
        optionValues: true,
        trackInventory: true,
        stockQuantity: true,
        product: { select: { name: true, basePrice: true, isActive: true } },
      },
    });
    const items = [];
    let total = new Prisma.Decimal(0),
      estimable = true;
    for (const requested of candidate.items) {
      const variant = variants.find(
        (v) =>
          v.id === requested.variantId && v.productId === requested.productId,
      );
      if (!variant) return null; // Missing/foreign resources are never exposed.
      const price = variant.unitPrice ?? variant.product.basePrice;
      const available =
        variant.isActive && variant.product.isActive && price !== null;
      if (strict && !available) return null;
      const warnings = !available
        ? ['ITEM_UNAVAILABLE']
        : variant.trackInventory &&
            (variant.stockQuantity ?? 0) < requested.quantity
          ? ['LOW_STOCK']
          : [];
      if (price === null) estimable = false;
      else total = total.add(price.mul(requested.quantity));
      items.push({
        ...requested,
        productName: variant.product.name,
        selectedOptions: variant.optionValues,
        catalogUnitPrice: price?.toFixed(2) ?? null,
        trackInventory: variant.trackInventory,
        stockQuantity: variant.stockQuantity,
        available,
        warnings,
      });
    }
    if (total.gt('9999999999.99')) return null;
    return {
      items,
      estimatedTotal: estimable ? total.toFixed(2) : null,
      currency: 'EGP',
    };
  }

  /**
   * The owner writes to the customer from the app. The AI steps back first
   * (OWNER_TOOK_OVER), so two voices never answer the same customer.
   */
  async ownerReply(
    businessId: string,
    conversationId: string,
    content: string,
  ) {
    const conversation = await this.getOne(businessId, conversationId);
    const last = conversation.lastCustomerMessageAt;
    if (!last || Date.now() - last.getTime() > CUSTOMER_WINDOW_MS)
      throw new AppHttpException(
        ErrorCode.WHATSAPP_WINDOW_CLOSED,
        HttpStatus.CONFLICT,
        'More than 24 hours since the customer last wrote; WhatsApp only allows templates now',
      );
    await this.startHandoff(businessId, conversationId, 'OWNER_TOOK_OVER');
    return this.sender.send({
      businessId,
      conversationId,
      senderType: 'OWNER',
      content,
    });
  }

  private async findDuplicate(
    externalMessageId: string,
    businessId: string,
  ): Promise<IngestResult | null> {
    const found = await this.prisma.message.findUnique({
      where: { externalMessageId },
      select: {
        ...messageSelect,
        conversation: { select: conversationSelect },
      },
    });
    if (!found) return null;
    const { conversation, ...message } = found;
    if (conversation.businessId !== businessId)
      throw new AppHttpException(
        ErrorCode.EXTERNAL_MESSAGE_ID_CONFLICT,
        HttpStatus.CONFLICT,
        'externalMessageId already belongs to another business',
      );
    const customer = await this.prisma.customer.findUniqueOrThrow({
      where: { id: conversation.customerId },
      select: customerSelect,
    });
    return { duplicate: true, customer, conversation, message };
  }

  private async requireBusiness(businessId: string): Promise<void> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business)
      throw new AppHttpException(
        ErrorCode.BUSINESS_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Business not found',
      );
  }

  private conversationNotFound(): AppHttpException {
    return new AppHttpException(
      ErrorCode.CONVERSATION_NOT_FOUND,
      HttpStatus.NOT_FOUND,
      'Conversation not found in this business',
    );
  }
}
