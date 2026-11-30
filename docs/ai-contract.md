# Backend ↔ AI contract (updated 29 Nov 2026)

Current Orders extension: see [AI suggestion and owner prefill contracts](orders-lifecycle-and-suggestions.md).
The existing orderCandidate null value remains a no-update legacy response;
validated non-null candidates are read-only suggestions, never actual orders.

One page for the agreed contract. Security details and limits are in
[ai-integration.md](ai-integration.md); what the backend does with each reply
is in [reply and recovery behavior](ai-integration.md#reply-persistence-handoff-and-recovery). Android uses owner Backend APIs; the normal customer AI flow is triggered
by the WhatsApp webhook. History is retrieved through signed Backend tools.

## Implementation alignment requiring owner review

This file retains the negotiated cross-service guarantees. The following
implementation observations do not silently amend that contract:

- The webhook is the normal customer workflow, but the Backend also registers
  owner-authorized `POST /businesses/:businessId/ai/respond`, using persisted
  conversation/message IDs. It does not accept arbitrary customer text or grant
  the AI owner write permissions.
- `ConversationsAiStore` is the registered persistent adapter. Its history
  `snapshot` hashes the conversation/source-message boundary, not the complete
  history contents or a retained database transaction. The Backend validator
  rejects duplicate CUSTOMER timestamps within a returned page; stronger
  cross-page ambiguity/immutability assertions need owner review and explicit
  acceptance coverage before being claimed as implemented guarantees.
- The Backend accepts six read tools, including `get_business_info`. External
  consumer support and provider-side budgets require verification by the AI
  developer; this task does not inspect the external repository.

The response-field restrictions, signed context and tenant boundaries below
remain requirements. The current business-info FAQ extension is documented in
[Business AI integration](business-ai-integration.md); other implementation
alignment notes above remain separate from it. See [Backend integration behavior](ai-integration.md).

## 1. Backend → AI: `POST /v2/ai/respond`

Headers:

| Header             | Value                                                         |
| ------------------ | ------------------------------------------------------------- |
| `X-Internal-Token` | `AI_SERVICE_TOKEN` (Backend → AI credential)                  |
| `X-AI-Context`     | RS256 JWT signed by the Backend (`AI_CONTEXT_PRIVATE_KEY`)    |
| `Content-Type`     | `application/json`, exactly the bytes hashed in `requestHash` |

Body: these five fields and nothing else (the AI forbids extra keys).

```json
{
  "businessId": "<uuid>",
  "customerId": "<uuid>",
  "conversationId": "<uuid>",
  "messageId": "<uuid of the stored customer message>",
  "message": "<its stored text, 1-2000 characters>"
}
```

Every value comes from the database (`ConversationsAiStore.current`), never
from Android, the customer or the model. No history is sent: the AI asks for
it with `get_conversation_history`.

Context claims: `iss: brandora-backend`, `aud: brandora-ai-tools-v1`,
`scope: products:read conversations:read`, the four ids of the body,
`requestHash` = SHA-256 of the exact body, `iat`, `exp` (60 seconds). The AI
refuses any difference between the body ids and the claims.

Answer (four required keys; optional `orderDraft` / `confirmedOrder` checkout fields
are defined in [Customer checkout](customer-checkout-ai.md)):

```json
{
  "intent": "INQUIRY",
  "reply": "...",
  "requiresReview": false,
  "orderCandidate": null
}
```

`intent` is `INQUIRY`, `PURCHASE_INTENT` or `OTHER`. `CONFIRMED_ORDER` is accepted
only alongside a validated `confirmedOrder`, then normalized for older consumers.
`orderCandidate: null` remains compatible; a validated non-null candidate is a
read-only owner suggestion under the [current contract](orders-lifecycle-and-suggestions.md).
Malformed candidates are discarded without discarding a valid reply.
`PURCHASE_INTENT` is never an order:
the owner sees it and can make the order herself. The separate, validated
[customer checkout operation](customer-checkout-ai.md) can create a pending order
after customer confirmation; owner approval remains mandatory
([orders-api.md](orders-api.md)). `requiresReview: true` hands the chat to the
owner after this reply (complaint, not understood, stock problem, anything
critical: the AI decides).

## 2. AI → Backend: `POST /internal/ai/data`

Headers: `Authorization: Bearer <BACKEND_SERVICE_TOKEN>` and the same
`X-AI-Context` it received. Body: `{ "tool": "...", "arguments": { ... } }`.
Answer: `{ "tool": "<same name>", "data": ... }`, at most 128 KiB.

| Tool                       | Arguments (required; optional)      | `data`                                       |
| -------------------------- | ----------------------------------- | -------------------------------------------- |
| `get_products`             | –; `limit`, `offset`                | `{ items: Product[], pagination }`           |
| `get_product_details`      | `productId`                         | `Product`                                    |
| `get_product_variants`     | `productId`; `limit`, `offset`      | `{ items: Variant[], pagination }`           |
| `get_variant_details`      | `productId`, `variantId`            | `Variant`                                    |
| `get_conversation_history` | `conversationId`; `limit`, `offset` | the history page below                       |
| `get_business_info`        | –                                   | `{ business, settings, workingHours, faqs }` |

`get_business_info` is the existing read-only business information tool. Its
published response now includes profile/description/logo, current customer-facing
settings and policies, stored working hours, and active FAQs only. It accepts
exactly `{ "tool": "get_business_info", "arguments": {} }`. See the
[exact AI and Android business integration contract](business-ai-integration.md)
for complete JSON examples and nullable-field semantics. The external AI consumer
must allow this tool and parse this aggregate; external implementation/deployment
has not been verified by this Backend-only task.

Business scope comes only from the signed context. Refused:

| Request                                                                   | Answer |
| ------------------------------------------------------------------------- | ------ |
| No `Authorization`, a wrong token, no or a bad `X-AI-Context`             | `401`  |
| A context for another message, or a message changed since                 | `401`  |
| `conversationId` of another chat                                          | `401`  |
| An unknown tool or write operation other than validated customer checkout | `400`  |
| `businessId`, a URL or any unknown key in `arguments`                     | `400`  |
| `limit` outside 1-100, `offset` < 0, numbers sent as strings              | `400`  |
| A `productId` / `variantId` of another business                           | `404`  |
| History that cannot be ordered for sure (see below)                       | `503`  |

## 3. Official field names (DTO)

`Variant` carries `productId` (the official name) **and** `catalogItemId`
(the same value, kept for readers written before the rename). Both stay; no
other field is renamed without a new version of this page. Prices are decimal
strings (`"250.00"`) or `null`; `effectivePrice = unitPrice ?? basePrice`;
stock is per variant (`trackInventory`, `stockQuantity`).

## 4. History page

`get_conversation_history` returns the turns strictly **before** the current
message of the signed context: never the current message, nothing at its exact
moment, nothing later, only this business, customer and chat. Newest first by
`createdAt`, then `id` (the id only breaks ties). Two customer messages at the
very same moment cannot be ordered, so the page is refused (`503`) instead of
guessed. Shape:

```json
{
  "businessId": "...",
  "customerId": "...",
  "conversationId": "...",
  "beforeMessageId": "...",
  "beforeMessageCreatedAt": "2026-11-22T10:00:00.000Z",
  "snapshot": "<sha-256>",
  "order": "createdAt_desc_id_desc",
  "complete": true,
  "pagination": {
    "limit": 20,
    "offset": 0,
    "totalCount": 3,
    "hasMore": false,
    "nextOffset": null
  },
  "items": [
    {
      "id": "...",
      "conversationId": "...",
      "senderType": "OWNER",
      "messageType": "TEXT",
      "content": "...",
      "createdAt": "...",
      "externalMessageId": null
    }
  ]
}
```

A row longer than 2000 characters has `content: null`.

History also returns root `orderDraft` (nullable), containing the latest valid
Backend-priced checkout revision before the source message. The existing
`purchaseDraft` owner-suggestion state is preserved. A seventh operation,
`confirm_customer_order`, uses this persisted draft through the same signed
endpoint. See [complete checkout JSON and validation rules](customer-checkout-ai.md).

## 5. Tests

`npm run test:whatsapp:postgres` tests 26-30 (real database, real HTTP):
isolation of business, customer and chat; the cutoff; stable pages while new
messages arrive; equal timestamps; every refusal above; both variant names.
`npm test`: `ai-integration.spec.ts` (signing, binding, limits).
