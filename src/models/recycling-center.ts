import mongoose, { Schema, model, type Model } from "mongoose";

export const RECYCLING_CENTER_NAME_MAX = 120;
export const RECYCLING_CENTER_ADDRESS_MAX = 300;
export const RECYCLING_CENTER_DESCRIPTION_MAX = 1_000;

export interface RecyclingCenterDocument {
  name: string;
  address: string;
  description: string;
  active: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const recyclingCenterSchema = new Schema<RecyclingCenterDocument>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: RECYCLING_CENTER_NAME_MAX,
    },
    address: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: RECYCLING_CENTER_ADDRESS_MAX,
    },
    description: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: RECYCLING_CENTER_DESCRIPTION_MAX,
    },
    active: { type: Boolean, required: true, default: true },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "recyclingcenters",
    versionKey: false,
  },
);

// Deleted centers release their name; live rows stay unique.
recyclingCenterSchema.index(
  { name: 1 },
  {
    unique: true,
    partialFilterExpression: { deletedAt: { $type: "null" } },
  },
);
recyclingCenterSchema.index({ active: 1, deletedAt: 1, name: 1 });

export const RecyclingCenterModel: Model<RecyclingCenterDocument> =
  (mongoose.models.RecyclingCenter as Model<RecyclingCenterDocument> | undefined) ??
  model<RecyclingCenterDocument>(
    "RecyclingCenter",
    recyclingCenterSchema,
    "recyclingcenters",
  );
