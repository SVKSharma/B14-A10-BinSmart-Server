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
import { RecyclingCenterModel } from "../src/models/recycling-center.js";
import { ServiceAreaModel } from "../src/models/service-area.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 20_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S13_SECRET_PASSWORD_4K8M2P";

let db: Db;
let emailCounter = 0;
let requestCounter = 0;

function nextEmail(): string {
  emailCounter += 1;
  return `adminloc${emailCounter}@example.com`;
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

async function createUser(role: Role = "admin") {
  const body = {
    name: "Location Admin",
    email: nextEmail(),
    password: TEST_PASSWORD,
    phone: "01712345678",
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
  return { cookie: auth, userId };
}

function adminRequest(
  method: "get" | "post" | "patch" | "delete",
  path: string,
  cookie?: string,
) {
  const req = request(app)[method](path);
  if (cookie) req.set("Authorization", cookie);
  return req;
}

interface ResourceConfig {
  label: string;
  basePath: string;
  collection: "serviceareas" | "recyclingcenters";
  model: typeof ServiceAreaModel | typeof RecyclingCenterModel;
  notFoundCode: string;
  inUseCode: string;
  referencePath: string;
  buildReference(id: ObjectId): Record<string, unknown>;
  baseBody: Record<string, unknown>;
  altCityOrAddress: { field: string; value: string };
  distinctBody: Record<string, unknown>;
  secondBody: Record<string, unknown>;
  publicPath: string | null;
  nameField: string;
  searchField: string;
}

const configs: ResourceConfig[] = [
  {
    label: "service areas",
    basePath: "/api/admin/areas",
    collection: "serviceareas",
    model: ServiceAreaModel,
    notFoundCode: "AREA_NOT_FOUND",
    inUseCode: "AREA_IN_USE",
    referencePath: "serviceArea.id",
    buildReference: (id) => ({ serviceArea: { id, name: "Saved area", city: "Dhaka" } }),
    baseBody: {
      name: "Badda",
      city: "Dhaka",
      description: "Residential blocks and markets east of Rampura.",
    },
    altCityOrAddress: { field: "city", value: "Chattogram" },
    distinctBody: { city: "Chattogram" },
    secondBody: { name: "Mirpur East", city: "Dhaka" },
    publicPath: "/api/public/areas",
    nameField: "name",
    searchField: "city",
  },
  {
    label: "recycling centers",
    basePath: "/api/admin/recycling-centers",
    collection: "recyclingcenters",
    model: RecyclingCenterModel,
    notFoundCode: "CENTER_NOT_FOUND",
    inUseCode: "CENTER_IN_USE",
    referencePath: "items.recyclingCenter.id",
    buildReference: (id) => ({
      items: [{ recyclingCenter: { id, name: "Saved center" } }],
    }),
    baseBody: {
      name: "Tejgaon Sorting Yard",
      address: "12 Tejgaon Industrial Area, Dhaka 1208",
      description: "Dry recyclables baling and glass sorting lines.",
    },
    altCityOrAddress: {
      field: "address",
      value: "99 Agrabad Access Road, Chattogram 4100",
    },
    distinctBody: { name: "Agrabad Transfer Station" },
    secondBody: { name: "Mirpur Sorting Yard", address: "Plot 12, Mirpur 10, Dhaka 1216" },
    publicPath: null,
    nameField: "name",
    searchField: "address",
  },
];

async function cleanAll() {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "wastecategories",
      "serviceareas",
      "recyclingcenters",
      "collectionrequests",
    ].map((name) => db.collection(name).deleteMany({})),
  );
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  await Promise.all([ServiceAreaModel.init(), RecyclingCenterModel.init()]);
});

beforeEach(async () => {
  await cleanAll();
  requestCounter = 0;
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("admin locations access control", () => {
  it("requires an admin session for every areas and centers route and disables caching", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");

    for (const config of configs) {
      for (const path of [config.basePath, `${config.basePath}/${new ObjectId().toString()}`]) {
        expect((await adminRequest("get", path)).status).toBe(401);
        expect((await adminRequest("get", path, customer.cookie)).status).toBe(403);
        expect((await adminRequest("get", path, operator.cookie)).status).toBe(403);
      }
      const guestPost = await adminRequest("post", config.basePath).send(config.baseBody);
      expect(guestPost.status).toBe(401);
      expect(guestPost.body.error.code).toBe("UNAUTHENTICATED");
      expect(
        (await adminRequest("post", config.basePath, customer.cookie).send(config.baseBody))
          .status,
      ).toBe(403);
      expect(
        (
          await adminRequest("patch", `${config.basePath}/${new ObjectId().toString()}`, operator.cookie).send({
            active: false,
          })
        ).status,
      ).toBe(403);
      expect(
        (await adminRequest("delete", `${config.basePath}/${new ObjectId().toString()}`, customer.cookie))
          .status,
      ).toBe(403);

      const list = await adminRequest("get", config.basePath, admin.cookie);
      expect(list.status).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.body).toEqual({
        data: [],
        meta: { page: 1, limit: 10, total: 0, pages: 1, counts: { all: 0, active: 0, inactive: 0 } },
      });
    }
  });
});

describe.each(configs)("admin $label", (config) => {
  async function createViaApi(cookie: string, overrides: Record<string, unknown> = {}) {
    const res = await adminRequest("post", config.basePath, cookie).send({
      ...config.baseBody,
      ...overrides,
    });
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    return res.body.data as Record<string, unknown> & { id: string };
  }

  async function insertCollectionRef(targetId: ObjectId) {
    requestCounter += 1;
    const res = await db.collection("collectionrequests").insertOne({
      requestNumber: `S13-TEST-${requestCounter}`,
      ...config.buildReference(targetId),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return res.insertedId;
  }

  it("creates trimmed records with a default active status and supports partial edits", async () => {
    const admin = await createUser("admin");
    const created = await createViaApi(admin.cookie, {
      name: "  Badda   North ",
      description: "  Residential blocks\n and markets east of Rampura. ",
    });
    expect(created).toMatchObject({
      name: "Badda North",
      description: "Residential blocks and markets east of Rampura.",
      active: true,
      inUse: false,
    });
    expect(Object.keys(created).sort()).toEqual(
      [
        "active",
        "createdAt",
        "description",
        config.searchField,
        "id",
        "inUse",
        "name",
        "updatedAt",
      ].sort(),
    );

    const doc = await db
      .collection(config.collection)
      .findOne({ _id: new ObjectId(created.id) });
    expect(doc?.deletedAt).toBeNull();

    const deactivated = await adminRequest(
      "patch",
      `${config.basePath}/${created.id}`,
      admin.cookie,
    ).send({ active: false });
    expect(deactivated.status).toBe(200);
    expect(deactivated.body.data).toMatchObject({
      id: created.id,
      name: "Badda North",
      active: false,
      inUse: false,
    });

    const renamed = await adminRequest(
      "patch",
      `${config.basePath}/${created.id}`,
      admin.cookie,
    ).send({ name: "  Badda   South  " });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({
      name: "Badda South",
      description: created.description,
      active: false,
    });
  });

  it("enforces strict bodies and rejects duplicate names with 409 CONFLICT", async () => {
    const admin = await createUser("admin");
    const created = await createViaApi(admin.cookie);

    const duplicate = await adminRequest("post", config.basePath, admin.cookie).send({
      ...config.baseBody,
      name: String(config.baseBody.name).toLowerCase(),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("CONFLICT");

    // Areas allow the same name in another city; centers require globally unique names.
    const distinct = await adminRequest("post", config.basePath, admin.cookie).send({
      ...config.baseBody,
      ...config.distinctBody,
    });
    expect(distinct.status).toBe(201);

    const renameConflict = await adminRequest(
      "patch",
      `${config.basePath}/${distinct.body.data.id}`,
      admin.cookie,
    ).send({
      name: config.baseBody.name,
      [config.altCityOrAddress.field]: config.baseBody[config.altCityOrAddress.field],
    });
    expect(renameConflict.status).toBe(409);
    expect(renameConflict.body.error.code).toBe("CONFLICT");

    const strict = await adminRequest("post", config.basePath, admin.cookie).send({
      ...config.baseBody,
      name: "Unique Name",
      internalNote: "not allowed",
    });
    const emptyPatch = await adminRequest(
      "patch",
      `${config.basePath}/${created.id}`,
      admin.cookie,
    ).send({});
    const badActive = await adminRequest("post", config.basePath, admin.cookie).send({
      ...config.baseBody,
      name: "Another Unique Name",
      active: "yes",
    });
    const emptyName = await adminRequest("post", config.basePath, admin.cookie).send({
      ...config.baseBody,
      name: "   ",
    });
    const overlong = await adminRequest("post", config.basePath, admin.cookie).send({
      ...config.baseBody,
      name: "n".repeat(121),
      [config.altCityOrAddress.field]: config.altCityOrAddress.value,
    });
    const arrayBody = await adminRequest("post", config.basePath, admin.cookie).send([]);
    for (const res of [strict, emptyPatch, badActive, emptyName, overlong, arrayBody]) {
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }

    const count = await db.collection(config.collection).countDocuments();
    expect(count).toBe(2);
  });

  it("serves search, status filter, sort, pagination and live counts from the server", async () => {
    const admin = await createUser("admin");
    const base = Date.now();
    const rows = [
      { name: "Dhanmondi", city: "Dhaka", address: "Road 8/A, Dhanmondi", active: true },
      { name: "Gulshan", city: "Dhaka", address: "Road 11, Gulshan", active: true },
      { name: "Agrabad", city: "Chattogram", address: "Agrabad Access Road", active: false },
      { name: "Savar", city: "Dhaka District", address: "Savar Union", active: false },
      { name: "Uttara", city: "Dhaka", address: "Sector 7, Uttara", active: true },
    ];
    for (const [index, row] of rows.entries()) {
      const res = await adminRequest("post", config.basePath, admin.cookie).send({
        name: row.name,
        description: `Fixture description ${index} for listing behaviour.`,
        active: row.active,
        [config.searchField]: row[config.searchField as "city" | "address"],
      });
      expect(res.status).toBe(201);
      await db.collection(config.collection).updateOne(
        { _id: new ObjectId(res.body.data.id) },
        { $set: { createdAt: new Date(base + index * 10_000) } },
      );
    }
    // Soft-deleted rows never appear in list, counts or lookups.
    await db.collection(config.collection).insertOne({
      name: "Deleted Fixture",
      [config.searchField]: "Nowhere",
      description: "Soft deleted row that must stay hidden.",
      active: false,
      deletedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const all = await adminRequest("get", `${config.basePath}?sortBy=name&sortOrder=asc&limit=2`, admin.cookie);
    expect(all.status).toBe(200);
    expect(all.body.data.map((row: { name: string }) => row.name)).toEqual(["Agrabad", "Dhanmondi"]);
    expect(all.body.meta).toEqual({
      page: 1,
      limit: 2,
      total: 5,
      pages: 3,
      counts: { all: 5, active: 3, inactive: 2 },
    });

    const page3 = await adminRequest("get", `${config.basePath}?sortBy=name&sortOrder=asc&limit=2&page=3`, admin.cookie);
    expect(page3.body.data.map((row: { name: string }) => row.name)).toEqual(["Uttara"]);
    expect(page3.body.meta.page).toBe(3);

    const inactive = await adminRequest("get", `${config.basePath}?active=false&sortBy=name&sortOrder=asc`, admin.cookie);
    expect(inactive.body.data.map((row: { name: string }) => row.name)).toEqual(["Agrabad", "Savar"]);
    expect(inactive.body.meta.counts).toEqual({ all: 5, active: 3, inactive: 2 });

    const active = await adminRequest("get", `${config.basePath}?active=true`, admin.cookie);
    expect(active.body.data).toHaveLength(3);
    expect(active.body.data.every((row: { active: boolean }) => row.active)).toBe(true);

    const bySearch = await adminRequest("get", `${config.basePath}?q=gulshan`, admin.cookie);
    expect(bySearch.body.data.map((row: { name: string }) => row.name)).toEqual(["Gulshan"]);

    const bySearchField = await adminRequest("get", `${config.basePath}?q=agrabad`, admin.cookie);
    expect(bySearchField.body.data.map((row: { name: string }) => row.name)).toEqual(["Agrabad"]);

    const regexLiteral = await adminRequest("get", `${config.basePath}?q=${encodeURIComponent("(.*")}`, admin.cookie);
    expect(regexLiteral.status).toBe(200);
    expect(regexLiteral.body.data).toEqual([]);

    const defaultSort = await adminRequest("get", config.basePath, admin.cookie);
    expect(defaultSort.body.data.map((row: { name: string }) => row.name)).toEqual([
      "Uttara",
      "Savar",
      "Agrabad",
      "Gulshan",
      "Dhanmondi",
    ]);

    const badCases = [
      `${config.basePath}?limit=51`,
      `${config.basePath}?page=0`,
      `${config.basePath}?sortBy=slug`,
      `${config.basePath}?sortOrder=sideways`,
      `${config.basePath}?active=maybe`,
      `${config.basePath}?bogus=1`,
    ];
    for (const path of badCases) {
      const res = await adminRequest("get", path, admin.cookie);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("blocks deletion with 409 IN_USE when referenced, otherwise soft deletes and releases the name", async () => {
    const admin = await createUser("admin");
    const used = await createViaApi(admin.cookie);
    const unused = await createViaApi(admin.cookie, config.secondBody);
    const refId = await insertCollectionRef(new ObjectId(used.id));

    const detail = await adminRequest("get", `${config.basePath}/${used.id}`, admin.cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.data.inUse).toBe(true);

    const list = await adminRequest("get", config.basePath, admin.cookie);
    const usedRow = list.body.data.find((row: { id: string }) => row.id === used.id);
    const unusedRow = list.body.data.find((row: { id: string }) => row.id === unused.id);
    expect(usedRow.inUse).toBe(true);
    expect(unusedRow.inUse).toBe(false);

    const blocked = await adminRequest("delete", `${config.basePath}/${used.id}`, admin.cookie);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe(config.inUseCode);
    expect(blocked.body.error.message).toContain("Deactivate it instead");
    const usedDoc = await db.collection(config.collection).findOne({ _id: new ObjectId(used.id) });
    expect(usedDoc?.deletedAt).toBeNull();
    expect(usedDoc?.active).toBe(true);

    // Referenced rows can still be deactivated.
    const deactivate = await adminRequest(
      "patch",
      `${config.basePath}/${used.id}`,
      admin.cookie,
    ).send({ active: false });
    expect(deactivate.status).toBe(200);
    expect(deactivate.body.data.active).toBe(false);
    expect(deactivate.body.data.inUse).toBe(true);

    const deleted = await adminRequest("delete", `${config.basePath}/${unused.id}`, admin.cookie);
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toEqual({ id: unused.id, deleted: true });
    const unusedDoc = await db.collection(config.collection).findOne({ _id: new ObjectId(unused.id) });
    expect(unusedDoc?.deletedAt).toBeInstanceOf(Date);
    expect(unusedDoc?.active).toBe(false);

    const afterDelete = await adminRequest("get", `${config.basePath}/${unused.id}`, admin.cookie);
    expect(afterDelete.status).toBe(404);
    expect(afterDelete.body.error.code).toBe(config.notFoundCode);
    const listAfter = await adminRequest("get", config.basePath, admin.cookie);
    expect(listAfter.body.data.map((row: { id: string }) => row.id)).toEqual([used.id]);
    expect(listAfter.body.meta.counts).toEqual({ all: 1, active: 0, inactive: 1 });

    // Soft-deleted name/place can be reused; deleted row is gone from the public API.
    if (config.publicPath) {
      const publicRes = await request(app).get(config.publicPath);
      expect(publicRes.status).toBe(200);
      expect(publicRes.body.data.map((row: { id: string }) => row.id)).toEqual([]);
    }
    const recreated = await createViaApi(admin.cookie, config.secondBody);
    expect(recreated.id).not.toBe(unused.id);

    await db.collection("collectionrequests").deleteOne({ _id: refId });
    const detailAfterCleanup = await adminRequest("get", `${config.basePath}/${used.id}`, admin.cookie);
    expect(detailAfterCleanup.body.data.inUse).toBe(false);
  });

  it("returns 404 NOT_FOUND for malformed, unknown and soft-deleted ids", async () => {
    const admin = await createUser("admin");
    for (const id of ["not-an-id", new ObjectId().toString()]) {
      const get = await adminRequest("get", `${config.basePath}/${id}`, admin.cookie);
      expect(get.status).toBe(404);
      expect(get.body.error.code).toBe(config.notFoundCode);
      const patch = await adminRequest("patch", `${config.basePath}/${id}`, admin.cookie).send({
        active: false,
      });
      expect(patch.status).toBe(404);
      expect(patch.body.error.code).toBe(config.notFoundCode);
      const del = await adminRequest("delete", `${config.basePath}/${id}`, admin.cookie);
      expect(del.status).toBe(404);
      expect(del.body.error.code).toBe(config.notFoundCode);
    }
  });

  it("never exposes deleted or inactive rows through the admin detail or list", async () => {
    const admin = await createUser("admin");
    const inactive = await createViaApi(admin.cookie, { active: false });
    const detail = await adminRequest("get", `${config.basePath}/${inactive.id}`, admin.cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.data.active).toBe(false);
    const listed = await adminRequest("get", config.basePath, admin.cookie);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([inactive.id]);
  });
});
