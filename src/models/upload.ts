import mongoose, { Schema, model, type Model, type Types } from "mongoose";

export const UPLOAD_PURPOSES = [
  "category",
  "profile",
  "operator-profile",
  "waste",
  "collection-proof",
] as const;

export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export const UPLOAD_FORMATS = ["jpg", "png", "webp"] as const;

export type UploadFormat = (typeof UPLOAD_FORMATS)[number];

export interface UploadAttachment {
  /** Business record kind, e.g. `category`, `user`, `request-item`. */
  kind: string;
  id: Types.ObjectId;
  at: Date;
}

export interface UploadDocument {
  owner: Types.ObjectId;
  purpose: UploadPurpose;
  /** Direct CDN image URL at ImgBB (`i.ibb.co`). */
  url: string;
  /** ImgBB image id; used as the stable provider asset identifier. */
  publicId: string;
  /** Manual-cleanup web link returned by ImgBB. Never exposed to clients. */
  deleteUrl?: string | null;
  bytes: number;
  format: UploadFormat;
  width: number;
  height: number;
  attachedTo?: UploadAttachment | null;
  orphanedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const attachmentSchema = new Schema<UploadAttachment>(
  {
    kind: { type: String, required: true, minlength: 1, maxlength: 40 },
    id: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true, default: Date.now },
  },
  { _id: false },
);

const uploadSchema = new Schema<UploadDocument>(
  {
    owner: { type: Schema.Types.ObjectId, required: true, ref: "User" },
    purpose: { type: String, required: true, enum: UPLOAD_PURPOSES },
    url: { type: String, required: true, maxlength: 2048 },
    publicId: { type: String, required: true, maxlength: 128 },
    deleteUrl: { type: String, default: null, maxlength: 2048 },
    bytes: { type: Number, required: true, min: 1 },
    format: { type: String, required: true, enum: UPLOAD_FORMATS },
    width: { type: Number, required: true, min: 1 },
    height: { type: Number, required: true, min: 1 },
    attachedTo: { type: attachmentSchema, default: null },
    orphanedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "uploads",
    versionKey: false,
  },
);

uploadSchema.index({ owner: 1, createdAt: -1 });
uploadSchema.index({ publicId: 1 });
uploadSchema.index({ purpose: 1, orphanedAt: 1 });
uploadSchema.index({ "attachedTo.kind": 1, "attachedTo.id": 1 });

export const UploadModel: Model<UploadDocument> =
  (mongoose.models.Upload as Model<UploadDocument> | undefined) ??
  model<UploadDocument>("Upload", uploadSchema, "uploads");
