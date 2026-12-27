import { ObjectId } from "mongodb";
import type { PipelineStage } from "mongoose";
import { getDatabase } from "../config/database.js";
import { AppError } from "../lib/errors.js";
import { dhakaDateString } from "../lib/dhaka-date.js";
import {
  CollectionRequestModel,
  REQUEST_STATUSES,
  type PaymentStatus,
  type PickupTimeSlot,
  type RequestStatus,
} from "../models/collection-request.js";
import { PaymentModel } from "../models/payment.js";
import { authUserCollection } from "./auth-users.js";
import type { CustomerRequestSummaryDto } from "./customer-requests.js";

/**
 * Role-scoped dashboard aggregations. Every figure is computed from real
 * MongoDB records: requests in `collectionrequests`, verified payments in
 * `payments` and role counts in Better Auth's `user` collection. The caller's
 * scope is always pinned in the match stage — clients never choose a scope.
 * Weight metrics are integer grams; money metrics are integer poisha.
 */

export const DASHBOARD_MONTH_WINDOW = 12;
const DHAKA_TIMEZONE = "Asia/Dhaka";
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

export interface DashboardMonthlyCountPoint {
  /** Dhaka calendar month, `YYYY-MM`. */
  month: string;
  count: number;
}

export interface DashboardMonthlyRevenuePoint {
  month: string;
  amountPoisha: number;
  paymentCount: number;
}

export interface DashboardMonthlyWastePoint {
  month: string;
  collectedRequests: number;
  collectedGrams: number;
  recyclableGrams: number;
  nonRecyclableGrams: number;
}

export interface DashboardMonthlyCollectionsPoint {
  month: string;
  collectedRequests: number;
  collectedGrams: number;
}

export interface DashboardStatusCount {
  status: RequestStatus;
  count: number;
}

export interface DashboardCategoryDistributionRow {
  categoryId: string | null;
  categoryName: string;
  categorySlug: string;
  actualGrams: number;
  requestCount: number;
}

export interface DashboardRecyclingBreakdown {
  processedGrams: number;
  recyclableGrams: number;
  nonRecyclableGrams: number;
  awaitingProcessingGrams: number;
}

export interface CustomerDashboardDto {
  generatedAt: string;
  cards: {
    totalRequests: number;
    /** Own `REQUESTED` + `APPROVED` requests. */
    pendingRequests: number;
    scheduledPickups: number;
    completedRequests: number;
    totalWasteCollectedGrams: number;
    totalAmountPaidPoisha: number;
  };
  statusOverview: DashboardStatusCount[];
  monthlyRequests: DashboardMonthlyCountPoint[];
  recentRequests: CustomerRequestSummaryDto[];
}

export interface OperatorDashboardDto {
  generatedAt: string;
  cards: {
    totalAssignedRequests: number;
    /** Currently assigned requests in `APPROVED`, waiting for a schedule. */
    newAssignedRequests: number;
    scheduledPickups: number;
    /** Assigned requests with a saved collection timestamp. */
    collectedRequests: number;
    completedRequests: number;
    totalCollectedGrams: number;
  };
  statusOverview: DashboardStatusCount[];
  monthlyCollections: DashboardMonthlyCollectionsPoint[];
  categoryDistribution: DashboardCategoryDistributionRow[];
}

export interface AdminAreaWiseRow {
  serviceAreaId: string;
  name: string;
  city: string;
  requestCount: number;
  collectedRequests: number;
  collectedGrams: number;
  revenuePoisha: number;
}

export interface AdminCenterPerformanceRow {
  /** Null belongs to the explicit "Unassigned" bucket. */
  centerId: string | null;
  name: string;
  address: string | null;
  processedItemCount: number;
  processedRequestCount: number;
  processedGrams: number;
  recyclableGrams: number;
  nonRecyclableGrams: number;
  /** Recyclable share of processed grams, 0–1 (0 when nothing is processed). */
  recyclableRate: number;
}

export interface AdminDashboardDto {
  generatedAt: string;
  cards: {
    totalCustomers: number;
    totalOperators: number;
    activeOperators: number;
    totalRequests: number;
    pendingRequests: number;
    scheduledPickups: number;
    completedRequests: number;
    totalWasteCollectedGrams: number;
    totalRecycledGrams: number;
    totalRevenuePoisha: number;
  };
  recyclingBreakdown: DashboardRecyclingBreakdown;
  statusDistribution: DashboardStatusCount[];
  monthlyRequests: DashboardMonthlyCountPoint[];
  monthlyRevenue: DashboardMonthlyRevenuePoint[];
  monthlyWaste: DashboardMonthlyWastePoint[];
  categoryDistribution: DashboardCategoryDistributionRow[];
  areaWise: AdminAreaWiseRow[];
  centerPerformance: AdminCenterPerformanceRow[];
}

function toObjectId(userId: string): ObjectId {
  if (!OBJECT_ID_PATTERN.test(userId)) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return new ObjectId(userId);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function monthBucket(dateExpression: unknown) {
  return {
    $dateToString: {
      format: "%Y-%m",
      date: dateExpression,
      timezone: DHAKA_TIMEZONE,
    },
  };
}

/** Last 12 Dhaka calendar months (oldest first, including the current month). */
export function recentDhakaMonths(
  count: number = DASHBOARD_MONTH_WINDOW,
  now: Date = new Date(),
): string[] {
  const [yearText, monthText] = dhakaDateString(now).split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const currentIndex = year * 12 + (month - 1);
  return Array.from({ length: count }, (_, offset) => {
    const index = currentIndex - (count - 1 - offset);
    const bucketYear = Math.floor(index / 12);
    const bucketMonth = index - bucketYear * 12 + 1;
    return `${String(bucketYear).padStart(4, "0")}-${String(bucketMonth).padStart(2, "0")}`;
  });
}

function monthWindowStart(months: string[]): Date {
  const first = months[0];
  if (!first) return new Date(0);
  return new Date(`${first}-01T00:00:00+06:00`);
}

function fillMonthlyCount(
  months: string[],
  rows: Array<{ _id: string; count?: number }>,
): DashboardMonthlyCountPoint[] {
  const byMonth = new Map(rows.map((row) => [row._id, Number(row.count ?? 0)]));
  return months.map((month) => ({ month, count: byMonth.get(month) ?? 0 }));
}

function fillMonthlyRevenue(
  months: string[],
  rows: Array<{ _id: string; amountPoisha?: number; paymentCount?: number }>,
): DashboardMonthlyRevenuePoint[] {
  const byMonth = new Map(
    rows.map((row) => [
      row._id,
      {
        amountPoisha: Number(row.amountPoisha ?? 0),
        paymentCount: Number(row.paymentCount ?? 0),
      },
    ]),
  );
  return months.map((month) => ({
    month,
    amountPoisha: byMonth.get(month)?.amountPoisha ?? 0,
    paymentCount: byMonth.get(month)?.paymentCount ?? 0,
  }));
}

function fillMonthlyWaste(
  months: string[],
  rows: Array<{
    _id: string;
    collectedRequests?: number;
    collectedGrams?: number;
    recyclableGrams?: number;
    nonRecyclableGrams?: number;
  }>,
): DashboardMonthlyWastePoint[] {
  const byMonth = new Map(rows.map((row) => [row._id, row]));
  return months.map((month) => {
    const row = byMonth.get(month);
    return {
      month,
      collectedRequests: Number(row?.collectedRequests ?? 0),
      collectedGrams: Number(row?.collectedGrams ?? 0),
      recyclableGrams: Number(row?.recyclableGrams ?? 0),
      nonRecyclableGrams: Number(row?.nonRecyclableGrams ?? 0),
    };
  });
}

function fillMonthlyCollections(
  months: string[],
  rows: Array<{ _id: string; collectedRequests?: number; collectedGrams?: number }>,
): DashboardMonthlyCollectionsPoint[] {
  const byMonth = new Map(rows.map((row) => [row._id, row]));
  return months.map((month) => {
    const row = byMonth.get(month);
    return {
      month,
      collectedRequests: Number(row?.collectedRequests ?? 0),
      collectedGrams: Number(row?.collectedGrams ?? 0),
    };
  });
}

function fillStatusCounts(
  rows: Array<{ _id: string; count?: number }>,
): DashboardStatusCount[] {
  const byStatus = new Map(rows.map((row) => [row._id, Number(row.count ?? 0)]));
  return REQUEST_STATUSES.map((status) => ({
    status,
    count: byStatus.get(status) ?? 0,
  }));
}

/**
 * Reusable numeric item sums computed per request before grouping. Expressing
 * them with `$reduce` avoids relying on array traversal semantics in `$sum`.
 */
function requestItemSumsStage() {
  return {
    $addFields: {
      isCollected: {
        $ne: [{ $ifNull: ["$collection.collectedAt", null] }, null],
      },
      itemsActualGrams: {
        $reduce: {
          input: { $ifNull: ["$items", []] },
          initialValue: 0,
          in: {
            $add: ["$$value", { $ifNull: ["$$this.actualGrams", 0] }],
          },
        },
      },
      processedRecyclableGrams: {
        $reduce: {
          input: { $ifNull: ["$items", []] },
          initialValue: 0,
          in: {
            $add: [
              "$$value",
              {
                $cond: [
                  { $eq: ["$$this.processingStatus", "PROCESSED"] },
                  { $ifNull: ["$$this.recyclableGrams", 0] },
                  0,
                ],
              },
            ],
          },
        },
      },
      processedNonRecyclableGrams: {
        $reduce: {
          input: { $ifNull: ["$items", []] },
          initialValue: 0,
          in: {
            $add: [
              "$$value",
              {
                $cond: [
                  { $eq: ["$$this.processingStatus", "PROCESSED"] },
                  { $ifNull: ["$$this.nonRecyclableGrams", 0] },
                  0,
                ],
              },
            ],
          },
        },
      },
      awaitingProcessingGrams: {
        $reduce: {
          input: { $ifNull: ["$items", []] },
          initialValue: 0,
          in: {
            $add: [
              "$$value",
              {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$$this.processingStatus", "PENDING"] },
                      { $ne: [{ $ifNull: ["$$this.actualGrams", null] }, null] },
                    ],
                  },
                  "$$this.actualGrams",
                  0,
                ],
              },
            ],
          },
        },
      },
    },
  };
}

/** Reusable category-distribution facet pipeline (after `isCollected`). */
function categoryDistributionFacet(): PipelineStage.FacetPipelineStage[] {
  return [
    { $match: { isCollected: true } },
    { $unwind: "$items" },
    { $match: { "items.actualGrams": { $gt: 0 } } },
    {
      $group: {
        _id: {
          categoryId: "$items.category",
          name: "$items.categorySnapshot.name",
          slug: "$items.categorySnapshot.slug",
        },
        actualGrams: { $sum: "$items.actualGrams" },
        requestIds: { $addToSet: "$_id" },
      },
    },
    {
      $project: {
        _id: 0,
        categoryId: {
          $cond: [
            { $eq: [{ $ifNull: ["$_id.categoryId", null] }, null] },
            null,
            { $toString: "$_id.categoryId" },
          ],
        },
        categoryName: "$_id.name",
        categorySlug: "$_id.slug",
        actualGrams: 1,
        requestCount: { $size: "$requestIds" },
      },
    },
    { $sort: { actualGrams: -1, categoryName: 1 } },
  ];
}

interface RecentRequestRow {
  _id: ObjectId;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  itemCount: number;
  totalEstimatedGrams: number;
  preferredDate: string;
  preferredTimeSlot: PickupTimeSlot;
  createdAt: Date;
  updatedAt: Date;
}

/** Customer dashboard: all figures pinned to the signed-in customer. */
export async function getCustomerDashboard(
  userId: string,
  now: Date = new Date(),
): Promise<CustomerDashboardDto> {
  const customerId = toObjectId(userId);
  const months = recentDhakaMonths(DASHBOARD_MONTH_WINDOW, now);
  const start = monthWindowStart(months);

  interface CustomerFacets {
    cards: Array<{
      totalRequests: number;
      pendingRequests: number;
      scheduledPickups: number;
      completedRequests: number;
      totalWasteCollectedGrams: number;
    }>;
    status: Array<{ _id: string; count: number }>;
    monthly: Array<{ _id: string; count: number }>;
  }

  const [requestFacets, paymentTotals, recentRows] = await Promise.all([
    CollectionRequestModel.aggregate<CustomerFacets>([
      { $match: { customer: customerId } },
      requestItemSumsStage(),
      {
        $facet: {
          cards: [
            {
              $group: {
                _id: null,
                totalRequests: { $sum: 1 },
                pendingRequests: {
                  $sum: {
                    $cond: [
                      { $in: ["$status", ["REQUESTED", "APPROVED"]] },
                      1,
                      0,
                    ],
                  },
                },
                scheduledPickups: {
                  $sum: { $cond: [{ $eq: ["$status", "SCHEDULED"] }, 1, 0] },
                },
                completedRequests: {
                  $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
                },
                totalWasteCollectedGrams: {
                  $sum: {
                    $cond: ["$isCollected", "$itemsActualGrams", 0],
                  },
                },
              },
            },
          ],
          status: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
          monthly: [
            { $match: { createdAt: { $gte: start } } },
            {
              $group: {
                _id: monthBucket("$createdAt"),
                count: { $sum: 1 },
              },
            },
          ],
        },
      },
    ]),
    PaymentModel.aggregate<{ totalAmountPaidPoisha: number }>([
      { $match: { customer: customerId, status: "SUCCESS" } },
      {
        $group: {
          _id: null,
          totalAmountPaidPoisha: { $sum: "$amountPoisha" },
        },
      },
    ]),
    CollectionRequestModel.aggregate<RecentRequestRow>([
      { $match: { customer: customerId } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: 5 },
      {
        $project: {
          requestNumber: 1,
          status: 1,
          paymentStatus: 1,
          estimatedFeePoisha: 1,
          finalFeePoisha: { $ifNull: ["$finalFeePoisha", null] },
          itemCount: { $size: { $ifNull: ["$items", []] } },
          totalEstimatedGrams: {
            $reduce: {
              input: { $ifNull: ["$items", []] },
              initialValue: 0,
              in: {
                $add: ["$$value", { $ifNull: ["$$this.estimatedGrams", 0] }],
              },
            },
          },
          preferredDate: "$pickup.preferredDate",
          preferredTimeSlot: "$pickup.preferredTimeSlot",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    ]),
  ]);

  const facets = requestFacets[0];
  const cards = facets?.cards[0];
  const totalAmountPaidPoisha = Number(paymentTotals[0]?.totalAmountPaidPoisha ?? 0);

  return {
    generatedAt: now.toISOString(),
    cards: {
      totalRequests: Number(cards?.totalRequests ?? 0),
      pendingRequests: Number(cards?.pendingRequests ?? 0),
      scheduledPickups: Number(cards?.scheduledPickups ?? 0),
      completedRequests: Number(cards?.completedRequests ?? 0),
      totalWasteCollectedGrams: Number(cards?.totalWasteCollectedGrams ?? 0),
      totalAmountPaidPoisha,
    },
    statusOverview: fillStatusCounts(facets?.status ?? []),
    monthlyRequests: fillMonthlyCount(months, facets?.monthly ?? []),
    recentRequests: recentRows.map((row) => ({
      id: row._id.toString(),
      requestNumber: row.requestNumber,
      status: row.status,
      paymentStatus: row.paymentStatus,
      estimatedFeePoisha: Number(row.estimatedFeePoisha),
      finalFeePoisha:
        row.finalFeePoisha === null || row.finalFeePoisha === undefined
          ? null
          : Number(row.finalFeePoisha),
      itemCount: Number(row.itemCount ?? 0),
      totalEstimatedGrams: Number(row.totalEstimatedGrams ?? 0),
      preferredDate: row.preferredDate,
      preferredTimeSlot: row.preferredTimeSlot,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    })),
  };
}

/** Operator dashboard: all figures pinned to the signed-in operator's assignments. */
export async function getOperatorDashboard(
  userId: string,
  now: Date = new Date(),
): Promise<OperatorDashboardDto> {
  const operatorId = toObjectId(userId);
  const months = recentDhakaMonths(DASHBOARD_MONTH_WINDOW, now);
  const start = monthWindowStart(months);

  interface OperatorFacets {
    cards: Array<{
      totalAssignedRequests: number;
      newAssignedRequests: number;
      scheduledPickups: number;
      collectedRequests: number;
      completedRequests: number;
      totalCollectedGrams: number;
    }>;
    status: Array<{ _id: string; count: number }>;
    monthlyCollections: Array<{
      _id: string;
      collectedRequests: number;
      collectedGrams: number;
    }>;
    categories: Array<{
      categoryId: string | null;
      categoryName: string;
      categorySlug: string;
      actualGrams: number;
      requestCount: number;
    }>;
  }

  const requestFacets = await CollectionRequestModel.aggregate<OperatorFacets>([
    { $match: { operator: operatorId } },
    requestItemSumsStage(),
    {
      $facet: {
        cards: [
          {
            $group: {
              _id: null,
              totalAssignedRequests: { $sum: 1 },
              newAssignedRequests: {
                $sum: { $cond: [{ $eq: ["$status", "APPROVED"] }, 1, 0] },
              },
              scheduledPickups: {
                $sum: { $cond: [{ $eq: ["$status", "SCHEDULED"] }, 1, 0] },
              },
              collectedRequests: {
                $sum: { $cond: ["$isCollected", 1, 0] },
              },
              completedRequests: {
                $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
              },
              totalCollectedGrams: {
                $sum: { $cond: ["$isCollected", "$itemsActualGrams", 0] },
              },
            },
          },
        ],
        status: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
        monthlyCollections: [
          {
            $match: {
              isCollected: true,
              "collection.collectedAt": { $gte: start },
            },
          },
          {
            $group: {
              _id: monthBucket("$collection.collectedAt"),
              collectedRequests: { $sum: 1 },
              collectedGrams: { $sum: "$itemsActualGrams" },
            },
          },
        ],
        categories: categoryDistributionFacet(),
      },
    },
  ]);

  const facets = requestFacets[0];
  const cards = facets?.cards[0];

  return {
    generatedAt: now.toISOString(),
    cards: {
      totalAssignedRequests: Number(cards?.totalAssignedRequests ?? 0),
      newAssignedRequests: Number(cards?.newAssignedRequests ?? 0),
      scheduledPickups: Number(cards?.scheduledPickups ?? 0),
      collectedRequests: Number(cards?.collectedRequests ?? 0),
      completedRequests: Number(cards?.completedRequests ?? 0),
      totalCollectedGrams: Number(cards?.totalCollectedGrams ?? 0),
    },
    statusOverview: fillStatusCounts(facets?.status ?? []),
    monthlyCollections: fillMonthlyCollections(
      months,
      facets?.monthlyCollections ?? [],
    ),
    categoryDistribution: (facets?.categories ?? []).map((row) => ({
      categoryId: row.categoryId ?? null,
      categoryName: row.categoryName,
      categorySlug: row.categorySlug,
      actualGrams: Number(row.actualGrams ?? 0),
      requestCount: Number(row.requestCount ?? 0),
    })),
  };
}

/** Admin dashboard: platform-wide figures with no user scoping. */
export async function getAdminDashboard(
  now: Date = new Date(),
): Promise<AdminDashboardDto> {
  const months = recentDhakaMonths(DASHBOARD_MONTH_WINDOW, now);
  const start = monthWindowStart(months);
  const users = authUserCollection(getDatabase());

  interface AdminRequestFacets {
    cards: Array<{
      totalRequests: number;
      pendingRequests: number;
      scheduledPickups: number;
      completedRequests: number;
      totalWasteCollectedGrams: number;
      recyclableGrams: number;
      nonRecyclableGrams: number;
      awaitingProcessingGrams: number;
    }>;
    status: Array<{ _id: string; count: number }>;
    monthlyRequests: Array<{ _id: string; count: number }>;
    monthlyWaste: Array<{
      _id: string;
      collectedRequests: number;
      collectedGrams: number;
      recyclableGrams: number;
      nonRecyclableGrams: number;
    }>;
    categories: Array<{
      categoryId: string | null;
      categoryName: string;
      categorySlug: string;
      actualGrams: number;
      requestCount: number;
    }>;
    areaStats: Array<{
      serviceAreaId: string;
      name: string;
      city: string;
      requestCount: number;
      collectedRequests: number;
      collectedGrams: number;
    }>;
  }

  interface AdminPaymentFacets {
    totals: Array<{ totalRevenuePoisha: number }>;
    monthly: Array<{
      _id: string;
      amountPoisha: number;
      paymentCount: number;
    }>;
    areas: Array<{
      serviceAreaId: string;
      name: string;
      city: string;
      revenuePoisha: number;
    }>;
  }

  const [
    totalCustomers,
    totalOperators,
    activeOperators,
    requestFacets,
    paymentFacets,
    centerPerformance,
  ] = await Promise.all([
    users.countDocuments({ role: "customer" }),
    users.countDocuments({ role: "operator" }),
    users.countDocuments({ role: "operator", disabledAt: null }),
    CollectionRequestModel.aggregate<AdminRequestFacets>([
      requestItemSumsStage(),
      {
        $facet: {
          cards: [
            {
              $group: {
                _id: null,
                totalRequests: { $sum: 1 },
                pendingRequests: {
                  $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, 1, 0] },
                },
                scheduledPickups: {
                  $sum: { $cond: [{ $eq: ["$status", "SCHEDULED"] }, 1, 0] },
                },
                completedRequests: {
                  $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
                },
                totalWasteCollectedGrams: {
                  $sum: { $cond: ["$isCollected", "$itemsActualGrams", 0] },
                },
                recyclableGrams: { $sum: "$processedRecyclableGrams" },
                nonRecyclableGrams: { $sum: "$processedNonRecyclableGrams" },
                awaitingProcessingGrams: {
                  $sum: {
                    $cond: ["$isCollected", "$awaitingProcessingGrams", 0],
                  },
                },
              },
            },
          ],
          status: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
          monthlyRequests: [
            { $match: { createdAt: { $gte: start } } },
            {
              $group: {
                _id: monthBucket("$createdAt"),
                count: { $sum: 1 },
              },
            },
          ],
          monthlyWaste: [
            {
              $match: {
                isCollected: true,
                "collection.collectedAt": { $gte: start },
              },
            },
            {
              $group: {
                _id: monthBucket("$collection.collectedAt"),
                collectedRequests: { $sum: 1 },
                collectedGrams: { $sum: "$itemsActualGrams" },
                recyclableGrams: { $sum: "$processedRecyclableGrams" },
                nonRecyclableGrams: { $sum: "$processedNonRecyclableGrams" },
              },
            },
          ],
          categories: categoryDistributionFacet(),
          areaStats: [
            {
              $group: {
                _id: {
                  id: "$serviceArea.id",
                  name: "$serviceArea.name",
                  city: "$serviceArea.city",
                },
                requestCount: { $sum: 1 },
                collectedRequests: {
                  $sum: { $cond: ["$isCollected", 1, 0] },
                },
                collectedGrams: {
                  $sum: { $cond: ["$isCollected", "$itemsActualGrams", 0] },
                },
              },
            },
            {
              $project: {
                _id: 0,
                serviceAreaId: {
                  $cond: [
                    { $eq: [{ $ifNull: ["$_id.id", null] }, null] },
                    "",
                    { $toString: "$_id.id" },
                  ],
                },
                name: "$_id.name",
                city: "$_id.city",
                requestCount: 1,
                collectedRequests: 1,
                collectedGrams: 1,
              },
            },
          ],
        },
      },
    ]),
    PaymentModel.aggregate<AdminPaymentFacets>([
      { $match: { status: "SUCCESS" } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                totalRevenuePoisha: { $sum: "$amountPoisha" },
              },
            },
          ],
          monthly: [
            { $match: { verifiedAt: { $gte: start } } },
            {
              $group: {
                _id: monthBucket("$verifiedAt"),
                amountPoisha: { $sum: "$amountPoisha" },
                paymentCount: { $sum: 1 },
              },
            },
          ],
          areas: [
            {
              $lookup: {
                from: "collectionrequests",
                localField: "request",
                foreignField: "_id",
                as: "requestDoc",
              },
            },
            { $unwind: "$requestDoc" },
            {
              $group: {
                _id: {
                  id: "$requestDoc.serviceArea.id",
                  name: "$requestDoc.serviceArea.name",
                  city: "$requestDoc.serviceArea.city",
                },
                revenuePoisha: { $sum: "$amountPoisha" },
              },
            },
            {
              $project: {
                _id: 0,
                serviceAreaId: {
                  $cond: [
                    { $eq: [{ $ifNull: ["$_id.id", null] }, null] },
                    "",
                    { $toString: "$_id.id" },
                  ],
                },
                name: "$_id.name",
                city: "$_id.city",
                revenuePoisha: 1,
              },
            },
          ],
        },
      },
    ]),
    CollectionRequestModel.aggregate<AdminCenterPerformanceRow>([
      { $match: { "items.processingStatus": "PROCESSED" } },
      { $unwind: "$items" },
      { $match: { "items.processingStatus": "PROCESSED" } },
      {
        $group: {
          _id: {
            centerId: { $ifNull: ["$items.recyclingCenter.id", null] },
            name: { $ifNull: ["$items.recyclingCenter.name", "Unassigned"] },
            address: { $ifNull: ["$items.recyclingCenter.address", null] },
          },
          processedItemCount: { $sum: 1 },
          requestIds: { $addToSet: "$_id" },
          recyclableGrams: {
            $sum: { $ifNull: ["$items.recyclableGrams", 0] },
          },
          nonRecyclableGrams: {
            $sum: { $ifNull: ["$items.nonRecyclableGrams", 0] },
          },
        },
      },
      {
        $project: {
          _id: 0,
          centerId: {
            $cond: [
              { $eq: [{ $ifNull: ["$_id.centerId", null] }, null] },
              null,
              { $toString: "$_id.centerId" },
            ],
          },
          name: "$_id.name",
          address: "$_id.address",
          processedItemCount: 1,
          processedRequestCount: { $size: "$requestIds" },
          recyclableGrams: 1,
          nonRecyclableGrams: 1,
          processedGrams: { $add: ["$recyclableGrams", "$nonRecyclableGrams"] },
        },
      },
      {
        $addFields: {
          recyclableRate: {
            $cond: [
              { $gt: ["$processedGrams", 0] },
              { $round: [{ $divide: ["$recyclableGrams", "$processedGrams"] }, 4] },
              0,
            ],
          },
        },
      },
      { $sort: { processedGrams: -1, name: 1 } },
    ]),
  ]);

  const facets = requestFacets[0];
  const cards = facets?.cards[0];
  const payments = paymentFacets[0];
  const totalRevenuePoisha = Number(payments?.totals[0]?.totalRevenuePoisha ?? 0);
  const recyclableGrams = Number(cards?.recyclableGrams ?? 0);
  const nonRecyclableGrams = Number(cards?.nonRecyclableGrams ?? 0);

  const areaMap = new Map<string, AdminAreaWiseRow>();
  function areaKey(id: string, name: string, city: string) {
    return `${id}\u0000${name}\u0000${city}`;
  }
  for (const row of facets?.areaStats ?? []) {
    areaMap.set(areaKey(row.serviceAreaId, row.name, row.city), {
      serviceAreaId: row.serviceAreaId,
      name: row.name,
      city: row.city,
      requestCount: Number(row.requestCount ?? 0),
      collectedRequests: Number(row.collectedRequests ?? 0),
      collectedGrams: Number(row.collectedGrams ?? 0),
      revenuePoisha: 0,
    });
  }
  for (const row of payments?.areas ?? []) {
    const key = areaKey(row.serviceAreaId, row.name, row.city);
    const existing = areaMap.get(key);
    if (existing) {
      existing.revenuePoisha = Number(row.revenuePoisha ?? 0);
    } else {
      areaMap.set(key, {
        serviceAreaId: row.serviceAreaId,
        name: row.name,
        city: row.city,
        requestCount: 0,
        collectedRequests: 0,
        collectedGrams: 0,
        revenuePoisha: Number(row.revenuePoisha ?? 0),
      });
    }
  }
  const areaWise = Array.from(areaMap.values()).sort((a, b) => {
    if (b.requestCount !== a.requestCount) return b.requestCount - a.requestCount;
    if (b.revenuePoisha !== a.revenuePoisha) {
      return b.revenuePoisha - a.revenuePoisha;
    }
    return a.name.localeCompare(b.name);
  });

  return {
    generatedAt: now.toISOString(),
    cards: {
      totalCustomers: Number(totalCustomers),
      totalOperators: Number(totalOperators),
      activeOperators: Number(activeOperators),
      totalRequests: Number(cards?.totalRequests ?? 0),
      pendingRequests: Number(cards?.pendingRequests ?? 0),
      scheduledPickups: Number(cards?.scheduledPickups ?? 0),
      completedRequests: Number(cards?.completedRequests ?? 0),
      totalWasteCollectedGrams: Number(cards?.totalWasteCollectedGrams ?? 0),
      totalRecycledGrams: recyclableGrams,
      totalRevenuePoisha,
    },
    recyclingBreakdown: {
      processedGrams: recyclableGrams + nonRecyclableGrams,
      recyclableGrams,
      nonRecyclableGrams,
      awaitingProcessingGrams: Number(cards?.awaitingProcessingGrams ?? 0),
    },
    statusDistribution: fillStatusCounts(facets?.status ?? []),
    monthlyRequests: fillMonthlyCount(months, facets?.monthlyRequests ?? []),
    monthlyRevenue: fillMonthlyRevenue(months, payments?.monthly ?? []),
    monthlyWaste: fillMonthlyWaste(months, facets?.monthlyWaste ?? []),
    categoryDistribution: (facets?.categories ?? []).map((row) => ({
      categoryId: row.categoryId ?? null,
      categoryName: row.categoryName,
      categorySlug: row.categorySlug,
      actualGrams: Number(row.actualGrams ?? 0),
      requestCount: Number(row.requestCount ?? 0),
    })),
    areaWise,
    centerPerformance: centerPerformance.map((row) => ({
      centerId: row.centerId ?? null,
      name: row.name,
      address: row.address ?? null,
      processedItemCount: Number(row.processedItemCount ?? 0),
      processedRequestCount: Number(row.processedRequestCount ?? 0),
      processedGrams: Number(row.processedGrams ?? 0),
      recyclableGrams: Number(row.recyclableGrams ?? 0),
      nonRecyclableGrams: Number(row.nonRecyclableGrams ?? 0),
      recyclableRate: Number(row.recyclableRate ?? 0),
    })),
  };
}
