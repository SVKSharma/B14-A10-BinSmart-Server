import request from "supertest";
import { bearerFromSessionCookie } from "./helpers/auth.js";
import { ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetAuthRuntime } from "../src/config/auth.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import { env } from "../src/config/env.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 10_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S7_SECRET_PASSWORD_9K3M2X";

let db: Db;
let emailCounter = 0;

function nextEmail(prefix = "profile"): string {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.com`;
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw;
  return typeof raw === "string" ? [raw] : [];
}

function sessionCookie(res: request.Response): string {
  const raw =
    setCookies(res).find((c) => c.startsWith("binsmart.session_token=")) ?? "";
  return raw.split(";")[0] ?? "";
}

type Role = "customer" | "operator" | "admin";

async function createUser(
  role: Role = "customer",
  overrides: Record<string, unknown> = {},
) {
  const body = {
    name: "Profile Tester",
    email: nextEmail(),
    password: TEST_PASSWORD,
    phone: "01712345678",
    ...overrides,
  };
  const res = await request(app)
    .post("/api/auth/sign-up/email")
    .set("Origin", ORIGIN)
    .send(body);
  expect(res.status).toBe(200);
  const cookie = sessionCookie(res);
  expect(cookie).toContain("binsmart.session_token=");
  const auth = await bearerFromSessionCookie(app, cookie);
  const userId = String(res.body.user.id);
  if (role !== "customer") {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(userId) }, { $set: { role } });
  }
  return {
    res,
    cookie: auth,
    userId,
    email: String(body.email).toLowerCase(),
    phone: String(body.phone),
    name: String(body.name),
  };
}

function getUser(email: string) {
  return db.collection("user").findOne({ email });
}

function getMe(cookie?: string) {
  const req = request(app).get("/api/me");
  if (cookie) req.set("Authorization", cookie);
  return req;
}

function patchMe(body: unknown, cookie?: string) {
  const req = request(app).patch("/api/me");
  if (cookie) req.set("Authorization", cookie);
  return req.send(body as object);
}

let uploadCounter = 0;

interface FixtureUploadOptions {
  ownerId: string;
  purpose?: string;
  attachedTo?: { kind: string; id: ObjectId; at: Date } | null;
  orphanedAt?: Date | null;
}

async function insertUpload(options: FixtureUploadOptions) {
  uploadCounter += 1;
  const id = new ObjectId();
  const now = new Date();
  const doc = {
    _id: id,
    owner: new ObjectId(options.ownerId),
    purpose: options.purpose ?? "profile",
    url: `https://i.ibb.co/s7test/profile-${uploadCounter}.png`,
    publicId: `img_s7_${uploadCounter}`,
    deleteUrl: `https://ibb.co/s7delete/${uploadCounter}`,
    bytes: 1024 + uploadCounter,
    format: "png",
    width: 640,
    height: 640,
    attachedTo: options.attachedTo ?? null,
    orphanedAt: options.orphanedAt ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await db.collection("uploads").insertOne(doc);
  return { ...doc, id: id.toString() };
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
});

beforeEach(async () => {
  await Promise.all(
    ["user", "session", "account", "verification", "uploads"].map((name) =>
      db.collection(name).deleteMany({}),
    ),
  );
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

describe("PATCH /api/me authentication and status guards", () => {
  it("rejects unauthenticated requests with the standard error shape", async () => {
    const res = await patchMe({ name: "No Session" });

    expect(res.status).toBe(401);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Authentication required." },
    });
    expect(await db.collection("user").countDocuments({})).toBe(0);
  });

  it("rejects disabled accounts immediately", async () => {
    const user = await createUser();
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { disabledAt: new Date() } },
      );

    const res = await patchMe({ name: "Disabled Edit" }, user.cookie);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ACCOUNT_DISABLED");
    expect((await getUser(user.email))?.name).toBe(user.name);
  });

  it("blocks operators who must change their temporary password", async () => {
    const user = await createUser("operator");
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { mustChangePassword: true } },
      );

    const res = await patchMe(
      { name: "Before Password Change" },
      user.cookie,
    );

    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({
      code: "PASSWORD_CHANGE_REQUIRED",
      message: "Change your temporary password before continuing.",
    });
    expect((await getUser(user.email))?.name).toBe(user.name);
  });
});

describe("PATCH /api/me profile fields", () => {
  it.each(["customer", "operator", "admin"] as const)(
    "updates and normalizes name and phone for %s without changing email or role",
    async (role) => {
      const user = await createUser(role);
      const original = await getUser(user.email);

      const res = await patchMe(
        { name: "  Nusrat   Jahan  ", phone: "+880 1712-345678" },
        user.cookie,
      );

      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.data).toMatchObject({
        id: user.userId,
        role,
        name: "Nusrat Jahan",
        email: user.email,
        phone: "01712345678",
        onboardingComplete: true,
      });
      expect(res.body.data).not.toHaveProperty("password");

      const stored = await getUser(user.email);
      expect(stored).toMatchObject({
        name: "Nusrat Jahan",
        email: user.email,
        phone: "01712345678",
        role,
      });
      expect(stored?.createdAt).toEqual(original?.createdAt);

      const me = await getMe(user.cookie);
      expect(me.status).toBe(200);
      expect(me.body.data).toEqual(res.body.data);
    },
  );

  it("lets a customer update only their name while keeping their existing phone", async () => {
    const user = await createUser("customer");

    const res = await patchMe({ name: "Only Name Changed" }, user.cookie);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      name: "Only Name Changed",
      phone: user.phone,
      onboardingComplete: true,
    });
    expect((await getUser(user.email))?.phone).toBe(user.phone);
  });

  it("allows two accounts to share the same phone number", async () => {
    const first = await createUser("customer", { phone: "01712345678" });
    const second = await createUser("customer", { phone: "01712345678" });

    const res = await patchMe(
      { name: "Shared Phone", phone: "01912345678" },
      second.cookie,
    );

    expect(res.status).toBe(200);
    expect(res.body.data.phone).toBe("01912345678");
    expect((await getUser(first.email))?.phone).toBe("01712345678");
  });

  it("rejects privileged, read-only, arbitrary-URL and unknown fields without partial updates", async () => {
    const user = await createUser("customer");
    const before = await getUser(user.email);

    const attempts: Record<string, unknown>[] = [
      { role: "admin" },
      { email: "attacker@example.com" },
      { image: "https://attacker.example/pixel.png" },
      { disabledAt: "2026-01-01T00:00:00.000Z" },
      { mustChangePassword: true },
      { name: "Should Not Apply", role: "admin" },
      { name: "Should Not Apply", email: "attacker@example.com" },
      { name: "Should Not Apply", unknown: "extra" },
    ];

    for (const body of attempts) {
      const res = await patchMe(body, user.cookie);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(Array.isArray(res.body.error.fields)).toBe(true);
      expect(res.body.error.fields.length).toBeGreaterThan(0);
    }

    const after = await getUser(user.email);
    expect(after).toEqual(before);
    expect(after?.role).toBe("customer");
    expect(after?.name).toBe(user.name);
    expect(after?.email).toBe(user.email);
    expect(after?.image ?? null).toBeNull();
    expect(after?.disabledAt ?? null).toBeNull();
    expect(after?.mustChangePassword).toBe(false);
  });

  it("rejects an empty body with 422", async () => {
    const user = await createUser("customer");

    const res = await patchMe({}, user.cookie);

    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({
      code: "VALIDATION_ERROR",
      message: "Send at least one profile field to update.",
    });
  });

  it.each([
    ["blank name", { name: "   " }, "name", "Full name is required."],
    [
      "overlong name",
      { name: "x".repeat(101) },
      "name",
      "Full name must be 100 characters or fewer.",
    ],
    [
      "invalid phone",
      { phone: "12345" },
      "phone",
      "Enter a valid Bangladeshi mobile number (e.g. 01712345678).",
    ],
  ] as const)(
    "rejects %s and leaves the account unchanged",
    async (_label, body, path, message) => {
      const user = await createUser("customer");
      const before = await getUser(user.email);

      const res = await patchMe(body, user.cookie);

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(res.body.error.fields).toContainEqual({ path, message });
      expect(await getUser(user.email)).toEqual(before);
    },
  );

  it("does not apply a valid name when the phone in the same request is invalid", async () => {
    const user = await createUser("customer");

    const res = await patchMe(
      { name: "Should Not Stick", phone: "not-a-phone" },
      user.cookie,
    );

    expect(res.status).toBe(422);
    expect((await getUser(user.email))?.name).toBe(user.name);
  });

  it("requires customers to end with a phone number but allows once supplied", async () => {
    const user = await createUser("customer");
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { phone: null } },
      );

    const blocked = await patchMe({ name: "Still No Phone" }, user.cookie);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe("VALIDATION_ERROR");
    expect(blocked.body.error.fields).toEqual([
      { path: "phone", message: "Phone number is required." },
    ]);
    expect(await getUser(user.email)).toMatchObject({
      name: user.name,
      phone: null,
    });

    const completed = await patchMe(
      { name: "Now Complete", phone: "+880 1812-345678" },
      user.cookie,
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data).toMatchObject({
      name: "Now Complete",
      phone: "01812345678",
      onboardingComplete: true,
    });
  });
});

describe("PATCH /api/me profile image ownership", () => {
  it("attaches an owned profile upload and returns the updated image idempotently", async () => {
    const user = await createUser("customer");
    const upload = await insertUpload({ ownerId: user.userId });

    const res = await patchMe({ imageUploadId: upload.id }, user.cookie);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data.image).toBe(upload.url);
    expect(JSON.stringify(res.body)).not.toContain(upload.deleteUrl);
    expect(JSON.stringify(res.body)).not.toContain(upload.publicId);

    const storedUser = await getUser(user.email);
    expect(storedUser?.image).toBe(upload.url);
    const storedUpload = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(upload.id) });
    expect(storedUpload?.orphanedAt ?? null).toBeNull();
    expect(String(storedUpload?.attachedTo?.kind)).toBe("user");
    expect(String(storedUpload?.attachedTo?.id)).toBe(user.userId);
    expect(storedUpload?.attachedTo?.at).toBeInstanceOf(Date);

    const retried = await patchMe({ imageUploadId: upload.id }, user.cookie);
    expect(retried.status).toBe(200);
    expect(retried.body.data.image).toBe(upload.url);
    const afterRetry = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(upload.id) });
    expect(afterRetry?.orphanedAt ?? null).toBeNull();
    expect(String(afterRetry?.attachedTo?.id)).toBe(user.userId);

    const me = await getMe(user.cookie);
    expect(me.body.data.image).toBe(upload.url);
  });

  it("accepts profile image updates for operator and admin accounts", async () => {
    for (const role of ["operator", "admin"] as const) {
      const user = await createUser(role);
      const upload = await insertUpload({ ownerId: user.userId });

      const res = await patchMe(
        { name: "Staff Photo", imageUploadId: upload.id },
        user.cookie,
      );

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        role,
        name: "Staff Photo",
        image: upload.url,
      });
    }
  });

  it("rejects malformed, missing, foreign, wrong-purpose, orphaned and already-attached uploads atomically", async () => {
    const user = await createUser("customer");
    const other = await createUser("customer");
    const foreign = await insertUpload({ ownerId: other.userId });
    const wrongPurpose = await insertUpload({
      ownerId: user.userId,
      purpose: "waste",
    });
    const orphaned = await insertUpload({
      ownerId: user.userId,
      orphanedAt: new Date(),
    });
    const attachedElsewhere = await insertUpload({
      ownerId: user.userId,
      attachedTo: { kind: "request-item", id: new ObjectId(), at: new Date() },
    });

    const cases: {
      uploadId: string;
      status: number;
      code: string;
    }[] = [
      { uploadId: "not-an-object-id", status: 422, code: "VALIDATION_ERROR" },
      {
        uploadId: new ObjectId().toString(),
        status: 404,
        code: "UPLOAD_NOT_FOUND",
      },
      { uploadId: foreign.id, status: 404, code: "UPLOAD_NOT_FOUND" },
      { uploadId: wrongPurpose.id, status: 404, code: "UPLOAD_NOT_FOUND" },
      { uploadId: orphaned.id, status: 404, code: "UPLOAD_NOT_FOUND" },
      {
        uploadId: attachedElsewhere.id,
        status: 409,
        code: "UPLOAD_ALREADY_ATTACHED",
      },
    ];

    for (const testCase of cases) {
      const res = await patchMe(
        { name: "Should Not Stick", imageUploadId: testCase.uploadId },
        user.cookie,
      );
      expect(res.status, testCase.uploadId).toBe(testCase.status);
      expect(res.body.error.code, testCase.uploadId).toBe(testCase.code);
    }

    const stored = await getUser(user.email);
    expect(stored?.name).toBe(user.name);
    expect(stored?.image ?? null).toBeNull();
    const untouched = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(foreign.id) });
    expect(untouched?.attachedTo ?? null).toBeNull();
    expect(untouched?.orphanedAt ?? null).toBeNull();
  });

  it("keeps another user's attached profile photo indistinguishable from missing", async () => {
    const owner = await createUser("customer");
    const intruder = await createUser("customer");
    const upload = await insertUpload({ ownerId: owner.userId });
    expect(
      (await patchMe({ imageUploadId: upload.id }, owner.cookie)).status,
    ).toBe(200);

    const res = await patchMe(
      { imageUploadId: upload.id },
      intruder.cookie,
    );

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("UPLOAD_NOT_FOUND");
    expect((await getUser(intruder.email))?.image ?? null).toBeNull();
    expect((await getUser(owner.email))?.image).toBe(upload.url);
  });

  it("replaces the previous upload, orphans it, clears on null and leaves the image alone when omitted", async () => {
    const user = await createUser("customer");
    const first = await insertUpload({ ownerId: user.userId });
    const second = await insertUpload({ ownerId: user.userId });
    const third = await insertUpload({ ownerId: user.userId });

    expect(
      (await patchMe({ imageUploadId: first.id }, user.cookie)).status,
    ).toBe(200);
    const replaced = await patchMe(
      { name: "New Photo", imageUploadId: second.id },
      user.cookie,
    );
    expect(replaced.status).toBe(200);
    expect(replaced.body.data).toMatchObject({
      name: "New Photo",
      image: second.url,
    });

    const firstRow = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(first.id) });
    expect(firstRow?.orphanedAt).toBeInstanceOf(Date);
    expect(firstRow?.attachedTo ?? null).toBeNull();
    expect(firstRow?.deleteUrl).toBe(first.deleteUrl);
    const secondRow = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(second.id) });
    expect(secondRow?.orphanedAt ?? null).toBeNull();
    expect(String(secondRow?.attachedTo?.id)).toBe(user.userId);

    const nameOnly = await patchMe({ name: "Name Only" }, user.cookie);
    expect(nameOnly.status).toBe(200);
    expect(nameOnly.body.data.image).toBe(second.url);
    expect(
      (await db.collection("uploads").findOne({ _id: new ObjectId(second.id) }))
        ?.orphanedAt ?? null,
    ).toBeNull();

    const removed = await patchMe({ imageUploadId: null }, user.cookie);
    expect(removed.status).toBe(200);
    expect(removed.body.data.image).toBeNull();
    expect((await getUser(user.email))?.image ?? null).toBeNull();
    const secondRowAfterRemove = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(second.id) });
    expect(secondRowAfterRemove?.orphanedAt).toBeInstanceOf(Date);
    expect(secondRowAfterRemove?.attachedTo ?? null).toBeNull();

    const reattached = await patchMe({ imageUploadId: third.id }, user.cookie);
    expect(reattached.status).toBe(200);
    expect(reattached.body.data.image).toBe(third.url);
    const secondRowStill = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(second.id) });
    expect(secondRowStill?.orphanedAt).toBeInstanceOf(Date);
  });

  it("clears an OAuth-style external avatar without touching unrelated uploads", async () => {
    const user = await createUser("customer");
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { image: "https://example.com/avatar.png" } },
      );
    const unrelated = await insertUpload({
      ownerId: user.userId,
      purpose: "waste",
    });

    const cleared = await patchMe({ imageUploadId: null }, user.cookie);

    expect(cleared.status).toBe(200);
    expect(cleared.body.data.image).toBeNull();
    const row = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(unrelated.id) });
    expect(row?.orphanedAt ?? null).toBeNull();
    expect(row?.attachedTo ?? null).toBeNull();
  });
});
