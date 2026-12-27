import { ObjectId, type Db } from "mongodb";
import request from "supertest";
import { bearerFromSessionCookie } from "./helpers/auth.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { getAuth, resetAuthRuntime } from "../src/config/auth.js";
import { connectDatabase, disconnectDatabase, getDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { ImgbbError, type ImgbbUploadResult } from "../src/services/imgbb.js";
import {
  attachUpload,
  findOwnedUpload,
  markUploadOrphaned,
  type UploadRecord,
} from "../src/services/uploads.js";

const ORIGIN = env.clientUrl;

// Tiny valid fixtures generated offline.
const PNG_4X4 =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGMUjXNmgAEmBiSAmwMAJGIAvjB4IMQAAAAASUVORK5CYII=";
const JPEG_4X4 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDhKKKKR4J//9k=";
const WEBP_4X4 =
  "UklGRjAAAABXRUJQVlA4ICQAAABQAQCdASoEAAQAAUAmJaAABAAAAP71iL//+LQ/t5/wa2lAAAA=";
const GIF_1X1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

type UploadImageHandler = NonNullable<
  Parameters<typeof createApp>[0]
>["uploadImage"];

type FakeUpload = ReturnType<
  typeof vi.fn<(image: unknown) => Promise<ImgbbUploadResult>>
>;

let db: Db;
let fakeUpload: FakeUpload;
let app: ReturnType<typeof createApp>;
let uploadCounter = 0;

const GOOD_REMOTE: ImgbbUploadResult = {
  id: "img_2ndCYJK",
  url: "https://i.ibb.co/98W13PY/c1f64245afb2.png",
  deleteUrl: "https://ibb.co/2ndCYJK/670a7e48ddcb85ac340c717a41047e5c",
  width: 640,
  height: 480,
  size: 2048,
};

function defaultFakeUpload() {
  return vi.fn(async (_image: unknown) => {
    uploadCounter += 1;
    return { ...GOOD_REMOTE, id: `img_${uploadCounter}` };
  });
}

function createEventfulApp(
  uploadImpl: FakeUpload,
  uploadRateLimit: { windowMs?: number; limit?: number } = { limit: 10_000 },
) {
  return createApp({
    rateLimit: { limit: 10_000, windowMs: 60_000 },
    uploadImage: uploadImpl as unknown as UploadImageHandler,
    uploadRateLimit,
  });
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw;
  return typeof raw === "string" ? [raw] : [];
}

function sessionCookie(res: request.Response): string {
  const raw = setCookies(res).find((c) => c.startsWith("binsmart.session_token=")) ?? "";
  return raw.split(";")[0] ?? "";
}

let emailCounter = 0;
function nextEmail(prefix = "uploader"): string {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.com`;
}

async function signUp(overrides: Record<string, unknown> = {}) {
  const body = {
    name: "Upload Tester",
    email: nextEmail(),
    password: "SI_SECRET_PASSWORD_UPLOAD1",
    phone: "01712345678",
    ...overrides,
  };
  const res = await request(app)
    .post("/api/auth/sign-up/email")
    .set("Origin", ORIGIN)
    .send(body);
  return { res, email: String(body.email).toLowerCase(), userId: String(res.body.user?.id ?? "") };
}

async function createUserWithRole(
  role: "customer" | "operator" | "admin",
  overrides: Record<string, unknown> = {},
) {
  const created = await signUp(overrides);
  expect(created.res.status).toBe(200);
  const cookie = sessionCookie(created.res);
  expect(cookie).toContain("binsmart.session_token=");
  if (role !== "customer") {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(created.userId) }, { $set: { role } });
  }
  const auth = await bearerFromSessionCookie(app, cookie);
  return { ...created, cookie: auth };
}

async function createGoogleStyleCustomer() {
  const email = nextEmail("google");
  const userId = new ObjectId();
  const now = new Date();
  await db.collection("user").insertOne({
    _id: userId,
    name: "Google User",
    email,
    emailVerified: true,
    image: null,
    role: "customer",
    phone: null,
    mustChangePassword: false,
    createdAt: now,
    updatedAt: now,
  });
  const context = await getAuth().$context;
  const googleStylePassword = "SI_SECRET_PASSWORD_6G3A4L7E";
  const password = await context.password.hash(googleStylePassword);
  await context.internalAdapter.linkAccount({
    userId: userId.toString(),
    providerId: "credential",
    accountId: userId.toString(),
    password,
  });
  const login = await request(app)
    .post("/api/auth/sign-in/email")
    .set("Origin", ORIGIN)
    .send({ email, password: googleStylePassword });
  expect(login.status).toBe(200);
  const auth = await bearerFromSessionCookie(app, sessionCookie(login));
  return { cookie: auth, userId: userId.toString(), email };
}

function uploadRequest(
  purpose: string | undefined,
  buffer: Buffer | null,
  options: {
    cookie?: string;
    filename?: string;
    contentType?: string;
    field?: string;
  } = {},
) {
  let req = request(app).post("/api/uploads").set("Accept", "application/json");
  if (options.cookie) req = req.set("Authorization", options.cookie);
  if (purpose !== undefined) req = req.field("purpose", purpose);
  if (buffer) {
    req = req.attach(options.field ?? "image", buffer, {
      filename: options.filename ?? "photo.png",
      contentType: options.contentType ?? "image/png",
    });
  }
  return req;
}

const IMAGE_BUFFERS = {
  png: () => Buffer.from(PNG_4X4, "base64"),
  jpg: () => Buffer.from(JPEG_4X4, "base64"),
  webp: () => Buffer.from(WEBP_4X4, "base64"),
};

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  fakeUpload = defaultFakeUpload() as unknown as FakeUpload;
  app = createEventfulApp(fakeUpload);
});

beforeEach(async () => {
  await Promise.all(
    ["user", "session", "account", "verification", "uploads"].map((name) =>
      db.collection(name).deleteMany({}),
    ),
  );
  fakeUpload = defaultFakeUpload() as unknown as FakeUpload;
  app = createEventfulApp(fakeUpload);
  uploadCounter = 0;
});

afterAll(async () => {
  await Promise.all(
    ["user", "session", "account", "verification", "uploads"].map((name) =>
      db.collection(name).deleteMany({}),
    ),
  );
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("POST /api/uploads authentication and purpose access", () => {
  it("rejects unauthenticated requests before parsing multipart bodies", async () => {
    const res = await uploadRequest("waste", IMAGE_BUFFERS.png(), {
      filename: "photo.png",
    });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    expect(fakeUpload).not.toHaveBeenCalled();
    expect(await db.collection("uploads").countDocuments({})).toBe(0);
  });

  it("uploads a customer waste image and stores the ImgBB asset record without leaking deleteUrl", async () => {
    const { cookie, userId } = await createUserWithRole("customer");
    const png = IMAGE_BUFFERS.png();

    const res = await uploadRequest("waste", png, { cookie, filename: "bin.png" });

    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(fakeUpload).toHaveBeenCalledTimes(1);
    const uploadedImage = fakeUpload.mock.calls[0]?.[0] as unknown as {
      buffer: Buffer;
      bytes: number;
      format: string;
      mime: string;
      width: number;
      height: number;
    };
    expect(uploadedImage).toMatchObject({
      bytes: png.length,
      format: "png",
      mime: "image/png",
      width: 4,
      height: 4,
    });

    expect(res.body.data).toMatchObject({
      purpose: "waste",
      url: "https://i.ibb.co/98W13PY/c1f64245afb2.png",
      publicId: "img_1",
      width: 4,
      height: 4,
      bytes: png.length,
      format: "png",
    });
    expect(typeof res.body.data.id).toBe("string");
    expect(typeof res.body.data.createdAt).toBe("string");
    expect(JSON.stringify(res.body)).not.toContain("deleteUrl");
    expect(JSON.stringify(res.body)).not.toContain("ibb.co/2ndCYJK");
    expect(JSON.stringify(res.body)).not.toContain("owner");

    const stored = await db.collection("uploads").findOne({ publicId: "img_1" });
    expect(stored).not.toBeNull();
    expect(String(stored?.owner)).toBe(userId);
    expect(stored).toMatchObject({
      purpose: "waste",
      url: "https://i.ibb.co/98W13PY/c1f64245afb2.png",
      deleteUrl: GOOD_REMOTE.deleteUrl,
      width: 4,
      height: 4,
      bytes: png.length,
      format: "png",
      attachedTo: null,
      orphanedAt: null,
    });
    expect(stored?._id.toString()).toBe(res.body.data.id);
  });

  it("accepts JPEG and WebP by content even when the client filename and MIME are misleading", async () => {
    const { cookie } = await createUserWithRole("customer");

    for (const [format, buffer] of [
      ["jpg", IMAGE_BUFFERS.jpg()],
      ["webp", IMAGE_BUFFERS.webp()],
    ] as const) {
      const res = await uploadRequest("waste", buffer, {
        cookie,
        filename: "photo.txt",
        contentType: "application/octet-stream",
      });
      expect(res.status).toBe(201);
      expect(res.body.data.format).toBe(format);
      expect(res.body.data.width).toBe(4);
      expect(res.body.data.height).toBe(4);
    }
    expect(await db.collection("uploads").countDocuments({})).toBe(2);
  });

  it.each([
    ["customer", "category"],
    ["customer", "operator-profile"],
    ["customer", "collection-proof"],
    ["operator", "waste"],
    ["operator", "category"],
    ["operator", "operator-profile"],
    ["admin", "waste"],
    ["admin", "collection-proof"],
  ] as const)(
    "rejects %s uploading purpose %s with 403 and never calls the image host",
    async (role, purpose) => {
      const { cookie } = await createUserWithRole(role);

      const res = await uploadRequest(purpose, IMAGE_BUFFERS.png(), { cookie });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
      expect(fakeUpload).not.toHaveBeenCalled();
      expect(await db.collection("uploads").countDocuments({})).toBe(0);
    },
  );

  it("allows every permitted role/purpose pair", async () => {
    const customer = await createUserWithRole("customer");
    const operator = await createUserWithRole("operator");
    const admin = await createUserWithRole("admin");

    for (const [cookie, purpose] of [
      [customer.cookie, "profile"],
      [operator.cookie, "profile"],
      [admin.cookie, "profile"],
      [admin.cookie, "category"],
      [admin.cookie, "operator-profile"],
      [operator.cookie, "collection-proof"],
    ] as const) {
      const res = await uploadRequest(purpose, IMAGE_BUFFERS.png(), { cookie });
      expect(res.status).toBe(201);
      expect(res.body.data.purpose).toBe(purpose);
    }
    expect(await db.collection("uploads").countDocuments({})).toBe(6);
  });

  it("blocks Google customers without phone onboarding from waste uploads but allows profile uploads", async () => {
    const { cookie } = await createGoogleStyleCustomer();

    const waste = await uploadRequest("waste", IMAGE_BUFFERS.png(), { cookie });
    expect(waste.status).toBe(403);
    expect(waste.body.error).toEqual({
      code: "PROFILE_INCOMPLETE",
      message: "Complete your phone number to continue.",
    });
    expect(fakeUpload).not.toHaveBeenCalled();

    const profile = await uploadRequest("profile", IMAGE_BUFFERS.png(), { cookie });
    expect(profile.status).toBe(201);
  });

  it("blocks operators who must change their temporary password", async () => {
    const { cookie, email } = await createUserWithRole("operator");
    await db
      .collection("user")
      .updateOne({ email }, { $set: { mustChangePassword: true } });

    const res = await uploadRequest("collection-proof", IMAGE_BUFFERS.png(), { cookie });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
    expect(fakeUpload).not.toHaveBeenCalled();
  });

  it("rejects disabled accounts immediately", async () => {
    const { cookie, email } = await createUserWithRole("customer");
    await db.collection("user").updateOne({ email }, { $set: { disabledAt: new Date() } });

    const res = await uploadRequest("waste", IMAGE_BUFFERS.png(), { cookie });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ACCOUNT_DISABLED");
    expect(fakeUpload).not.toHaveBeenCalled();
    expect(await db.collection("uploads").countDocuments({})).toBe(0);
  });
});

describe("POST /api/uploads validation", () => {
  it("rejects missing, unknown and extra purpose fields and missing image", async () => {
    const { cookie } = await createUserWithRole("customer");

    const missingPurpose = await uploadRequest(undefined, IMAGE_BUFFERS.png(), { cookie });
    expect(missingPurpose.status).toBe(422);
    expect(missingPurpose.body.error.code).toBe("VALIDATION_ERROR");

    const unknownPurpose = await uploadRequest("avatar", IMAGE_BUFFERS.png(), { cookie });
    expect(unknownPurpose.status).toBe(422);
    expect(unknownPurpose.body.error.code).toBe("VALIDATION_ERROR");

    const missingImage = await uploadRequest("waste", null, { cookie });
    expect(missingImage.status).toBe(422);
    expect(missingImage.body.error.fields).toEqual([
      { path: "image", message: "Choose an image to upload." },
    ]);

    const extraField = await request(app)
      .post("/api/uploads")
      .set("Authorization", cookie)
      .field("purpose", "waste")
      .field("owner", "someone-else")
      .attach("image", IMAGE_BUFFERS.png(), { filename: "a.png", contentType: "image/png" });
    expect(extraField.status).toBe(422);
    expect(extraField.body.error.code).toBe("VALIDATION_ERROR");

    expect(fakeUpload).not.toHaveBeenCalled();
    expect(await db.collection("uploads").countDocuments({})).toBe(0);
  });

  it("rejects wrong file field names and multiple files", async () => {
    const { cookie } = await createUserWithRole("customer");

    const wrongField = await uploadRequest("waste", IMAGE_BUFFERS.png(), {
      cookie,
      field: "file",
    });
    expect(wrongField.status).toBe(422);
    expect(wrongField.body.error.code).toBe("VALIDATION_ERROR");

    const twoFiles = await request(app)
      .post("/api/uploads")
      .set("Authorization", cookie)
      .field("purpose", "waste")
      .attach("image", IMAGE_BUFFERS.png(), { filename: "a.png", contentType: "image/png" })
      .attach("image", IMAGE_BUFFERS.png(), { filename: "b.png", contentType: "image/png" });
    expect(twoFiles.status).toBe(422);
    expect(twoFiles.body.error.code).toBe("VALIDATION_ERROR");

    expect(fakeUpload).not.toHaveBeenCalled();
  });

  it.each([
    ["plain text", "hello not an image"],
    ["text disguised as png", "this is text disguised as png"],
    ["svg", '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'],
    ["gif", GIF_1X1],
  ])("rejects %s with 422 INVALID_IMAGE_TYPE without calling ImgBB", async (_label, payload) => {
    const { cookie } = await createUserWithRole("customer");
    const buffer = payload === GIF_1X1
      ? Buffer.from(payload, "base64")
      : Buffer.from(payload);

    const res = await uploadRequest("waste", buffer, {
      cookie,
      filename: "photo.png",
      contentType: "image/png",
    });

    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({
      code: "INVALID_IMAGE_TYPE",
      message: "Upload a JPG, PNG or WebP image.",
      fields: [{ path: "image", message: "Upload a JPG, PNG or WebP image." }],
    });
    expect(fakeUpload).not.toHaveBeenCalled();
    expect(await db.collection("uploads").countDocuments({})).toBe(0);
  });

  it("rejects files larger than 4 MB with 413 FILE_TOO_LARGE", async () => {
    const { cookie } = await createUserWithRole("customer");
    const oversized = Buffer.concat([IMAGE_BUFFERS.png(), Buffer.alloc(4 * 1024 * 1024 + 10)]);

    const res = await uploadRequest("waste", oversized, { cookie });

    expect(res.status).toBe(413);
    expect(res.body.error).toEqual({
      code: "FILE_TOO_LARGE",
      message: "Image must be 4 MB or smaller.",
      fields: [{ path: "image", message: "Image must be 4 MB or smaller." }],
    });
    expect(fakeUpload).not.toHaveBeenCalled();
    expect(await db.collection("uploads").countDocuments({})).toBe(0);
  });
});

describe("POST /api/uploads provider failures and rate limiting", () => {
  it.each([
    ["timeout", new ImgbbError("timeout", "Image host timed out"), 504, "UPLOAD_TIMEOUT", "The image host took too long to respond. Please try again."],
    ["network", new ImgbbError("network", "Could not reach image host"), 502, "UPLOAD_FAILED", "We couldn't upload your image right now. Please try again."],
    ["http", new ImgbbError("http", "Image host rejected the upload", 500), 502, "UPLOAD_FAILED", "We couldn't upload your image right now. Please try again."],
    ["invalid response", new ImgbbError("invalid_response", "Unexpected image host response"), 502, "UPLOAD_FAILED", "We couldn't upload your image right now. Please try again."],
  ] as const)(
    "maps a provider %s to a safe error and stores nothing",
    async (_label, providerError, status, code, message) => {
      const failingUpload = vi.fn(async () => {
        throw providerError;
      }) as unknown as FakeUpload;
      app = createEventfulApp(failingUpload);
      const { cookie } = await createUserWithRole("admin");

      const res = await uploadRequest("category", IMAGE_BUFFERS.png(), {
        cookie,
        filename: "cat.png",
      });

      expect(res.status).toBe(status);
      expect(res.body.error).toEqual({ code, message });
      expect(JSON.stringify(res.body)).not.toContain("SI_SECRET");
      expect(await db.collection("uploads").countDocuments({})).toBe(0);
    },
  );

  it("rate limits uploads per signed-in user", async () => {
    const limitedUpload = defaultFakeUpload() as unknown as FakeUpload;
    app = createEventfulApp(limitedUpload, { limit: 2, windowMs: 60_000 });
    const first = await createUserWithRole("customer");
    const second = await createUserWithRole("customer");

    for (let i = 0; i < 2; i += 1) {
      const ok = await uploadRequest("waste", IMAGE_BUFFERS.png(), { cookie: first.cookie });
      expect(ok.status).toBe(201);
    }
    const limited = await uploadRequest("waste", IMAGE_BUFFERS.png(), { cookie: first.cookie });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toEqual({
      code: "RATE_LIMITED",
      message: "Too many image uploads. Please wait a few minutes and try again.",
    });

    // Another user has an independent bucket.
    const other = await uploadRequest("waste", IMAGE_BUFFERS.png(), { cookie: second.cookie });
    expect(other.status).toBe(201);
    expect(limitedUpload).toHaveBeenCalledTimes(3);
  });
});

describe("upload ownership and lifecycle helpers", () => {
  async function createUploadedAsset(cookie: string, purpose: string) {
    const res = await uploadRequest(purpose, IMAGE_BUFFERS.png(), { cookie });
    expect(res.status).toBe(201);
    return res.body.data as { id: string; url: string; publicId: string };
  }

  it("resolves only the owner's upload with an allowed purpose", async () => {
    const owner = await createUserWithRole("admin");
    const other = await createUserWithRole("admin");
    const asset = await createUploadedAsset(owner.cookie, "category");

    const owned = await findOwnedUpload({
      uploadId: asset.id,
      ownerId: owner.userId,
      purposes: "category",
    });
    expect(owned).not.toBeNull();
    expect(owned?._id.toString()).toBe(asset.id);

    expect(
      await findOwnedUpload({
        uploadId: asset.id,
        ownerId: other.userId,
        purposes: "category",
      }),
    ).toBeNull();
    expect(
      await findOwnedUpload({
        uploadId: asset.id,
        ownerId: owner.userId,
        purposes: "waste",
      }),
    ).toBeNull();
    expect(
      await findOwnedUpload({
        uploadId: "not-an-object-id",
        ownerId: owner.userId,
        purposes: "category",
      }),
    ).toBeNull();
    expect(
      await findOwnedUpload({
        uploadId: asset.id,
        ownerId: "not-an-object-id",
        purposes: "category",
      }),
    ).toBeNull();
  });

  it("attaches an owned asset once and rejects reuse or foreign ownership", async () => {
    const owner = await createUserWithRole("admin");
    const other = await createUserWithRole("admin");
    const asset = await createUploadedAsset(owner.cookie, "category");
    const categoryId = new ObjectId().toString();

    const before = await findOwnedUpload({
      uploadId: asset.id,
      ownerId: owner.userId,
      purposes: "category",
    });
    expect(before?.attachedTo ?? null).toBeNull();

    const attached = await attachUpload({
      uploadId: asset.id,
      ownerId: owner.userId,
      purposes: ["category"],
      attachedTo: { kind: "category", id: categoryId },
    });
    expect(attached.attachedTo).toMatchObject({
      kind: "category",
      id: new ObjectId(categoryId),
    });
    expect(attached.attachedTo?.at).toBeInstanceOf(Date);

    await expect(
      attachUpload({
        uploadId: asset.id,
        ownerId: owner.userId,
        purposes: "category",
        attachedTo: { kind: "category", id: new ObjectId().toString() },
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "UPLOAD_ALREADY_ATTACHED" });

    await expect(
      attachUpload({
        uploadId: asset.id,
        ownerId: other.userId,
        purposes: "category",
        attachedTo: { kind: "category", id: categoryId },
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "UPLOAD_NOT_FOUND" });
  });

  it("marks a replaced upload orphaned and detaches it from future lookups", async () => {
    const owner = await createUserWithRole("customer");
    const asset = await createUploadedAsset(owner.cookie, "profile");

    await markUploadOrphaned(asset.id, "replaced-by-newer-upload");

    const stored = await db
      .collection("uploads")
      .findOne<UploadRecord>({ _id: new ObjectId(asset.id) });
    expect(stored?.orphanedAt).toBeInstanceOf(Date);
    expect(stored?.attachedTo ?? null).toBeNull();
    expect(stored?.deleteUrl).toBe(GOOD_REMOTE.deleteUrl);

    expect(
      await findOwnedUpload({
        uploadId: asset.id,
        ownerId: owner.userId,
        purposes: "profile",
      }),
    ).toBeNull();

    // Invalid ids and repeated calls are safe no-ops/logs.
    await expect(markUploadOrphaned("not-an-id", "bad-id")).resolves.toBeUndefined();
    await expect(markUploadOrphaned(asset.id, "again")).resolves.toBeUndefined();
  });

  it("keeps uploads isolated between users in the database", async () => {
    const a = await createUserWithRole("customer");
    const b = await createUserWithRole("customer");
    await createUploadedAsset(a.cookie, "waste");
    await createUploadedAsset(b.cookie, "waste");

    expect(await db.collection("uploads").countDocuments({ owner: new ObjectId(a.userId) })).toBe(1);
    expect(await db.collection("uploads").countDocuments({ owner: new ObjectId(b.userId) })).toBe(1);
  });
});
