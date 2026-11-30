# Orders API

**Orders extension:** implemented locally; migration and deployment are not performed by this task. Owner token required on every
route (`@AuthScope('params')`); another owner's business or order is 404.

## Why the owner creates the order (for now)

The AI service remains read-only. The Backend now accepts validated suggested
items in orderCandidate; older null responses remain compatible. External AI
extraction is a separate integration. See the [complete client contract](orders-lifecycle-and-suggestions.md).
The owner still creates every actual order:

```text
customer writes -> AI answers (intent PURCHASE_INTENT -> owner is notified,
                   the chat shows purchaseMessageId; no order, no stock taken)
 -> owner opens the chat and makes the order from that customer message
    (the alert is cleared)
 -> PENDING_APPROVAL -> approve (checked again, stock is taken) or reject
 -> customer is told on WhatsApp
```

Only authenticated current business owners can create, edit, approve or reject orders.
AI remains read-only; this phase adds no AI tools or write permissions.

## Lifecycle

| Status             | Meaning                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| `PENDING_APPROVAL` | Made; stock not taken yet                                                  |
| `IN_PROGRESS`      | Approved; stock taken in the same transaction (InventoryService)           |
| `COMPLETED`        | Delivered; terminal, stock unchanged                                       |
| `CANCELLED`        | Rejected pending order, or confirmed cancellation after approval; terminal |

`requiresReview` + `reviewReason` (`LOW_STOCK`) are warnings, not statuses.

## Routes

| Method | Path                                                    | Body                                        |
| ------ | ------------------------------------------------------- | ------------------------------------------- |
| POST   | `/businesses/:businessId/orders`                        | `{ sourceMessageId, items[], notes? }`      |
| GET    | `/businesses/:businessId/orders?status=&limit=&offset=` | –                                           |
| GET    | `/businesses/:businessId/orders/:orderId`               | –                                           |
| PATCH  | `/businesses/:businessId/orders/:orderId`               | `{ expectedVersion, items[] }`              |
| POST   | `/businesses/:businessId/orders/:orderId/approve`       | `{ "acceptCurrentPrices"? }` (boolean)      |
| POST   | `/businesses/:businessId/orders/:orderId/complete`      | No body; IN_PROGRESS only                   |
| POST   | `/businesses/:businessId/orders/:orderId/cancel`        | `{confirmRestock:true, reason?}`            |
| POST   | `/businesses/:businessId/orders/:orderId/reject`        | `{ "reason"? }` (max 500, sent to customer) |

Create body: `sourceMessageId` is a CUSTOMER message of this business; `items`
1-50 lines of `{ productId, variantId, quantity 1-100, customUnitPrice? }`, each variant once.
Names, options and catalog prices are copied from the database (snapshot).
Each item may additionally supply `customUnitPrice` as a nonnegative decimal
string with at most ten integer digits and two fractional digits. JSON numbers,
exponents, negative values and excess precision are rejected. Zero is allowed.
Totals must fit `DECIMAL(12,2)`; arithmetic uses Prisma Decimal. **201** =
made now, **200** = this message already has an order (the same order is
returned, so a double tap is safe).

```json
{
  "id": "6f1c…",
  "status": "PENDING_APPROVAL",
  "currency": "EGP",
  "subtotal": "500.00",
  "total": "500.00",
  "requiresReview": false,
  "reviewReason": null,
  "customer": { "id": "…", "phone": "201000000001", "name": "Mona" },
  "items": [
    {
      "productName": "تيشيرت كحلي",
      "selectedOptions": {},
      "unitPrice": "250.00",
      "quantity": 2,
      "lineTotal": "500.00"
    }
  ]
}
```

Approve checks every line again inside its transaction, under the product
lock: the product and variant are still active in this business, today's price
(`unitPrice ?? basePrice`) equals the order's price, and the stock is enough.
A changed price answers `409 ORDER_PRICE_CHANGED` and nothing changes; the app
shows the new price and sends `{ "acceptCurrentPrices": true }` to approve at
today's prices (they become the order's snapshot and its new total). Stock is
taken in the same transaction, once per line (the line id is the inventory
reference); two approvals at once, or two orders for the last unit, never
take more than there is.

Approve and reject answer the order plus `customerNotification`: `SENT`,
`PENDING` (Meta was busy; it is tried again within about 3 minutes) or `FAILED`
(Meta refused, for example after the 24-hour window). The decision is never
undone because of the message.

Errors: `400 VALIDATION_ERROR`, `404 MESSAGE_NOT_FOUND`, `404 PRODUCT_NOT_FOUND`,
`404 VARIANT_NOT_FOUND`, `404 ORDER_NOT_FOUND`, `409 ORDER_ITEM_UNAVAILABLE`,
`409 ORDER_NOT_PENDING`, `409 ORDER_NOT_IN_PROGRESS`, `409 ORDER_PRICE_CHANGED`,
`409 INVENTORY_INSUFFICIENT_STOCK` (approve: nothing changes, the order stays
pending), `409 INVENTORY_INACTIVE`.

## Edit pending orders and price semantics

`PATCH /businesses/:businessId/orders/:orderId` accepts the complete final list:

```json
{
  "expectedVersion": 0,
  "items": [
    {
      "productId": "44444444-4444-4444-8444-444444444444",
      "variantId": "55555555-5555-4555-8555-555555555555",
      "quantity": 2,
      "customUnitPrice": "90.50"
    }
  ]
}
```

- On creation, omitted or null `customUnitPrice` uses the effective catalog price.
- On edit, omission preserves an existing custom selling price for that same
  product/variant. New lines and ordinary-price lines use today's catalog price.
- Explicit null removes an override and uses today's effective catalog price.
- A decimal string sets an explicit override, even when equal to the catalog price.
- Omitted lines are removed; only `expectedVersion` and `items` are accepted. Customer,
  conversation, source message and notes remain unchanged.
- Response: the existing order shape plus `version`; each item adds
  `catalogUnitPrice` and `isCustomPrice`, while `unitPrice` remains the actual
  selling price. All monetary fields remain two-decimal strings.
- Catalog snapshots are captured on creation/edit and retained through approval;
  only ordinary selling prices are repriced when explicitly confirmed.

Only `PENDING_APPROVAL` is editable. `expectedVersion` is required on edits and
must equal the returned version. Each successful edit/approval increments it.
Stale writes return `409 ORDER_VERSION_CONFLICT`; moved orders retain
`409 ORDER_NOT_PENDING`. Cross-business orders retain `404 ORDER_NOT_FOUND`.
The order row is locked by a conditional update before replacing lines; approval
uses the same gate, so concurrent edit/approve requests cannot consume stale lines.
Creation/edit never reserve or deduct stock, and recompute `LOW_STOCK` warnings.

Approval accepts `{ "expectedVersion": 1, "acceptCurrentPrices": true }`.
An omitted version means **0**, preserving clients approving unedited orders.
After any edit the client must send the current version, even when confirming
catalog price changes. Custom prices are preserved regardless of catalog changes,
but active products/variants and tracked stock are always revalidated.
Approved lines and prices cannot be edited. Rejection behavior is unchanged.

## Migration and compatibility

`20261127010000_order_custom_prices_and_version` adds Order.version (default 0),
OrderItem.isCustomPrice (default false), and nullable catalogUnitPrice.
Backfill copies the historical saved unitPrice without changing existing totals,
statuses or inventory. The old catalog price cannot be reconstructed reliably.
The column stays nullable for older application writers during rolling upgrades;
new code always writes it and readers fall back to saved unitPrice when absent.
Deploy the additive migration before the new application. Older servers cannot
honor revision checks, so drain old writers before enabling edits. The migration
was rehearsed over legacy synthetic order data on a newly initialized disposable
localhost PostgreSQL cluster in the lifecycle phase; it has not been applied to a deployed database.

## Tests

`verification/regressions/orders.spec.ts` uses mocked persistence, synthetic data,
serialized transaction/rollback fixtures, real application modules and HTTP guards.
It covers custom/default pricing, resets, editing, validation, authorization,
stock warnings, rollback and competing revision updates. The mock concurrency
checks are not a replacement for a disposable PostgreSQL integration rehearsal.

Historical database-backed coverage (not executed by this phase):

`npm run test:whatsapp:postgres` tests 11-13: database prices, one order per
message, LOW_STOCK, other owner 404, two approvals at once (one 200, one 409,
stock taken once), all-or-nothing approve, reject with reason, confirmation text.
Tests 31-36: the purchase alert (no order, no stock, cleared by the order), a
changed price (409, then today's price), stock and product checked again, two
approvals at once (one movement), the last unit (no overselling), two taps on
create (one order per message).
