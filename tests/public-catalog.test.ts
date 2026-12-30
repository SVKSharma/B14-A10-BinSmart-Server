import request from "supertest";
import type { Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import {
  RecyclingCenterModel,
  RECYCLING_CENTER_ADDRESS_MAX,
} from "../src/models/recycling-center.js";
import {
  ServiceAreaModel,
  type ServiceAreaDocument,
} from "../src/models/service-area.js";
import {
  WasteCategoryModel,
  type WasteCategoryDocument,
} from "../src/models/waste-category.js";
import { CATALOG_SEED, seedCatalog } from "../src/services/catalog-seed.js";

const app = createApp({ rateLimit: { limit: 10_000, windowMs: 60_000 } });

let db: Db;

const EXPECTED_CATEGORY_SLUGS = [
  "plastic",
  "paper",
  "glass",
  "metal",
  "organic",
  "e-waste",
];

const EXPECTED_AREA_TOTAL = CATALOG_SEED.areas.length;
const EXPECTED_ACTIVE_AREA_TOTAL = CATALOG_SEED.areas.filter(
  (area) => area.active,
).length;

const EXPECTED_DHAKA_NEIGHBOURHOODS = [
  "Banani",
  "Bashundhara R/A",
  "Dhanmondi",
  "Gulshan",
  "Mirpur",
  "Mohammadpur",
  "Uttara",
];

async function cleanCatalogCollections(): Promise<void> {
  await Promise.all([
    WasteCategoryModel.deleteMany({}),
    ServiceAreaModel.deleteMany({}),
    RecyclingCenterModel.deleteMany({}),
  ]);
}

beforeAll(async () => {
  await connectDatabase();
  db = getDatabase();
  await Promise.all([
    WasteCategoryModel.init(),
    ServiceAreaModel.init(),
    RecyclingCenterModel.init(),
  ]);
});

afterAll(async () => {
  await cleanCatalogCollections();
  await disconnectDatabase();
});

beforeEach(async () => {
  await cleanCatalogCollections();
});

describe("deterministic catalog demo seed", () => {
  it("creates the full catalog once and is idempotent on re-run", async () => {
    const first = await seedCatalog();
    expect(first.categories).toEqual({
      created: 7,
      updated: 0,
      unchanged: 0,
      total: 7,
    });
    expect(first.areas).toEqual({
      created: EXPECTED_AREA_TOTAL,
      updated: 0,
      unchanged: 0,
      total: EXPECTED_AREA_TOTAL,
    });
    expect(first.centers).toEqual({
      created: 5,
      updated: 0,
      unchanged: 0,
      total: 5,
    });

    const second = await seedCatalog();
    expect(second.categories).toEqual({
      created: 0,
      updated: 0,
      unchanged: 7,
      total: 7,
    });
    expect(second.areas).toEqual({
      created: 0,
      updated: 0,
      unchanged: EXPECTED_AREA_TOTAL,
      total: EXPECTED_AREA_TOTAL,
    });
    expect(second.centers).toEqual({
      created: 0,
      updated: 0,
      unchanged: 5,
      total: 5,
    });

    expect(await db.collection("wastecategories").countDocuments()).toBe(7);
    expect(await db.collection("serviceareas").countDocuments()).toBe(
      EXPECTED_AREA_TOTAL,
    );
    expect(await db.collection("recyclingcenters").countDocuments()).toBe(5);
    expect(
      await db.collection("wastecategories").countDocuments({ active: true }),
    ).toBe(6);
    expect(
      await db.collection("serviceareas").countDocuments({ active: true }),
    ).toBe(EXPECTED_ACTIVE_AREA_TOTAL);
    expect(
      await db.collection("recyclingcenters").countDocuments({ active: true }),
    ).toBe(4);
  });

  it("stores complete category content with local image paths and integer poisha prices", async () => {
    await seedCatalog();
    const plastic = await db
      .collection<WasteCategoryDocument>("wastecategories")
      .findOne({ slug: "plastic" });
    expect(plastic).not.toBeNull();
    expect(plastic).toMatchObject({
      name: "Plastic",
      active: true,
      deletedAt: null,
      pricePerKgPoisha: 2_500,
      image: {
        url: "/images/catalog/categories/plastic.svg",
        publicId: "seed-category-plastic",
      },
    });
    expect(plastic?.acceptedExamples.length).toBeGreaterThanOrEqual(1);
    expect(plastic?.acceptedExamples.length).toBeLessThanOrEqual(8);
    expect(Number.isInteger(plastic?.pricePerKgPoisha)).toBe(true);

    const inactive = await db
      .collection<WasteCategoryDocument>("wastecategories")
      .findOne({ slug: "textile" });
    expect(inactive?.active).toBe(false);

    const inactiveArea = await db
      .collection<ServiceAreaDocument>("serviceareas")
      .findOne({ name: "Ashulia" });
    expect(inactiveArea?.active).toBe(false);
    const savarArea = await db
      .collection<ServiceAreaDocument>("serviceareas")
      .findOne({ name: "Savar", city: "Dhaka" });
    expect(savarArea?.active).toBe(true);
    expect(
      await db
        .collection<ServiceAreaDocument>("serviceareas")
        .findOne({ name: "Sylhet Sadar", city: "Sylhet" }),
    ).toMatchObject({ active: true });
    const inactiveCenter = await db
      .collection("recyclingcenters")
      .findOne({ name: "Old Dhaka Sorting Shed" });
    expect(inactiveCenter?.active).toBe(false);
  });

  it("restores manually drifted seed fields without duplicating rows", async () => {
    await seedCatalog();
    await WasteCategoryModel.updateOne(
      { slug: "plastic" },
      { $set: { name: "Changed", pricePerKgPoisha: 99_999, active: false } },
    );
    await ServiceAreaModel.updateOne(
      { name: "Gulshan", city: "Dhaka" },
      { $set: { description: "Drifted" } },
    );
    await RecyclingCenterModel.updateOne(
      { name: "Uttara Circular Warehouse" },
      { $set: { active: false } },
    );

    const result = await seedCatalog();
    expect(result.categories.updated).toBe(1);
    expect(result.categories.created).toBe(0);
    expect(result.categories.unchanged).toBe(6);
    expect(result.areas.updated).toBe(1);
    expect(result.areas.unchanged).toBe(EXPECTED_AREA_TOTAL - 1);
    expect(result.centers.updated).toBe(1);
    expect(result.centers.unchanged).toBe(4);

    const restored = await WasteCategoryModel.findOne({ slug: "plastic" }).lean();
    expect(restored).toMatchObject({
      name: "Plastic",
      pricePerKgPoisha: 2_500,
      active: true,
    });
    expect(await db.collection("wastecategories").countDocuments()).toBe(7);
  });

  it("keeps soft-deleted seed rows separate and converges to one live row", async () => {
    await seedCatalog();
    await WasteCategoryModel.updateOne(
      { slug: "paper" },
      { $set: { deletedAt: new Date() } },
    );

    const result = await seedCatalog();
    expect(result.categories.created).toBe(1);
    expect(result.categories.unchanged).toBe(6);
    expect(
      await WasteCategoryModel.countDocuments({ slug: "paper", deletedAt: null }),
    ).toBe(1);
    expect(
      await WasteCategoryModel.countDocuments({ slug: "paper", deletedAt: { $ne: null } }),
    ).toBe(1);

    const again = await seedCatalog();
    expect(again.categories.created).toBe(0);
    expect(again.categories.updated).toBe(0);
  });
});

describe("GET /api/public/categories", () => {
  it("returns only active, non-deleted categories with public DTO fields", async () => {
    await seedCatalog();
    await WasteCategoryModel.updateOne(
      { slug: "paper" },
      { $set: { deletedAt: new Date() } },
    );

    const res = await request(app).get("/api/public/categories");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe(
      "public, max-age=30, stale-while-revalidate=60",
    );
    expect(res.headers["x-request-id"]).toBeTruthy();
    const data = res.body.data as Array<Record<string, unknown>>;
    expect(data.map((category) => category.slug)).toEqual(
      EXPECTED_CATEGORY_SLUGS.filter((slug) => slug !== "paper"),
    );
    for (const category of data) {
      expect(Object.keys(category).sort()).toEqual([
        "acceptedExamples",
        "description",
        "id",
        "image",
        "name",
        "pricePerKgPoisha",
        "slug",
      ]);
      expect(Object.keys(category.image as object).sort()).toEqual([
        "publicId",
        "url",
      ]);
      expect(category.active).toBeUndefined();
      expect(category.deletedAt).toBeUndefined();
      expect(category.createdAt).toBeUndefined();
      expect(category.updatedAt).toBeUndefined();
      expect(typeof category.pricePerKgPoisha).toBe("number");
      expect(Array.isArray(category.acceptedExamples)).toBe(true);
    }
    const first = data[0]!;
    expect(first).toMatchObject({
      name: "Plastic",
      slug: "plastic",
      image: {
        url: "/images/catalog/categories/plastic.svg",
        publicId: "seed-category-plastic",
      },
      pricePerKgPoisha: 2_500,
    });
  });

  it("returns an empty list when no active categories exist", async () => {
    await WasteCategoryModel.create({
      name: "Inactive Only",
      slug: "inactive-only",
      description: "Hidden from the public list.",
      image: { url: "/images/catalog/categories/plastic.svg", publicId: "x" },
      acceptedExamples: ["Nothing yet"],
      pricePerKgPoisha: 100,
      active: false,
    });
    const res = await request(app).get("/api/public/categories");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [] });
  });

  it("is public even with stale auth headers and rejects unknown query params", async () => {
    await seedCatalog();
    const publicRes = await request(app)
      .get("/api/public/categories")
      .set("Cookie", "binsmart.session_token=not-a-real-session")
      .set("Authorization", "Bearer not-a-real-jwt")
      .set("Authorization", "Bearer not-a-real-token");
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.data).toHaveLength(6);

    const badRes = await request(app).get("/api/public/categories?active=false");
    expect(badRes.status).toBe(422);
    expect(badRes.body.error).toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Validation failed",
    });
    expect(badRes.body.error.fields).toEqual([
      expect.objectContaining({ path: "", message: expect.any(String) }),
    ]);
  });
});

describe("GET /api/public/categories/:slug", () => {
  it("returns one active category by slug", async () => {
    await seedCatalog();
    const res = await request(app).get("/api/public/categories/e-waste");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe(
      "public, max-age=30, stale-while-revalidate=60",
    );
    expect(res.body.data).toMatchObject({
      name: "E-Waste",
      slug: "e-waste",
      description: expect.any(String),
      image: {
        url: "/images/catalog/categories/e-waste.svg",
        publicId: "seed-category-e-waste",
      },
      acceptedExamples: expect.any(Array),
      pricePerKgPoisha: 8_000,
    });
    expect(res.body.data.id).toMatch(/^[a-f0-9]{24}$/);
  });

  it("hides inactive, deleted, unknown and malformed slugs behind the same 404", async () => {
    await seedCatalog();
    await WasteCategoryModel.updateOne(
      { slug: "paper" },
      { $set: { deletedAt: new Date() } },
    );

    for (const slug of ["textile", "paper", "does-not-exist", "UPPER", "bad_slug"]) {
      const res = await request(app).get(`/api/public/categories/${slug}`);
      expect(res.status).toBe(404);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toEqual({
        error: {
          code: "CATEGORY_NOT_FOUND",
          message: "That waste category is not available.",
        },
      });
    }
  });

  it("rejects unknown query params", async () => {
    await seedCatalog();
    const res = await request(app).get("/api/public/categories/plastic?foo=bar");
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("GET /api/public/areas", () => {
  it("returns only active, non-deleted service areas with public DTO fields", async () => {
    await seedCatalog();
    await ServiceAreaModel.updateOne(
      { name: "Mirpur", city: "Dhaka" },
      { $set: { deletedAt: new Date() } },
    );

    const res = await request(app).get("/api/public/areas");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe(
      "public, max-age=30, stale-while-revalidate=60",
    );
    const data = res.body.data as Array<Record<string, unknown>>;
    expect(data).toHaveLength(EXPECTED_ACTIVE_AREA_TOTAL - 1);
    expect(data.some((area) => area.name === "Mirpur" && area.city === "Dhaka")).toBe(
      false,
    );
    for (const area of data) {
      expect(Object.keys(area).sort()).toEqual([
        "city",
        "description",
        "id",
        "name",
      ]);
      expect(area.active).toBeUndefined();
      expect(area.deletedAt).toBeUndefined();
      expect(typeof area.city).toBe("string");
    }
    const dhakaNames = data
      .filter((area) => area.city === "Dhaka")
      .map((area) => area.name as string);
    for (const name of EXPECTED_DHAKA_NEIGHBOURHOODS) {
      if (name === "Mirpur") continue;
      expect(dhakaNames).toContain(name);
    }
    expect(
      data.find((area) => area.name === "Savar" && area.city === "Dhaka"),
    ).toMatchObject({
      name: "Savar",
      city: "Dhaka",
      description: expect.any(String),
    });
  });

  it("hides inactive areas and rejects unknown query params", async () => {
    await seedCatalog();
    const res = await request(app).get("/api/public/areas");
    expect(res.body.data).toHaveLength(EXPECTED_ACTIVE_AREA_TOTAL);
    expect(
      res.body.data.some((area: { name: string }) => area.name === "Ashulia"),
    ).toBe(false);
    expect(
      res.body.data.some(
        (area: { name: string; city: string }) =>
          area.name === "Savar" && area.city === "Dhaka",
      ),
    ).toBe(true);

    const bad = await request(app).get("/api/public/areas?active=false");
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("catalog model integrity", () => {
  it("enforces unique live slugs/names while soft-deleted rows release them", async () => {
    await seedCatalog();

    await expect(
      WasteCategoryModel.create({
        name: "Duplicate Plastic",
        slug: "plastic",
        description: "Should conflict with the live seed row.",
        image: { url: "/x.svg", publicId: "x" },
        acceptedExamples: ["Bottles"],
        pricePerKgPoisha: 100,
      }),
    ).rejects.toMatchObject({ code: 11000 });

    await expect(
      ServiceAreaModel.create({
        name: "Dhanmondi",
        city: "Dhaka",
        description: "Duplicate live area.",
      }),
    ).rejects.toMatchObject({ code: 11000 });

    await expect(
      RecyclingCenterModel.create({
        name: "Uttara Circular Warehouse",
        address: "Elsewhere",
        description: "Duplicate live center.",
      }),
    ).rejects.toMatchObject({ code: 11000 });

    await WasteCategoryModel.updateOne(
      { slug: "plastic" },
      { $set: { deletedAt: new Date() } },
    );
    const replacement = await WasteCategoryModel.create({
      name: "Plastic Round Two",
      slug: "plastic",
      description: "Allowed after the previous row was soft-deleted.",
      image: { url: "/x.svg", publicId: "x2" },
      acceptedExamples: ["Bottles"],
      pricePerKgPoisha: 100,
    });
    expect(replacement.slug).toBe("plastic");
  });

  it("validates category shape, price, examples and strict fields", async () => {
    const base = {
      name: "Valid",
      slug: "valid",
      description: "A valid category for model tests.",
      image: { url: "/images/catalog/categories/plastic.svg", publicId: "p" },
      acceptedExamples: ["One example"],
      pricePerKgPoisha: 100,
    };

    await expect(
      WasteCategoryModel.create({ ...base, pricePerKgPoisha: 0 }),
    ).rejects.toThrow();
    await expect(
      WasteCategoryModel.create({ ...base, pricePerKgPoisha: 12.5 }),
    ).rejects.toThrow();
    await expect(
      WasteCategoryModel.create({ ...base, acceptedExamples: [] }),
    ).rejects.toThrow();
    await expect(
      WasteCategoryModel.create({
        ...base,
        acceptedExamples: Array.from({ length: 9 }, (_, i) => `Example ${i}`),
      }),
    ).rejects.toThrow();
    await expect(
      WasteCategoryModel.create({
        ...base,
        acceptedExamples: ["x".repeat(121)],
      }),
    ).rejects.toThrow();
    await expect(
      WasteCategoryModel.create({ ...base, slug: "Not A Slug" }),
    ).rejects.toThrow();
    await expect(
      WasteCategoryModel.create({
        ...base,
        role: "admin",
      } as unknown as Partial<WasteCategoryDocument>),
    ).rejects.toThrow();

    await expect(
      RecyclingCenterModel.create({
        name: "Too long address",
        address: "x".repeat(RECYCLING_CENTER_ADDRESS_MAX + 1),
        description: "Invalid address length.",
      }),
    ).rejects.toThrow();
    await expect(
      ServiceAreaModel.create({
        name: "",
        city: "Dhaka",
        description: "Missing name.",
      }),
    ).rejects.toThrow();
  });
});
