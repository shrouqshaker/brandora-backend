import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  DASHBOARD_TIME_ZONE,
  DashboardRange,
  dashboardWindow,
  SQL_BUCKET,
} from './cairo-time';

/**
 * A sale = an order the owner approved and nobody cancelled since:
 * IN_PROGRESS or COMPLETED. PENDING_APPROVAL is not a sale yet; CANCELLED
 * (rejected, or cancelled later) drops out on its own because of its status.
 * It counts on the day it was approved (approvedAt), in Cairo time.
 *
 * Revenue = Order.subtotal: the products only. A delivery fee is never part of
 * it, even if Order.total includes one later.
 */
const SOLD = Prisma.sql`o."status" IN ('IN_PROGRESS', 'COMPLETED')`;
const TOP_PRODUCTS = 5;

interface BucketRow {
  period: 'current' | 'previous';
  key: string;
  orders: number;
  revenue: string;
}
interface ProductRow {
  productId: string;
  name: string;
  quantity: number;
  revenue: string;
  totalUnits: number;
}

const ZERO = new Prisma.Decimal(0);
const money = (value: Prisma.Decimal) => value.toFixed(2);

/** Percent change, one decimal. null when there is nothing to compare with. */
function changePct(
  current: Prisma.Decimal | null,
  previous: Prisma.Decimal | null,
): number | null {
  if (current === null || previous === null || previous.isZero()) return null;
  return current
    .sub(previous)
    .div(previous)
    .mul(100)
    .toDecimalPlaces(1)
    .toNumber();
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async summary(
    businessId: string,
    range: DashboardRange,
    now: Date = new Date(),
  ) {
    const window = dashboardWindow(range, now);
    const { unit, pattern } = SQL_BUCKET[window.granularity];
    const { from, to, previousFrom, previousTo } = window;

    // approvedAt is UTC without a zone (Prisma). AT TIME ZONE 'UTC' then
    // 'Africa/Cairo' gives Cairo's wall clock, so a 23:30 sale is that day.
    const buckets = await this.prisma.$queryRaw<BucketRow[]>`
      SELECT
        CASE WHEN o."approvedAt" >= ${from} THEN 'current' ELSE 'previous' END AS "period",
        to_char(
          date_trunc(${unit}::text, (o."approvedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${DASHBOARD_TIME_ZONE}::text),
          ${pattern}::text
        ) AS "key",
        COUNT(*)::int AS "orders",
        SUM(o."subtotal")::text AS "revenue"
      FROM "Order" o
      WHERE o."businessId" = ${businessId}::uuid
        AND ${SOLD}
        AND (
          (o."approvedAt" >= ${from} AND o."approvedAt" <= ${to})
          OR (o."approvedAt" >= ${previousFrom} AND o."approvedAt" <= ${previousTo})
        )
      GROUP BY 1, 2`;

    const products = await this.prisma.$queryRaw<ProductRow[]>`
      SELECT
        i."productId" AS "productId",
        (array_agg(i."productName" ORDER BY o."approvedAt" DESC, o."id" DESC))[1] AS "name",
        SUM(i."quantity")::int AS "quantity",
        SUM(i."lineTotal")::text AS "revenue",
        (SUM(SUM(i."quantity")) OVER ())::int AS "totalUnits"
      FROM "OrderItem" i
      JOIN "Order" o ON o."businessId" = i."businessId" AND o."id" = i."orderId"
      WHERE o."businessId" = ${businessId}::uuid
        AND i."businessId" = ${businessId}::uuid
        AND ${SOLD}
        AND o."approvedAt" >= ${from}
        AND o."approvedAt" <= ${to}
      GROUP BY i."productId"
      ORDER BY SUM(i."quantity") DESC, SUM(i."lineTotal") DESC, i."productId" ASC
      LIMIT ${TOP_PRODUCTS}`;

    const byKey = new Map<
      string,
      { orders: number; revenue: Prisma.Decimal }
    >();
    const totals = {
      current: { orders: 0, revenue: ZERO },
      previous: { orders: 0, revenue: ZERO },
    };
    for (const row of buckets) {
      const revenue = new Prisma.Decimal(row.revenue);
      byKey.set(`${row.period}|${row.key}`, { orders: row.orders, revenue });
      const total = totals[row.period];
      total.orders += row.orders;
      total.revenue = total.revenue.add(revenue);
    }
    const cell = (period: string, key: string) =>
      byKey.get(`${period}|${key}`) ?? { orders: 0, revenue: ZERO };

    const aov = (t: { orders: number; revenue: Prisma.Decimal }) =>
      t.orders === 0 ? null : t.revenue.div(t.orders);
    const aovNow = aov(totals.current);
    const aovBefore = aov(totals.previous);
    const unitsSold = products[0]?.totalUnits ?? 0;
    const top = products.map((p) => ({
      productId: p.productId,
      name: p.name,
      quantity: p.quantity,
      revenue: money(new Prisma.Decimal(p.revenue)),
    }));

    return {
      range,
      timeZone: DASHBOARD_TIME_ZONE,
      currency: 'EGP',
      generatedAt: now.toISOString(),
      period: { from: window.from.toISOString(), to: window.to.toISOString() },
      previousPeriod: {
        from: window.previousFrom.toISOString(),
        to: window.previousTo.toISOString(),
      },
      kpis: {
        totalSales: {
          value: totals.current.orders,
          previous: totals.previous.orders,
          changePct: changePct(
            new Prisma.Decimal(totals.current.orders),
            new Prisma.Decimal(totals.previous.orders),
          ),
          unitsSold,
        },
        revenue: {
          value: money(totals.current.revenue),
          previous: money(totals.previous.revenue),
          changePct: changePct(totals.current.revenue, totals.previous.revenue),
        },
        averageOrderValue: {
          value: aovNow && money(aovNow),
          previous: aovBefore && money(aovBefore),
          changePct: changePct(aovNow, aovBefore),
        },
        topProduct: top[0]
          ? {
              ...top[0],
              sharePct: Math.round((top[0].quantity / unitsSold) * 1000) / 10,
            }
          : null,
      },
      trend: {
        granularity: window.granularity,
        points: window.buckets.map((b) => {
          const current = cell('current', b.key);
          const before = cell('previous', b.previousKey);
          return {
            bucketStart: b.start.toISOString(),
            revenue: money(current.revenue),
            orders: current.orders,
            previousRevenue: money(before.revenue),
            previousOrders: before.orders,
          };
        }),
      },
      topProducts: top,
    };
  }
}
