import { HttpStatus, Injectable } from '@nestjs/common';
import { AppHttpException } from '../common/errors/app-http.exception';
import { ErrorCode } from '../common/errors/error-code';
import { isUniqueViolation } from '../common/database/is-unique-violation';
import { createPagination } from '../common/pagination/pagination';
import { Prisma } from '../generated/prisma/client';
import { InventoryService } from '../inventory/inventory.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import { VariantsService } from '../variants/variants.service';
import { WhatsAppSenderService } from '../whatsapp/whatsapp-sender.service';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { EditOrderDto } from './dto/edit-order.dto';
import { CreateOrderDto, OrderItemDto } from './dto/create-order.dto';
import { ListOrdersDto } from './dto/list-orders.dto';
import {
  confirmationText,
  orderInclude,
  orderResponse,
  OrderView,
} from './order-presenter';

/** Did the customer get the WhatsApp message about the decision? PENDING = Meta was busy, it is tried again. */
export type CustomerNotification = 'SENT' | 'PENDING' | 'FAILED';

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly variants: VariantsService,
    private readonly inventory: InventoryService,
    private readonly sender: WhatsAppSenderService,
  ) {}

  /**
   * A PENDING_APPROVAL order from a customer message. Names and catalog prices are
   * read from the database; the owner may explicitly override a selling price.
   * Stock is checked (a warning), not taken: that happens on approve.
   */
  async create(
    businessId: string,
    userId: string,
    dto: CreateOrderDto,
  ): Promise<{ order: OrderView; created: boolean }> {
    const source = await this.prisma.message.findFirst({
      where: { id: dto.sourceMessageId, businessId, senderType: 'CUSTOMER' },
      select: {
        conversationId: true,
        createdAt: true,
        conversation: { select: { customerId: true } },
      },
    });
    if (!source)
      throw new AppHttpException(
        ErrorCode.MESSAGE_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Customer message not found in this business',
      );
    const existing = await this.findBySource(businessId, dto.sourceMessageId);
    if (existing) return { order: existing, created: false };
    const { lines, subtotal, lowStock } = await this.prepareItems(
      businessId,
      dto.items,
    );

    try {
      const order = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id"=${source.conversationId}::uuid AND "businessId"=${businessId}::uuid FOR UPDATE`;
        const order = await tx.order.create({
          data: {
            businessId,
            customerId: source.conversation.customerId,
            conversationId: source.conversationId,
            sourceMessageId: dto.sourceMessageId,
            subtotal,
            total: subtotal,
            notes: dto.notes ?? null,
            requiresReview: lowStock,
            reviewReason: lowStock ? 'LOW_STOCK' : null,
            createdByUserId: userId,
            items: { create: lines },
          },
          include: orderInclude,
        });
        const conversation = await tx.conversation.findFirst({
          where: { id: source.conversationId, businessId },
        });
        if (conversation) {
          const watermark = conversation.purchaseUpdatedAt;
          const newer =
            watermark &&
            (watermark > source.createdAt ||
              (watermark.getTime() === source.createdAt.getTime() &&
                (conversation.purchaseUpdateMessageId ?? '') >
                  dto.sourceMessageId));
          const suggestion = conversation.orderSuggestion as {
            sourceMessageId?: string;
          } | null;
          // Never consume a newer suggestion or purchase intent. Keep the watermark
          // even after clearing, so an old AI retry cannot resurrect this draft.
          const clearSuggestion =
            suggestion?.sourceMessageId === dto.sourceMessageId;
          const clearIntent =
            conversation.purchaseIntentAt &&
            (conversation.purchaseIntentAt < source.createdAt ||
              (conversation.purchaseIntentAt.getTime() ===
                source.createdAt.getTime() &&
                (conversation.purchaseMessageId ?? '') <= dto.sourceMessageId));
          await tx.conversation.updateMany({
            where: { id: source.conversationId, businessId },
            data: {
              ...(clearSuggestion ? { orderSuggestion: Prisma.JsonNull } : {}),
              ...(clearIntent
                ? { purchaseMessageId: null, purchaseIntentAt: null }
                : {}),
              ...(!newer
                ? {
                    purchaseUpdatedAt: source.createdAt,
                    purchaseUpdateMessageId: dto.sourceMessageId,
                  }
                : {}),
              purchaseRevision: { increment: 1 },
            },
          });
        }
        return order;
      });
      return { order: orderResponse(order), created: true };
    } catch (error: unknown) {
      // Two taps at the same moment: the first one won, return its order.
      if (!isUniqueViolation(error)) throw error;
      const first = await this.findBySource(businessId, dto.sourceMessageId);
      if (!first) throw error;
      return { order: first, created: false };
    }
  }

  private async prepareItems(
    businessId: string,
    items: OrderItemDto[],
    existing: {
      productId: string;
      variantId: string;
      isCustomPrice: boolean;
      unitPrice: Prisma.Decimal;
    }[] = [],
  ) {
    if (new Set(items.map((i) => i.variantId)).size !== items.length)
      throw new AppHttpException(
        ErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Each variant can appear only once in an order',
      );

    let subtotal = new Prisma.Decimal(0);
    let lowStock = false;
    const lines: Prisma.OrderItemCreateWithoutOrderInput[] = [];
    for (const [index, item] of items.entries()) {
      // ProductsService / VariantsService: 404 if not in THIS business.
      const product = await this.products.get(businessId, item.productId);
      const variant = await this.variants.get(
        businessId,
        item.productId,
        item.variantId,
      );
      if (
        !product.isActive ||
        !variant.isActive ||
        variant.effectivePrice === null
      )
        throw new AppHttpException(
          ErrorCode.ORDER_ITEM_UNAVAILABLE,
          HttpStatus.CONFLICT,
          'A product in the order is inactive or has no price',
        );
      if (
        variant.trackInventory &&
        (variant.stockQuantity ?? 0) < item.quantity
      )
        lowStock = true;
      const catalogUnitPrice = new Prisma.Decimal(variant.effectivePrice);
      const previous = existing.find(
        (line) =>
          line.variantId === item.variantId &&
          line.productId === item.productId,
      );
      const custom =
        item.customUnitPrice === undefined
          ? previous?.isCustomPrice
            ? previous.unitPrice.toFixed(2)
            : null
          : item.customUnitPrice;
      const isCustomPrice = custom !== null;
      const unitPrice =
        custom === null ? catalogUnitPrice : new Prisma.Decimal(custom);
      const lineTotal = unitPrice.mul(item.quantity);
      subtotal = subtotal.add(lineTotal);
      this.checkTotal(subtotal);
      lines.push({
        position: index + 1,
        productId: item.productId,
        variantId: item.variantId,
        productName: product.name,
        selectedOptions: variant.optionValues ?? {},
        unitPrice,
        catalogUnitPrice,
        isCustomPrice,
        quantity: item.quantity,
        lineTotal,
      });
    }

    return { lines, subtotal, lowStock };
  }

  private checkTotal(total: Prisma.Decimal) {
    if (!total.isFinite() || total.isNegative() || total.gt('9999999999.99'))
      throw new AppHttpException(
        ErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Order total exceeds the supported monetary range',
      );
  }

  async edit(
    businessId: string,
    orderId: string,
    dto: EditOrderDto,
  ): Promise<OrderView> {
    return this.prisma.$transaction(async (tx) => {
      // Acquire the same row lock as approval/rejection before reading or replacing lines.
      const moved = await tx.order.updateMany({
        where: {
          id: orderId,
          businessId,
          status: 'PENDING_APPROVAL',
          version: dto.expectedVersion,
        },
        data: { version: { increment: 1 } },
      });
      if (!moved.count) throw await this.whyNotPending(tx, businessId, orderId);
      const existing = await tx.orderItem.findMany({
        where: { businessId, orderId },
      });
      const { lines, subtotal, lowStock } = await this.prepareItems(
        businessId,
        dto.items,
        existing,
      );
      await tx.orderItem.deleteMany({ where: { businessId, orderId } });
      const order = await tx.order.update({
        where: { id: orderId },
        data: {
          subtotal,
          total: subtotal,
          requiresReview: lowStock,
          reviewReason: lowStock ? 'LOW_STOCK' : null,
          items: { create: lines },
        },
        include: orderInclude,
      });
      return orderResponse(order);
    });
  }

  async list(businessId: string, query: ListOrdersDto) {
    const where: Prisma.OrderWhereInput = {
      businessId,
      ...(query.status ? { status: query.status } : {}),
    };
    const totalCount = await this.prisma.order.count({ where });
    const rows =
      query.offset >= totalCount
        ? []
        : await this.prisma.order.findMany({
            where,
            include: orderInclude,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: query.limit,
            skip: query.offset,
          });
    return {
      pagination: createPagination(query, totalCount),
      items: rows.map(orderResponse),
    };
  }

  async getOne(businessId: string, orderId: string): Promise<OrderView> {
    // id + businessId: another business's order is simply "not found".
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, businessId },
      include: orderInclude,
    });
    if (!order) throw this.notFound();
    return orderResponse(order);
  }

  /**
   * PENDING_APPROVAL -> IN_PROGRESS and take the stock of every line, in ONE
   * transaction: all of it happens, or none of it (the order stays pending).
   * Each line is checked again against the database first: product and
   * variant still active in this business, today's price, enough stock.
   */
  async approve(
    businessId: string,
    orderId: string,
    userId: string,
    acceptCurrentPrices = false,
    expectedVersion = 0,
  ): Promise<OrderView & { customerNotification: CustomerNotification }> {
    const decision = await this.prisma.$transaction(async (tx) => {
      // Only a pending order can move. Two taps at once: one wins, one gets 409.
      const moved = await tx.order.updateMany({
        where: {
          id: orderId,
          businessId,
          status: 'PENDING_APPROVAL',
          version: expectedVersion,
        },
        data: {
          status: 'IN_PROGRESS',
          version: { increment: 1 },
          approvedAt: new Date(),
          approvedByUserId: userId,
        },
      });
      if (moved.count === 0)
        throw await this.whyNotPending(tx, businessId, orderId);
      // Lines by product, then variant: two approvals that share products
      // lock them in the same order, so they wait for each other, never deadlock.
      const items = await tx.orderItem.findMany({
        where: { businessId, orderId },
        orderBy: [{ productId: 'asc' }, { variantId: 'asc' }],
      });
      let total = new Prisma.Decimal(0);
      let repriced = false;
      for (const item of items) {
        const catalogPrice = await this.priceToday(tx, businessId, item);
        const price = item.isCustomPrice ? item.unitPrice : catalogPrice;
        if (!price.equals(item.unitPrice)) {
          if (!acceptCurrentPrices)
            throw new AppHttpException(
              ErrorCode.ORDER_PRICE_CHANGED,
              HttpStatus.CONFLICT,
              "A price changed since the order was made; approve with acceptCurrentPrices to use today's prices",
            );
          // Today's price becomes the order's snapshot.
          await tx.orderItem.update({
            where: { id: item.id },
            data: { unitPrice: price, lineTotal: price.mul(item.quantity) },
          });
          repriced = true;
        }
        total = total.add(price.mul(item.quantity));
        this.checkTotal(total);
        // InventoryService, inside OUR transaction. item.id makes it
        // idempotent: the same line is never taken twice. Not enough stock ->
        // 409 INVENTORY_INSUFFICIENT_STOCK and everything above is undone.
        await this.inventory.deductForOrder(
          tx,
          { businessId, productId: item.productId, id: item.variantId },
          item.quantity,
          item.id,
        );
      }
      if (repriced)
        await tx.order.update({
          where: { id: orderId },
          data: { subtotal: total, total },
        });
      const saved = await tx.order.findFirst({
        where: { id: orderId, businessId },
        include: orderInclude,
      });
      return this.queueDecision(tx, businessId, orderResponse(saved!));
    });
    return this.deliverDecision(businessId, decision);
  }

  /** PENDING_APPROVAL -> CANCELLED. Nothing was taken from stock yet. */
  async reject(
    businessId: string,
    orderId: string,
    reason?: string,
  ): Promise<OrderView & { customerNotification: CustomerNotification }> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({
        where: { id: orderId, businessId, status: 'PENDING_APPROVAL' },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelReason: reason ?? null,
          version: { increment: 1 },
        },
      });
      if (!moved.count) throw await this.whyNotPending(tx, businessId, orderId);
      const saved = await tx.order.findFirst({
        where: { id: orderId, businessId },
        include: orderInclude,
      });
      return this.queueDecision(tx, businessId, orderResponse(saved!));
    });
    return this.deliverDecision(businessId, decision);
  }

  complete(businessId: string, orderId: string, userId: string) {
    return this.finishApproved(businessId, orderId, userId);
  }

  async cancel(
    businessId: string,
    orderId: string,
    userId: string,
    dto: CancelOrderDto,
  ) {
    if (dto.confirmRestock !== true)
      throw new AppHttpException(
        ErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Explicit restock confirmation is required',
      );
    return this.finishApproved(businessId, orderId, userId, dto);
  }

  private async finishApproved(
    businessId: string,
    orderId: string,
    userId: string,
    cancellation?: CancelOrderDto,
  ) {
    const decision = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({
        where: { id: orderId, businessId, status: 'IN_PROGRESS' },
        data: cancellation
          ? {
              status: 'CANCELLED',
              cancelledAt: new Date(),
              cancelledByUserId: userId,
              cancelReason: cancellation.reason ?? null,
              version: { increment: 1 },
            }
          : {
              status: 'COMPLETED',
              completedAt: new Date(),
              completedByUserId: userId,
              version: { increment: 1 },
            },
      });
      if (!moved.count) {
        const found = await tx.order.findFirst({
          where: { id: orderId, businessId },
          select: { status: true },
        });
        if (!found) throw this.notFound();
        throw new AppHttpException(
          ErrorCode.ORDER_NOT_IN_PROGRESS,
          HttpStatus.CONFLICT,
          `The order is ${found.status}, not IN_PROGRESS`,
        );
      }
      if (cancellation) {
        const items = await tx.orderItem.findMany({
          where: { businessId, orderId },
          orderBy: [{ productId: 'asc' }, { variantId: 'asc' }],
        });
        for (const item of items)
          await this.inventory.restoreForOrder(
            tx,
            { businessId, productId: item.productId, id: item.variantId },
            item.quantity,
            item.id,
          );
      }
      const saved = await tx.order.findFirst({
        where: { id: orderId, businessId },
        include: orderInclude,
      });
      return this.queueDecision(tx, businessId, orderResponse(saved!));
    });
    return this.deliverDecision(businessId, decision);
  }

  private async queueDecision(
    tx: Prisma.TransactionClient,
    businessId: string,
    order: OrderView,
  ) {
    const message = await this.sender.enqueue(tx, {
      businessId,
      conversationId: order.conversationId,
      senderType: 'OWNER',
      content: confirmationText(order),
      aiMeta: {
        intent: 'ORDER_STATUS',
        orderId: order.id,
        orderStatus: order.status,
        source: 'backend',
      },
    });
    return { order, messageId: message.id };
  }

  private async deliverDecision(
    businessId: string,
    decision: { order: OrderView; messageId: string },
  ) {
    let customerNotification: CustomerNotification = 'PENDING';
    try {
      const message = await this.sender.deliver(businessId, decision.messageId);
      customerNotification =
        message.status === 'FAILED'
          ? 'FAILED'
          : ['SENT', 'DELIVERED', 'READ'].includes(message.status)
            ? 'SENT'
            : 'PENDING';
    } catch {
      // Already durably queued; the existing recovery worker can retry safely.
    }
    return { ...decision.order, customerNotification };
  }

  /**
   * The line's price right now, under the product row lock (the same lock,
   * in the same order, as InventoryService): nobody can change the price or
   * the stock until this transaction ends. 409 ORDER_ITEM_UNAVAILABLE when
   * the product or the variant is gone, switched off, or has no price.
   */
  private async priceToday(
    tx: Prisma.TransactionClient,
    businessId: string,
    item: { productId: string; variantId: string },
  ): Promise<Prisma.Decimal> {
    await tx.$queryRaw`
      SELECT "id" FROM "Product"
      WHERE "id"=${item.productId}::uuid AND "businessId"=${businessId}::uuid FOR UPDATE`;
    const variant = await tx.productVariant.findFirst({
      where: { id: item.variantId, productId: item.productId, businessId },
      select: {
        isActive: true,
        unitPrice: true,
        product: { select: { isActive: true, basePrice: true } },
      },
    });
    const price = variant?.unitPrice ?? variant?.product.basePrice ?? null;
    if (!variant?.isActive || !variant.product.isActive || price === null)
      throw new AppHttpException(
        ErrorCode.ORDER_ITEM_UNAVAILABLE,
        HttpStatus.CONFLICT,
        'A product in the order is inactive or has no price',
      );
    return new Prisma.Decimal(price);
  }

  /** 404 if it is not this business's order, 409 if it already moved on. */
  private async whyNotPending(
    db: Prisma.TransactionClient,
    businessId: string,
    orderId: string,
  ): Promise<AppHttpException> {
    const order = await db.order.findFirst({
      where: { id: orderId, businessId },
      select: { status: true },
    });
    if (!order) return this.notFound();
    if (order.status === 'PENDING_APPROVAL')
      return new AppHttpException(
        ErrorCode.ORDER_VERSION_CONFLICT,
        HttpStatus.CONFLICT,
        'The order changed; reload it and retry with its current version',
      );
    return new AppHttpException(
      ErrorCode.ORDER_NOT_PENDING,
      HttpStatus.CONFLICT,
      `The order is ${order.status}, not PENDING_APPROVAL`,
    );
  }

  private async findBySource(businessId: string, sourceMessageId: string) {
    const order = await this.prisma.order.findFirst({
      where: { businessId, sourceMessageId },
      include: orderInclude,
    });
    return order ? orderResponse(order) : null;
  }

  private notFound(): AppHttpException {
    return new AppHttpException(
      ErrorCode.ORDER_NOT_FOUND,
      HttpStatus.NOT_FOUND,
      'Order not found in this business',
    );
  }
}
