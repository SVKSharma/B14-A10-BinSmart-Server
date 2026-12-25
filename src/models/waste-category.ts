import mongoose, { Schema, model, type Model } from "mongoose";

export const CATEGORY_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CATEGORY_NAME_MAX = 80;
export const CATEGORY_SLUG_MAX = 80;
export const CATEGORY_DESCRIPTION_MAX = 1_000;
export const CATEGORY_ACCEPTED_EXAMPLES_MIN = 1;
export const CATEGORY_ACCEPTED_EXAMPLES_MAX = 8;
export const CATEGORY_ACCEPTED_EXAMPLE_MAX = 120;
export const CATEGORY_PRICE_PER_KG_MAX_POISHA = 10_000_000;

export interface CategoryImage {
  url: string;
  publicId: string;
}

export interface WasteCategoryDocument {
  name: string;
  slug: string;
  description: string;
  image: CategoryImage;
  acceptedExamples: string[];
  /** Integer poisha per kilogram (BDT × 100). */
  pricePerKgPoisha: number;
  active: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const categoryImageSchema = new Schema<CategoryImage>(
  {
    url: { type: String, required: true, trim: true, maxlength: 2048 },
    publicId: { type: String, required: true, trim: true, maxlength: 128 },
  },
  { _id: false },
);

const wasteCategorySchema = new Schema<WasteCategoryDocument>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: CATEGORY_NAME_MAX,
    },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 1,
      maxlength: CATEGORY_SLUG_MAX,
      match: CATEGORY_SLUG_PATTERN,
    },
    description: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: CATEGORY_DESCRIPTION_MAX,
    },
    image: { type: categoryImageSchema, required: true },
    acceptedExamples: {
      type: [
        {
          type: String,
          required: true,
          trim: true,
          minlength: 1,
          maxlength: CATEGORY_ACCEPTED_EXAMPLE_MAX,
        },
      ],
      required: true,
      validate: {
        validator: (examples: string[]) =>
          examples.length >= CATEGORY_ACCEPTED_EXAMPLES_MIN &&
          examples.length <= CATEGORY_ACCEPTED_EXAMPLES_MAX,
        message: `Accepted examples must have between ${CATEGORY_ACCEPTED_EXAMPLES_MIN} and ${CATEGORY_ACCEPTED_EXAMPLES_MAX} entries`,
      },
    },
    pricePerKgPoisha: {
      type: Number,
      required: true,
      min: 1,
      max: CATEGORY_PRICE_PER_KG_MAX_POISHA,
      validate: {
        validator: Number.isInteger,
        message: "Price per kg must be an integer number of poisha",
      },
    },
    active: { type: Boolean, required: true, default: true },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "wastecategories",
    versionKey: false,
  },
);

// A deleted category releases its slug; live rows must stay unique.
wasteCategorySchema.index(
  { slug: 1 },
  {
    unique: true,
    partialFilterExpression: { deletedAt: { $type: "null" } },
  },
);
wasteCategorySchema.index({ active: 1, deletedAt: 1, createdAt: 1, _id: 1 });

export const WasteCategoryModel: Model<WasteCategoryDocument> =
  (mongoose.models.WasteCategory as Model<WasteCategoryDocument> | undefined) ??
  model<WasteCategoryDocument>(
    "WasteCategory",
    wasteCategorySchema,
    "wastecategories",
  );
