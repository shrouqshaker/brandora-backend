# Orders lifecycle and suggested orders: client contract

This Backend extension is local until manually migrated and deployed. External AI
and Android repositories are unchanged. This document is the exact handoff for both clients.

## Owner Orders API

Every route uses the existing owner JWT and current business membership check.
Prefix: `/businesses/:businessId/orders`.

| Method and suffix         | Request                                                                               | Result                                                        |
| ------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| POST (no suffix)          | `{sourceMessageId, items: [{productId,variantId,quantity,customUnitPrice?}], notes?}` | 201 new pending order; 200 idempotent replay                  |
| GET (no suffix)           | `?status=&limit=&offset=`                                                             | Existing paginated order listing                              |
| GET `/:orderId`           | No body                                                                               | Order snapshot                                                |
| PATCH `/:orderId`         | `{expectedVersion, items: [...]}`                                                     | Replace complete final list; pending orders only              |
| POST `/:orderId/approve`  | `{expectedVersion?, acceptCurrentPrices?}`                                            | Atomic pending-to-in-progress and stock deduction             |
| POST `/:orderId/reject`   | `{reason?}`                                                                           | Pending-to-cancelled, no stock deduction/restoration          |
| POST `/:orderId/complete` | No body                                                                               | In-progress-to-completed; no stock changes                    |
| POST `/:orderId/cancel`   | `{confirmRestock: true, reason?}`                                                     | In-progress-to-cancelled and exact original stock restoration |

`reason` is nullable/optional text, at most 500 characters. `confirmRestock` must
be literal JSON true: the owner confirms the products are available for resale.
Completion/cancellation record timestamps and responsible owner IDs. Terminal
orders cannot be edited or transitioned again. Repeated terminal requests return
409, without a duplicate movement or message. Version/state gates serialize races.

Example cancellation response (other existing order fields remain present):

```json
{
  "id": "22222222-2222-4222-8222-222222222222",
  "status": "CANCELLED",
  "version": 2,
  "cancelledAt": "2026-11-27T12:00:00.000Z",
  "cancelledByUserId": "33333333-3333-4333-8333-333333333333",
  "cancelReason": "Owner confirmed products are available for resale",
  "completedAt": null,
  "completedByUserId": null,
  "customerNotification": "PENDING"
}
```

Phase 1 pricing is preserved: money is a decimal string; `unitPrice` is the actual
selling price, `catalogUnitPrice` is its catalog snapshot, and `isCustomPrice`
distinguishes explicit owner overrides. On edits, omitted customUnitPrice keeps
an existing override for the same variant, null removes it, a decimal string sets
it; new ordinary lines use current catalog prices. No catalog price is changed.
Create/edit do not reserve stock. Approval checks availability and stock, confirms
ordinary price changes, and preserves explicit custom prices. Omitted approval
expectedVersion means 0; edited orders must send the current version.

Errors retain the standard `{statusCode,code,message,error}` envelope:
400 VALIDATION_ERROR; 404 ORDER_NOT_FOUND/MESSAGE_NOT_FOUND/PRODUCT_NOT_FOUND/
VARIANT_NOT_FOUND; 409 ORDER_NOT_PENDING, ORDER_VERSION_CONFLICT,
ORDER_PRICE_CHANGED, ORDER_ITEM_UNAVAILABLE, ORDER_NOT_IN_PROGRESS,
INVENTORY_INSUFFICIENT_STOCK and INVENTORY_CONFLICT.

## Inventory policy

The original ORDER_APPROVED movement delta is authoritative. A negative delta
is restored exactly once into the current compatible tracked balance; later
manual absolute adjustments are preserved. Missing movements or original zero
deductions never create stock or an artificial restoration movement, including
when an import enabled tracking later. Original audit history remains intact.
If required restoration is incompatible with current tracking/quantity, the entire
cancellation rolls back with 409 INVENTORY_CONFLICT, including status and messages.
No balance is guessed and no required restoration is silently skipped.

InventoryService is the sole tracking writer, including import stock updates.
Under its existing product lock it checks negative, unrestored deductions belonging
to IN_PROGRESS orders in the same business. Tracking changes are blocked while
those exist; same-mode quantity adjustments remain available. Completion or
successful cancellation resolves the guard. No reconciliation API is added.

## Exact response contract for the AI developer

Continue POST `/v2/ai/respond`, the existing authenticated context, read-only tools,
and exact top-level response keys. Do not call owner Orders endpoints.

```json
{
  "intent": "PURCHASE_INTENT",
  "reply": "Customer-facing answer",
  "requiresReview": false,
  "orderCandidate": {
    "items": [
      {
        "productId": "44444444-4444-4444-8444-444444444444",
        "variantId": "55555555-5555-4555-8555-555555555555",
        "quantity": 3
      }
    ],
    "discountRequest": "Optional customer request, not an approved discount"
  }
}
```

- `orderCandidate: null`: legacy response/no suggestion update. Existing suggestion is retained.
- `{items:[...]}`: complete replacement snapshot, 1-50 distinct variants. Include all
  items still requested after quantity updates, additions, removals or replacements.
- `{items:[]}`: explicitly clear the suggestion; the purchase alert may remain.
- `{items:[], abandoned:true}`: clear suggestion and purchase alert only when the
  customer explicitly abandons purchasing. `abandoned` is otherwise omitted/false.
- IDs must be lowercase UUIDs, quantities integer 1-100. Never guess missing
  variants/quantities; use null and ask for clarification. Never include prices,
  totals, customUnitPrice or action commands. discountRequest is optional text,
  max 500 characters, always unapproved and never applied to order prices.
- Only INQUIRY, PURCHASE_INTENT or OTHER are accepted intents. CONFIRMED_ORDER
  remains rejected. Suggestions never create or modify an actual order.
- Malformed candidates are discarded while a valid reply is preserved and flagged
  for owner review. Well-formed candidates with invalid/inactive/foreign resources
  are ignored, preserving the previous valid suggestion and normal reply delivery.
- Source IDs/timestamps come from the Backend customer message. Persistent
  (createdAt,messageId) ordering and conversation locking reject stale/repeated
  updates, including after clearing or consuming a draft. AI supplies no revision.

This is a Backend contract extension: the AI developer must implement extraction
and full snapshot updates in the external service. Existing null responses continue
to work, but do not prefill product selections.

## Exact Android integration

GET `/businesses/:businessId/conversations/:conversationId` and the existing inbox
list add `orderSuggestion` (null or object) and `purchaseRevision`:

```json
{
  "orderSuggestion": {
    "sourceMessageId": "66666666-6666-4666-8666-666666666666",
    "revision": 1,
    "discountRequest": null,
    "discountApproved": false,
    "currency": "EGP",
    "estimatedTotal": "36.90",
    "items": [
      {
        "productId": "44444444-4444-4444-8444-444444444444",
        "variantId": "55555555-5555-4555-8555-555555555555",
        "productName": "Synthetic item",
        "selectedOptions": {},
        "quantity": 3,
        "catalogUnitPrice": "12.30",
        "trackInventory": true,
        "stockQuantity": 20,
        "available": true,
        "warnings": []
      }
    ]
  },
  "purchaseRevision": 1
}
```

Prefill Create Order from this validated view, then let the owner add/remove/
replace items, edit quantities and explicitly authorize custom prices. Show
LOW_STOCK/ITEM_UNAVAILABLE warnings. Prices and stock are read from the database
on every view; unavailable price yields null estimate. Missing/foreign catalog
resources yield no usable suggestion. Revision identifies draft freshness, not a
price/stock reservation. Re-fetch before opening/reopening the editor.

Submit only sourceMessageId, the owner's final item list and optional notes to
the existing Create Order endpoint. Do not send display fields, estimatedTotal,
discountRequest or revision as price authority. The Backend validates again and
returns PENDING_APPROVAL without deductions. Creating from the matching source
consumes that suggestion atomically, never a newer one; repeated AI responses
cannot resurrect it. Later AI suggestions cannot mutate the actual order.

Use returned order version for subsequent PATCH/approve. Expose complete only
for IN_PROGRESS; cancel requires an explicit resale confirmation. COMPLETED and
CANCELLED are terminal. Android implementation is a separate task.

## Status message delivery

Approval/rejection texts are preserved; completion/cancellation have distinct
customer texts. A PENDING owner message is enqueued in the same transaction as
the decision. Only after commit does existing WhatsAppSender.deliver run. Failed
transactions enqueue/send nothing; repeated transitions enqueue nothing new.
Existing claim/retry/recovery handles queued messages. Transport failures do not
undo stock or status. customerNotification SENT means the existing sender accepted
the send (Meta acknowledgement), not proven delivery to the device; PENDING means
queued/in flight and FAILED is a known failure. Recovery retains its existing
retry limits and 15-minute window; external messaging cannot guarantee exactly-once
receipt during an ambiguous network timeout. No live sends are used in tests.

## Migration, deployment and verification

Apply the already committed Phase 1 migration first, then
`20261127020000_order_lifecycle_and_suggestions`. It adds nullable completion/actor
fields, nullable conversation suggestion JSON and persistent update watermark,
and purchaseRevision default 0. Existing purchase-intent timestamps/IDs seed the
watermark. Existing orders, prices, inventory and historical movements are unchanged.
Drain older Backend writers before enabling the feature: they do not understand
the new watermark or Phase 1 optimistic edit checks. Deploy Backend before enabling
non-null candidates in the AI; old Backend validators reject them. Do not enable
Android actions before the matching Backend/schema version is live.

Mocked regression suite: `npm test`. Native owned-localhost integration:

```powershell
$env:ORDERS_TEST_PG_ROOT = '<absolute owned .tmp/orders-phase2-pg-... directory>'
$env:ORDERS_TEST_PG_PORT = '<port of that owned fresh cluster>'
node --test verification/orders-lifecycle-postgres.cjs
```

The integration script verifies the exact server data directory/loopback endpoint,
creates a random database, rehearses migrations over legacy order data, tests real
transactions/concurrency/tenant isolation/suggestion lifecycle and deletes only its
random database. It never reads .env or accepts Neon as a fallback. Build first.
Migration execution in this task is limited to that disposable server; no deployed
schema, external repository, production data or real WhatsApp message is changed.
