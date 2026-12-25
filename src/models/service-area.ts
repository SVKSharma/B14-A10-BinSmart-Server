import mongoose, { Schema, model, type Model } from "mongoose";

export const SERVICE_AREA_NAME_MAX = 100;
export const SERVICE_AREA_CITY_MAX = 100;
export const SERVICE_AREA_DESCRIPTION_MAX = 1_000;

export interface ServiceAreaDocument {
  name: string;
  city: string;
  description: string;
  active: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const serviceAreaSchema = new Schema<ServiceAreaDocument>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: SERVICE_AREA_NAME_MAX,
    },
    city: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: SERVICE_AREA_CITY_MAX,
    },
    description: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: SERVICE_AREA_DESCRIPTION_MAX,
    },
    active: { type: Boolean, required: true, default: true },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "serviceareas",
    versionKey: false,
  },
);

// Deleted areas release their name/city pair; live rows stay unique.
serviceAreaSchema.index(
  { name: 1, city: 1 },
  {
    unique: true,
    partialFilterExpression: { deletedAt: { $type: "null" } },
  },
);
serviceAreaSchema.index({ active: 1, deletedAt: 1, city: 1, name: 1 });

export const ServiceAreaModel: Model<ServiceAreaDocument> =
  (mongoose.models.ServiceArea as Model<ServiceAreaDocument> | undefined) ??
  model<ServiceAreaDocument>("ServiceArea", serviceAreaSchema, "serviceareas");
