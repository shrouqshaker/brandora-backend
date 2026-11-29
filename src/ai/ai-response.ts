import { isUUID } from 'class-validator';
import {
  ConfirmedOrder,
  OrderDraft,
  parseConfirmedOrder,
  parseOrderDraft,
} from './checkout-contract';

export interface AiResponse {
  intent: 'INQUIRY' | 'PURCHASE_INTENT' | 'CONFIRMED_ORDER' | 'OTHER';
  reply: string;
  requiresReview: boolean;
  orderCandidate: OrderCandidate | null;
  orderDraft?: OrderDraft | null;
  confirmedOrder?: ConfirmedOrder | null;
}

export interface OrderCandidate {
  items: { productId: string; variantId: string; quantity: number }[];
  abandoned?: boolean;
  discountRequest?: string;
}

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' && isUUID(value) && value === value.toLowerCase()
  );
}

// Suggestions are data for owner review, never commands or actual orders.
export function parseOrderCandidate(value: unknown): OrderCandidate | null {
  if (
    !object(value) ||
    Object.keys(value).some(
      (k) => !['items', 'abandoned', 'discountRequest'].includes(k),
    ) ||
    !Array.isArray(value.items) ||
    value.items.length > 50 ||
    (value.abandoned !== undefined && typeof value.abandoned !== 'boolean') ||
    (value.discountRequest !== undefined &&
      (typeof value.discountRequest !== 'string' ||
        value.discountRequest.length > 500)) ||
    (value.abandoned === true && value.items.length !== 0)
  )
    return null;
  const seen = new Set<string>();
  for (const item of value.items) {
    if (
      !object(item) ||
      Object.keys(item).sort().join(',') !== 'productId,quantity,variantId' ||
      !identifier(item.productId) ||
      !identifier(item.variantId) ||
      typeof item.quantity !== 'number' ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 100 ||
      seen.has(item.variantId)
    )
      return null;
    seen.add(item.variantId);
  }
  return value as unknown as OrderCandidate;
}
export function validateAiResponse(value: unknown): AiResponse {
  if (
    !object(value) ||
    !['intent', 'orderCandidate', 'reply', 'requiresReview'].every(
      (key) => key in value,
    ) ||
    Object.keys(value).some(
      (key) =>
        ![
          'intent',
          'orderCandidate',
          'reply',
          'requiresReview',
          'orderDraft',
          'confirmedOrder',
        ].includes(key),
    ) ||
    typeof value.intent !== 'string' ||
    ![
      'INQUIRY',
      'PURCHASE_INTENT',
      'OTHER',
      ...(value.confirmedOrder ? ['CONFIRMED_ORDER'] : []),
    ].includes(value.intent) ||
    typeof value.reply !== 'string' ||
    !value.reply.trim() ||
    Array.from(value.reply).length > 20000 ||
    typeof value.requiresReview !== 'boolean'
  )
    throw new Error('Invalid AI response');
  const candidate = parseOrderCandidate(value.orderCandidate);
  if (
    (value.orderDraft != null && !parseOrderDraft(value.orderDraft)) ||
    (value.confirmedOrder != null && !parseConfirmedOrder(value.confirmedOrder))
  )
    throw new Error('Invalid AI checkout response');
  return {
    ...value,
    orderCandidate: candidate,
    requiresReview:
      value.requiresReview ||
      (value.orderCandidate !== null && candidate === null),
  } as unknown as AiResponse;
}
