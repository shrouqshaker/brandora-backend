# Customer checkout: Backend / AI contract

Updated 29 November 2026. This extends the existing signed AI integration and
Orders owner-review lifecycle. It adds no public checkout endpoint. The Backend
never approves an order or takes stock on behalf of the AI.

## Response compatibility

The four original response fields remain required. Optional `orderDraft` and
`confirmedOrder` may be omitted or null; either means no checkout action.
`orderCandidate` retains its existing independent owner-suggestion semantics.
Unknown fields, invalid checkout shapes and duplicate variants are rejected.
`CONFIRMED_ORDER` intent is accepted only with a valid `confirmedOrder`;
persisted responses normalize it to `PURCHASE_INTENT` for older consumers.

```json
{
  "intent": "PURCHASE_INTENT",
  "reply": "راجع بيانات طلبك ثم أكد الطلب.",
  "requiresReview": false,
  "orderCandidate": null,
  "orderDraft": {
    "stage": "CONFIRMING",
    "items": [
      {
        "productId": "10000000-0000-4000-8000-000000000004",
        "variantId": "10000000-0000-4000-8000-000000000005",
        "productName": "Handmade bag",
        "variantLabel": "Blue",
        "unitPrice": "250.00",
        "quantity": 2
      }
    ],
    "customerName": "Synthetic customer",
    "customerPhone": "201000000001",
    "shippingAddress": "Synthetic street 12, Cairo",
    "notes": null,
    "revision": 1,
    "confirmationSnapshot": null
  },
  "confirmedOrder": null
}
```

The Backend replaces item names, option labels and prices using scoped catalog
reads. The draft is persisted in `Message.aiMeta.orderDraft`, alongside a
Backend-only `checkoutContext`. A confirming draft receives a Backend-generated
SHA-256 `confirmationSnapshot`; the AI must retrieve that value, never generate
or edit it. Snapshot identity covers business/customer/conversation, revision,
ordered selections, quantities, current prices and customer/shipping details.

`get_conversation_history` now adds root `orderDraft` (object or null), independently
of the message page. It returns the highest valid revision before the signed
customer message, within that exact customer/business/conversation. Equal source
timestamps are not treated as proof of causal ordering. Invalid envelopes or
hashes are ignored. The existing `purchaseDraft` remains unchanged and is an
owner-suggestion contract, not authority to confirm checkout.

For a new or changed draft, send revision `previousRevision + 1` (start at 1).
Use `COLLECTING` for incomplete details, `CONFIRMING` for a complete proposal,
and `CANCELLED` to discard a draft. Cancelling a draft never cancels a saved order.
Do not send `CONFIRMED` until Backend creation succeeds. A `CONFIRMED` draft alone
can acknowledge an already-created matching order but cannot create one.

## Confirming the customer's current draft

Use the existing `POST /internal/ai/data`, with the existing service bearer token
and unmodified, unexpired `X-AI-Context`. The legacy signed context scope string
is retained for compatibility. The only added write capability is this validated
pending-order operation; there are no owner approval, cancellation, catalog,
stock or account mutation tools.

All four scope IDs are derived from the persisted signed message. Do not supply
`businessId`, `customerId`, `conversationId` or `sourceMessageId` as arguments.

```json
{
  "tool": "confirm_customer_order",
  "arguments": {
    "draftRevision": 1,
    "confirmationSnapshot": "<64 lowercase hexadecimal characters returned by Backend history>",
    "items": [
      {
        "productId": "10000000-0000-4000-8000-000000000004",
        "variantId": "10000000-0000-4000-8000-000000000005",
        "quantity": 2
      }
    ],
    "customerName": "Synthetic customer",
    "customerPhone": "201000000001",
    "shippingAddress": "Synthetic street 12, Cairo",
    "notes": null
  }
}
```

Success (HTTP 200):

```json
{
  "tool": "confirm_customer_order",
  "data": {
    "created": true,
    "orderId": "10000000-0000-4000-8000-000000000900",
    "status": "PENDING_APPROVAL",
    "total": "500.00"
  }
}
```

Business validation failure (HTTP 200, no order created):

```json
{
  "tool": "confirm_customer_order",
  "data": { "created": false, "code": "PRICE_CHANGED" }
}
```

Codes include `OUT_OF_STOCK`, `PRICE_CHANGED`, `STALE_CONFIRMATION`,
`CONFIRMATION_REQUIRED`, `INVALID_ORDER`, `INVALID_CUSTOMER_DETAILS`,
`ORDER_ITEM_UNAVAILABLE` and `SUMMARY_TOO_LONG`. Expired/invalid signed context
returns HTTP 401; malformed tool/unknown argument keys return HTTP 400;
unexpected infrastructure errors propagate to the existing failure/recovery path.

Backend confirmation requires a previously persisted matching `CONFIRMING` draft
and an unambiguous customer confirmation after that summary was persisted.
The summary must have `SENT`, `DELIVERED` or `READ` status; pending/failed summaries
cannot authorize creation. Accepted text, after trimming and
removing `. ! ، ؟ ?`, is: `نعم`, `ايوه`, `أيوه`, `اكد`, `أكد`, `تأكيد`,
`موافق`, `تمام`, `confirm`, `yes`, `نعم أكد الطلب`, `نعم اكد الطلب`,
`yeah`, `yep`, `ok`, `okay`, `confirmed`, `approve`, `اه`, `آه`, `اكدي`, `أكدي`,
`اتفقنا`, `ماشي يلا ابعت`, `توكلنا على الله`, `توكلنا علي الله`, or `زي الفل ابعت`.
The entire normalized message must match; mixed confirmation/modification text is rejected.
Ambiguous/free-form confirmations must be followed by a request for an explicit
confirmation. Newer or simultaneous customer messages invalidate the attempted
creation. Item quantities are integers 1–100, at most 50 distinct variants.
Phones are international digits without `+` (8–15 digits, no leading zero).
Names must be nonblank, max 200 characters; addresses nonblank, 10–1000 characters;
notes are null or nonblank, max 500. Address validation checks completeness of
text only, not deliverability/geolocation.

The Backend revalidates tenant, customer, conversation, source text/time,
product/variant ownership, active status, effective price and tracked stock.
Totals use exact Decimal arithmetic and the existing Orders rules: `total` equals
`subtotal`, in EGP. Configured delivery fees and discounts are not applied by the
existing Orders calculation and are not silently introduced by checkout.
Pending creation reserves/deducts nothing; owner approval revalidates and takes
inventory using the existing lifecycle.

## Persisted confirmation response

After a successful tool result, return `confirmedOrder` containing the exact
confirmed arguments above without `draftRevision`. It may also be returned
directly on a customer confirmation turn: the Backend performs the same operation
before saving the reply. `orderDraft` may be omitted on that turn; if included its
revision must match the saved confirming draft. No supplied price/name/total
becomes authoritative.

The Backend replaces checkout reply text with its own canonical summary,
pending-review success, or failure message. Success is saved only after order
creation, in the same transaction. A summary exceeding WhatsApp's 4096-character
limit is not offered for confirmation. No model-written success claim is used
for the checkout response. After creation failure, no confirmed draft is saved;
availability/price failures reset the draft to `COLLECTING`, increment its
revision and clear the snapshot so the customer must review a new summary.
Stale requests do not overwrite a newer draft. Tool-only failure leaves the
previous confirming draft unchanged; the AI must collect/review an updated draft
and ask again. Tool success can be retried without requiring a second order.

Conversation row locking serializes creation and draft persistence. The private
checkout origin connects revisions; an owner-created order from any persisted
message in the active draft prevents another customer-checkout creation. Unique
`Order.sourceMessageId` handles source replays; nullable unique
`Order.checkoutSnapshot` handles different messages confirming the same revision.
Retries return the original order ID and its current status/total, even if the
owner has since advanced it. Never describe an existing completed/cancelled order
as newly pending. Catalog reads during checkout do not reserve stock or acquire
product locks; owner approval remains the authoritative stock transition.

## Android and rollout

Existing owner Orders endpoints and versioned approval/edit/reject/complete/cancel
requests are unchanged. Order responses add nullable `customerName`,
`customerPhone` and `shippingAddress` snapshots; display these for checkout orders
and fall back to `customer` for historical owner-created orders. The internal
snapshot/idempotency key is not exposed in owner responses. No AI service token
or context belongs in Android. Business settings/profile/FAQ endpoints retain
their [existing contract](business-ai-integration.md).

Migration `20261129000000_customer_checkout_snapshots` adds nullable columns and
one unique index; no existing data is rewritten. Apply it through the approved
database release procedure before deploying this Backend. Deploy the compatible
AI before the new Backend, because older strict AI history parsers reject the
additional field; the updated AI keeps owner suggestions on an older Backend.
The latest local AI checkout has now been checked against real compiled Backend
services using synthetic in-memory persistence, including pending-order owner
editing and uncertain/repeated confirmations. No migration, live database, model,
WhatsApp request, Git publication or deployment is part of these checks.
Live PostgreSQL contention and deployed-provider verification remain release checks.
