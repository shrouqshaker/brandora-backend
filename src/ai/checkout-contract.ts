import { isUUID } from 'class-validator';

export const CUSTOMER_CONFIRMATION_PHRASES = [
  'نعم',
  'ايوه',
  'أيوه',
  'اكد',
  'أكد',
  'تأكيد',
  'موافق',
  'تمام',
  'confirm',
  'yes',
  'نعم أكد الطلب',
  'نعم اكد الطلب',
  'yeah',
  'yep',
  'ok',
  'okay',
  'confirmed',
  'approve',
  'اه',
  'آه',
  'اكدي',
  'أكدي',
  'اتفقنا',
  'ماشي يلا ابعت',
  'توكلنا على الله',
  'توكلنا علي الله',
  'زي الفل ابعت',
] as const;

export function isCustomerCheckoutConfirmation(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!،؟?]/g, '')
    .trim();
  return (CUSTOMER_CONFIRMATION_PHRASES as readonly string[]).includes(
    normalized,
  );
}

export interface CheckoutItem {
  productId: string;
  variantId: string;
  quantity: number;
}
export interface OrderDraft {
  stage: 'COLLECTING' | 'CONFIRMING' | 'CONFIRMED' | 'CANCELLED';
  items: (CheckoutItem & {
    productName: string;
    variantLabel: string;
    unitPrice: string;
  })[];
  customerName: string | null;
  customerPhone: string | null;
  shippingAddress: string | null;
  notes: string | null;
  revision: number;
  confirmationSnapshot: string | null;
}
export interface ConfirmedOrder {
  items: CheckoutItem[];
  customerName: string;
  customerPhone: string;
  shippingAddress: string;
  notes: string | null;
  confirmationSnapshot: string;
}
export type CheckoutResult =
  | { created: true; orderId: string; status: string; total: string }
  | { created: false; code: string };

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number, nullable = false) =>
  (nullable && v === null) ||
  (typeof v === 'string' && v.length <= max && !!v.trim());
const keys = (v: Record<string, unknown>, names: string[]) =>
  Object.keys(v).length === names.length && names.every((k) => k in v);
const details = ['customerName', 'customerPhone', 'shippingAddress', 'notes'];
export function validCheckoutItems(value: unknown, labels = false): boolean {
  if (!Array.isArray(value) || value.length > 50) return false;
  const seen = new Set<string>();
  return value.every((item) => {
    if (
      !record(item) ||
      !keys(item, [
        'productId',
        'variantId',
        'quantity',
        ...(labels ? ['productName', 'variantLabel', 'unitPrice'] : []),
      ]) ||
      ![item.productId, item.variantId].every(
        (id) => typeof id === 'string' && isUUID(id) && id === id.toLowerCase(),
      ) ||
      !Number.isInteger(item.quantity) ||
      Number(item.quantity) < 1 ||
      Number(item.quantity) > 100 ||
      seen.has(String(item.variantId)) ||
      (labels &&
        (!text(item.productName, 200) ||
          typeof item.variantLabel !== 'string' ||
          item.variantLabel.length > 2000 ||
          typeof item.unitPrice !== 'string' ||
          !/^\d{1,10}\.\d{2}$/.test(item.unitPrice)))
    )
      return false;
    seen.add(String(item.variantId));
    return true;
  });
}
export function parseOrderDraft(value: unknown): OrderDraft | null {
  if (
    !record(value) ||
    !keys(value, [
      'stage',
      'items',
      ...details,
      'revision',
      'confirmationSnapshot',
    ]) ||
    !['COLLECTING', 'CONFIRMING', 'CONFIRMED', 'CANCELLED'].includes(
      String(value.stage),
    ) ||
    !validCheckoutItems(value.items, true) ||
    !text(value.customerName, 200, true) ||
    !text(value.customerPhone, 20, true) ||
    !text(value.shippingAddress, 1000, true) ||
    !text(value.notes, 500, true) ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 1 ||
    !(
      value.confirmationSnapshot === null ||
      (typeof value.confirmationSnapshot === 'string' &&
        /^[a-f0-9]{64}$/.test(value.confirmationSnapshot))
    )
  )
    return null;
  return value as unknown as OrderDraft;
}
export function parseConfirmedOrder(value: unknown): ConfirmedOrder | null {
  if (
    !record(value) ||
    !keys(value, ['items', ...details, 'confirmationSnapshot']) ||
    !validCheckoutItems(value.items) ||
    !(value.items as unknown[]).length ||
    !text(value.customerName, 200) ||
    typeof value.customerPhone !== 'string' ||
    !/^[1-9]\d{7,14}$/.test(value.customerPhone) ||
    !text(value.shippingAddress, 1000) ||
    String(value.shippingAddress).trim().length < 10 ||
    !text(value.notes, 500, true) ||
    typeof value.confirmationSnapshot !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.confirmationSnapshot)
  )
    return null;
  return value as unknown as ConfirmedOrder;
}
