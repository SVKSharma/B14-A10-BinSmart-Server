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
