import { AppError } from "../lib/errors.js";
import {
  WasteCategoryModel,
  CATEGORY_SLUG_PATTERN,
  type CategoryImage,
  type WasteCategoryDocument,
} from "../models/waste-category.js";
import {
  ServiceAreaModel,
  type ServiceAreaDocument,
} from "../models/service-area.js";
import { CollectionRequestModel } from "../models/collection-request.js";

export interface PublicCategoryDto {
  id: string;
  name: string;
  slug: string;
  description: string;
  image: CategoryImage;
  acceptedExamples: string[];
  pricePerKgPoisha: number;
}

export interface PublicAreaDto {
  id: string;
  name: string;
  city: string;
  description: string;
}

/** Lean row with the Mongo identity field used by the DTO mappers. */
type WithId<T> = T & { _id: { toString(): string } };

function toPublicCategoryDto(
  category: WithId<WasteCategoryDocument>,
): PublicCategoryDto {
  return {
    id: category._id.toString(),
    name: category.name,
    slug: category.slug,
    description: category.description,
    image: {
      url: category.image.url,
      publicId: category.image.publicId,
    },
    acceptedExamples: [...category.acceptedExamples],
    pricePerKgPoisha: category.pricePerKgPoisha,
  };
}

function toPublicAreaDto(area: WithId<ServiceAreaDocument>): PublicAreaDto {
  return {
    id: area._id.toString(),
    name: area.name,
    city: area.city,
    description: area.description,
  };
}

/** Active, non-deleted categories in stable creation order (public catalog). */
export async function listActiveCategories(): Promise<PublicCategoryDto[]> {
  const records = await WasteCategoryModel.find({ active: true, deletedAt: null })
    .sort({ createdAt: 1, _id: 1 })
    .lean<WithId<WasteCategoryDocument>[]>();
  return records.map(toPublicCategoryDto);
}

/**
 * One active, non-deleted category by slug. Missing, inactive, deleted and
 * malformed slugs all produce the same 404 so inactive rows stay hidden.
 */
export async function getActiveCategoryBySlug(
  slug: string,
): Promise<PublicCategoryDto> {
  if (!CATEGORY_SLUG_PATTERN.test(slug)) {
    throw new AppError(404, "CATEGORY_NOT_FOUND", "That waste category is not available.");
  }
  const record = await WasteCategoryModel.findOne({
    slug,
    active: true,
    deletedAt: null,
  }).lean<WithId<WasteCategoryDocument> | null>();
  if (!record) {
    throw new AppError(404, "CATEGORY_NOT_FOUND", "That waste category is not available.");
  }
  return toPublicCategoryDto(record);
}

/** Active, non-deleted service areas in stable city/name order. */
export async function listActiveAreas(): Promise<PublicAreaDto[]> {
  const records = await ServiceAreaModel.find({ active: true, deletedAt: null })
    .sort({ city: 1, name: 1, _id: 1 })
    .lean<WithId<ServiceAreaDocument>[]>();
  return records.map(toPublicAreaDto);
}

export interface PublicImpactDto {
  /** Verified collected weight across all handovers (integer grams). */
  collectedGrams: number;
  /** Processed recyclable weight recorded at recycling centres (integer grams). */
  recycledGrams: number;
  /** Requests fully completed after payment and recycling. */
  completedPickups: number;
  /** Distinct customers with at least one completed pickup. */
  householdsServed: number;
  /** Active service areas currently open for collection. */
  activePickupAreas: number;
}

interface PublicImpactAggregate {
  collectedGrams?: number;
  recycledGrams?: number;
  completedPickups?: number;
  households?: unknown[];
}

/**
 * Aggregate-only public impact totals. No customer, address or request-level
 * data leaves this function; figures come straight from MongoDB records so the
 * marketing counters can never drift from actual operations.
 */
export async function getPublicImpact(): Promise<PublicImpactDto> {
  const [rows, activePickupAreas] = await Promise.all([
    CollectionRequestModel.aggregate<PublicImpactAggregate>([
      {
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
        },
      },
      {
        $group: {
          _id: null,
          collectedGrams: {
            $sum: {
              $cond: ["$isCollected", "$itemsActualGrams", 0],
            },
          },
          recycledGrams: { $sum: "$processedRecyclableGrams" },
          completedPickups: {
            $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
          },
          households: {
            $addToSet: {
              $cond: [{ $eq: ["$status", "COMPLETED"] }, "$customer", null],
            },
          },
        },
      },
      {
        $project: {
          _id: 0,
          collectedGrams: { $ifNull: ["$collectedGrams", 0] },
          recycledGrams: { $ifNull: ["$recycledGrams", 0] },
          completedPickups: { $ifNull: ["$completedPickups", 0] },
          households: {
            $filter: {
              input: { $ifNull: ["$households", []] },
              as: "household",
              cond: { $ne: ["$$household", null] },
            },
          },
        },
      },
    ]),
    ServiceAreaModel.countDocuments({ active: true, deletedAt: null }),
  ]);

  const summary = rows[0];
  return {
    collectedGrams: Number(summary?.collectedGrams ?? 0),
    recycledGrams: Number(summary?.recycledGrams ?? 0),
    completedPickups: Number(summary?.completedPickups ?? 0),
    householdsServed: Array.isArray(summary?.households)
      ? summary.households.length
      : 0,
    activePickupAreas,
  };
}
