# Dashboard API

**State:** ready on a local backend; not deployed. Read only. Owner token
required (`@AuthScope('params')`); another owner's business is 404.

```text
GET /businesses/:businessId/dashboard?range=today|7d|30d|12m   (default 7d)
```

Any other `range`, or any other query parameter, is `400 VALIDATION_ERROR`.

## What counts as a sale

| Rule            | Decision                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------- |
| Which orders    | `IN_PROGRESS` + `COMPLETED` (approved by the owner)                                       |
| Not counted     | `PENDING_APPROVAL` (not a sale yet), `CANCELLED` (rejected or cancelled)                  |
| Cancelled later | Leaves the numbers by itself: the query reads the current status                          |
| Which day       | `approvedAt`, in **Africa/Cairo** time (a 00:30 sale is that day, not the UTC day before) |
| Revenue         | `Order.subtotal` = products only. **Delivery fees are never revenue**                     |
| Top product     | Most **units** sold (`OrderItem.quantity`), grouped by `productId`                        |
| Product name    | The name on its latest sold line (order snapshot)                                         |

Orders made by the owner and orders the customer confirmed in the chat (AI
checkout) are the same `Order` rows, so both count once they are approved. AI
drafts, purchase intents and order candidates never count.

## Periods

| range   | Current period               | Compared with                        | Trend points       |
| ------- | ---------------------------- | ------------------------------------ | ------------------ |
| `today` | Cairo midnight → now         | yesterday midnight → same time       | one per hour       |
| `7d`    | today + 6 days before → now  | the 7 days before, to the same time  | one per day (7)    |
| `30d`   | today + 29 days before → now | the 30 days before, to the same time | one per day (30)   |
| `12m`   | this month + 11 before → now | the same months a year earlier       | one per month (12) |

Points with no sales are returned with `"0.00"` / `0`, so the line has no gaps.
Summer time is handled: the missing spring hour is not a point, the repeated
autumn hour is one point.

## Response

Money is text with 2 decimals; times are ISO 8601 UTC (`Z`). Show times to the
owner in `timeZone` (`Africa/Cairo`). `changePct` is one decimal, `null` when the
previous value is 0 (nothing to compare). `averageOrderValue.value` is `null`
with no orders; `topProduct` is `null` and `topProducts` is `[]` with no sales.

```json
{
  "range": "today",
  "timeZone": "Africa/Cairo",
  "currency": "EGP",
  "generatedAt": "2026-11-29T13:35:00.000Z",
  "period": {
    "from": "2026-11-28T22:00:00.000Z",
    "to": "2026-11-29T13:35:00.000Z"
  },
  "previousPeriod": {
    "from": "2026-11-27T22:00:00.000Z",
    "to": "2026-11-28T13:35:00.000Z"
  },
  "kpis": {
    "totalSales": {
      "value": 3,
      "previous": 1,
      "changePct": 200,
      "unitsSold": 7
    },
    "revenue": { "value": "1330.00", "previous": "200.00", "changePct": 565 },
    "averageOrderValue": {
      "value": "443.33",
      "previous": "200.00",
      "changePct": 121.7
    },
    "topProduct": {
      "productId": "0660f2d5-…",
      "name": "كاب قطن",
      "quantity": 4,
      "revenue": "480.00",
      "sharePct": 57.1
    }
  },
  "trend": {
    "granularity": "hour",
    "points": [
      {
        "bucketStart": "2026-11-29T07:00:00.000Z",
        "revenue": "400.00",
        "orders": 1,
        "previousRevenue": "0.00",
        "previousOrders": 0
      }
    ]
  },
  "topProducts": [
    {
      "productId": "0660f2d5-…",
      "name": "كاب قطن",
      "quantity": 4,
      "revenue": "480.00"
    }
  ]
}
```

`trend.points` above is cut to one point; `today` returns one point per hour
from midnight to now. `topProducts` has at most 5 rows, sorted by units, then
money, then `productId`.

## Errors

| Status | code               | When                                     |
| ------ | ------------------ | ---------------------------------------- |
| 400    | `VALIDATION_ERROR` | unknown `range` or extra query parameter |
| 401    | `UNAUTHORIZED`     | missing / invalid token                  |
| 404    | `NOT_FOUND`        | not this owner's business, or not a UUID |

## Verification

```sh
npm test -- --runTestsByPath verification/regressions/dashboard-time.spec.ts
npm run test:dashboard:postgres
```

The PostgreSQL suite inserts orders straight into a disposable database and
checks every number above by hand (cancelled / pending / future orders, Cairo
midnight, delivery fee in `total`, units vs money, another owner's business).
