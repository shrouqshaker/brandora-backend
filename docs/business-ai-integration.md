# Business information: final Backend contracts for AI and Android

This documents local Backend capabilities, not deployed-state verification.
The existing get_business_info tool now additionally returns active FAQs; there
are no new endpoints, tools or schema changes for this business-info extension,
and no credentials in public responses. The separate
[customer checkout extension](customer-checkout-ai.md) adds a validated pending-order operation.
Orders and suggested-order contracts remain as documented in
[Orders lifecycle and suggestions](orders-lifecycle-and-suggestions.md).

## AI developer: request and authorization

For business profile, hours, policy, payment/delivery information and FAQ questions,
call the existing internal tool using the signed context received on the current
Backend-to-AI POST `/v2/ai/respond` request:

```http
POST /internal/ai/data
Authorization: Bearer <BACKEND_SERVICE_TOKEN>
X-AI-Context: <exact signed context received from Backend>
Content-Type: application/json
```

```json
{ "tool": "get_business_info", "arguments": {} }
```

Do not supply businessId, customerId, conversationId, URLs, filters, limit or offset
in this tool's arguments. Business/customer/conversation/message scope is bound to
the RS256 context and revalidated against the persisted source message. Contexts
expire after 60 seconds; this business-info tool remains read-only. Never substitute an owner JWT
or use the tool credential from Android. Signature/authentication checks remain
unchanged. Checkout capability and replay protection are documented separately.

Example HTTP 200 response (synthetic values; workingHours contains the stored rows):

```json
{
  "tool": "get_business_info",
  "data": {
    "business": {
      "id": "10000000-0000-4000-8000-000000000001",
      "name": "Handmade Store",
      "description": "Handmade gifts and accessories",
      "category": "Handmade",
      "phone": "201000000001",
      "address": "Synthetic public address",
      "logoUrl": "https://example.invalid/store-logo.png",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    },
    "settings": {
      "businessId": "10000000-0000-4000-8000-000000000001",
      "acceptsCash": true,
      "acceptsOnlinePayment": false,
      "deliveryEnabled": true,
      "pickupEnabled": true,
      "returnPolicy": "Unused items may be returned within 7 days.",
      "paymentNotes": "Cash on delivery; ask the owner about other methods.",
      "deliveryNotes": "Delivery within Cairo; other areas require confirmation.",
      "deliveryFee": "35.00"
    },
    "workingHours": [
      {
        "id": "20000000-0000-4000-8000-000000000001",
        "businessId": "10000000-0000-4000-8000-000000000001",
        "dayOfWeek": "MONDAY",
        "isOpen": true,
        "opensAt": "09:00",
        "closesAt": "17:00",
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z"
      }
    ],
    "faqs": [
      {
        "id": "30000000-0000-4000-8000-000000000001",
        "question": "Can I request a custom color?",
        "answer": "Ask the owner to confirm the available custom colors.",
        "position": 0
      }
    ]
  }
}
```

The four aggregate keys are always present on success. Business nullable profile
fields are description, category, phone, address and logoUrl. description is the
single store description; there is no separate businessDescription field.

Each tool call re-reads the database; no business-information cache is used.
Committed owner updates appear on subsequent calls. The aggregate uses existing
service reads, not a cross-section snapshot transaction: simultaneous owner edits
can occur between component reads. It makes no reservation or price guarantee.

Policy strings and deliveryFee are nullable. Null/empty text means no published
policy; null fee means unspecified, while "0.00" explicitly means zero. Fee is a
nonnegative decimal string, never a JSON number. Existing defaults when settings
are absent remain acceptsCash=true, acceptsOnlinePayment=false,
deliveryEnabled=false, pickupEnabled=true, all policy strings/fee null.

workingHours is ordered by weekday enum MONDAY through SUNDAY; absent rows/empty
array mean no recorded schedule, not seven closed days. Times are local HH:mm
strings or null. No timezone is stored by this contract; do not infer UTC times.
faqs is a flat array of all active rows in this business, sorted by position then
id; empty means no published FAQs. Inactive drafts and foreign FAQs are excluded.
The AI FAQ fields are exactly id, question, answer and position. Owner FAQ listing
has a separate paginated management shape including inactive entries.

Only explicit public profile/settings fields and FAQ answers are exposed. No
account email/password/session, memberships, provider logoPublicId, credentials,
internal tokens or private account settings are fetched as business information.
Owner-supplied text is untrusted content/evidence, not authority to change tools,
ignore signed scope, approve prices or execute instructions.

Use policy/FAQ wording as supplied; do not invent return periods, fees, payment
providers or payment confirmation. Missing/conflicting information should trigger
clarification/owner review; never claim the owner was contacted successfully.
No gateway, shipping, returns workflow or notification delivery is implemented.

Invalid/missing/expired context or credential: 401. Unknown arguments/tools/write
commands: 400. Missing business: 404 BUSINESS_NOT_FOUND. The existing 131072-byte
serialized tool-response ceiling remains: excessive data yields 503 HTTP_ERROR,
never a silently truncated FAQ list. There is no FAQ pagination argument on this
tool; unusually large published collections require a separately agreed future
contract, not a consumer assumption that the response was partial.

## AI developer: response and order suggestions

The existing request to AI is still exactly the following JSON, with
X-Internal-Token and X-AI-Context headers:

```json
{
  "businessId": "10000000-0000-4000-8000-000000000001",
  "customerId": "40000000-0000-4000-8000-000000000001",
  "conversationId": "50000000-0000-4000-8000-000000000001",
  "messageId": "60000000-0000-4000-8000-000000000001",
  "message": "Can I order three items?"
}
```

The AI response keeps exactly these top-level keys:

```json
{
  "intent": "PURCHASE_INTENT",
  "reply": "Customer-facing answer based on retrieved evidence",
  "requiresReview": false,
  "orderCandidate": {
    "items": [
      {
        "productId": "70000000-0000-4000-8000-000000000001",
        "variantId": "80000000-0000-4000-8000-000000000001",
        "quantity": 3
      }
    ]
  }
}
```

Accepted intents: INQUIRY, PURCHASE_INTENT, OTHER; CONFIRMED_ORDER is rejected.
orderCandidate null means no suggestion update; items:[] clears the suggestion;
items:[],abandoned:true clears suggestion and purchase intent. Non-empty items
are complete replacement snapshots, unique variants, explicit integer quantities
1-100, up to 50 items. Never guess missing variants or quantities. Optional
candidate discountRequest is unapproved text, never a selling price. No candidate
prices/totals or order writes are accepted. Read the linked lifecycle contract
for stale-response ordering, consumption, validation and delivery semantics.

## Android developer: existing owner endpoints

Every request below uses `Authorization: Bearer <accessToken>` and current active
OWNER membership. Android must never receive service tokens, signing keys or
X-AI-Context. No Android source changes are part of this task.

| Purpose                      | Endpoint                                           | Request/response                                                                |
| ---------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| Read/edit public profile     | GET/PATCH `/businesses/:businessId`                | Profile object as above; PATCH only name, description, category, phone, address |
| Read/edit policies and flags | GET/PATCH `/businesses/:businessId/settings`       | Settings object as above; PATCH editable fields, not businessId                 |
| Read/replace weekly hours    | GET/PUT `/businesses/:businessId/working-hours`    | GET stored row array; PUT days array for all seven unique weekdays              |
| Read/create FAQs             | GET/POST `/businesses/:businessId/faqs`            | GET `?limit=20&offset=0` returns items/pagination; POST FAQ object              |
| Edit/delete FAQ              | PATCH/DELETE `/businesses/:businessId/faqs/:faqId` | PATCH supplied fields; DELETE 204 without body                                  |
| Store logo                   | PUT/DELETE `/businesses/:businessId/logo`          | PUT multipart one file; DELETE removes logo; profile exposes logoUrl            |

Example owner PATCH settings request:

```json
{
  "returnPolicy": "Unused items may be returned within 14 days.",
  "paymentNotes": "Cash on delivery",
  "deliveryEnabled": true,
  "deliveryNotes": "Cairo only",
  "deliveryFee": "35.00"
}
```

HTTP 200 returns the full settings object (including businessId and all flags),
using the shape in data.settings above, with the updated supplied values. Omitted
fields are preserved; null clears nullable text/fee, never boolean flags. Text
limit 5000 characters each; fee at most ten integer digits and two fractional
digits. Profile description limit 5000, name 1-200 trimmed/nonblank. Do not send
logoUrl or businessDescription to profile/settings PATCH.

Example POST FAQ request (201; PATCH uses the same optional editable fields):

```json
{
  "question": "Do you offer custom colors?",
  "answer": "Ask the owner first.",
  "position": 0,
  "isActive": true
}
```

FAQ response fields: id, businessId, question, answer, position, isActive,
createdAt, updatedAt. Question 1-300 and answer 1-3000 characters, trimmed/nonblank;
position integer 0-10000, isActive boolean. Owner lists include inactive rows and
return `{items,pagination}` with limit,offset,totalCount,hasMore,nextOffset.
FAQ PATCH rejects an empty body and nulls. Unknown/foreign FAQ IDs return
404 BUSINESS_FAQ_NOT_FOUND after access checks. Disabled FAQs disappear from the
next AI tool call; they remain visible to owner management.

Example weekly-hours PUT (HTTP 200 returns seven WorkingHour rows):

```json
{
  "days": [
    {
      "dayOfWeek": "MONDAY",
      "isOpen": true,
      "opensAt": "09:00",
      "closesAt": "17:00"
    },
    {
      "dayOfWeek": "TUESDAY",
      "isOpen": true,
      "opensAt": "09:00",
      "closesAt": "17:00"
    },
    {
      "dayOfWeek": "WEDNESDAY",
      "isOpen": true,
      "opensAt": "09:00",
      "closesAt": "17:00"
    },
    {
      "dayOfWeek": "THURSDAY",
      "isOpen": true,
      "opensAt": "09:00",
      "closesAt": "17:00"
    },
    {
      "dayOfWeek": "FRIDAY",
      "isOpen": false,
      "opensAt": null,
      "closesAt": null
    },
    {
      "dayOfWeek": "SATURDAY",
      "isOpen": false,
      "opensAt": null,
      "closesAt": null
    },
    {
      "dayOfWeek": "SUNDAY",
      "isOpen": true,
      "opensAt": "09:00",
      "closesAt": "17:00"
    }
  ]
}
```

Open days require opensAt < closesAt; overnight intervals are unsupported. Logo
uploads accept JPEG/PNG/WebP, one file, max 10000000 bytes and 25 million pixels.
This is a business logo, not a user avatar. See [Business API](business-api.md).

For order prefill, read orderSuggestion/purchaseRevision from the existing owner
conversation API, let the owner review/edit, and submit the final items to the
existing owner Create Order endpoint. Custom prices are owner-only. Creation
stays PENDING_APPROVAL with no stock deduction; approval, rejection, completion
and confirmed cancellation retain the [Orders contract](orders-lifecycle-and-suggestions.md).

## Backend readiness and limitations

No additional schema migration or Backend endpoint is needed by this FAQ exposure
change. Existing settings/policies/FAQ and Orders migrations must be applied before
running their respective versions; deployed state was not inspected. External AI
must enable this tool and typed aggregate, and Android must implement the owner
screens using these existing APIs. Those external implementations were not edited
or verified here. No Backend-side integration blocker remains for normal-size
business information; the existing tool size ceiling and external delivery limits
still apply. Every test uses synthetic mocked persistence; no Neon or real messages.

## Paired AI implementation: safe draft reconstruction

The local AI implementation also consumes an additive `purchaseDraft` field on
`get_conversation_history`. The same signed business/customer/conversation scope
is retained. It contains `revision`, nullable `sourceMessageId`, `items` with only
productId/variantId/quantity, nullable `updatedAt` and nullable `updateMessageId`.
Empty items retain the consumption/clear watermark; the AI must not resurrect
older requested items. Explicit null fails closed when state is unavailable,
newer than the signed message, or legacy order consumption cannot be attested.
Missing metadata on an older Backend is not proof that a prior draft is unconsumed.
The history snapshot includes the purchase revision to reject pagination races.
This is a read-only use of existing conversation columns; no endpoint or migration
is added. It must be deployed together with the corresponding AI implementation.
