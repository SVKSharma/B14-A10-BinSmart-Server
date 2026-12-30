import {
  WasteCategoryModel,
  type CategoryImage,
} from "../models/waste-category.js";
import { ServiceAreaModel } from "../models/service-area.js";
import { RecyclingCenterModel } from "../models/recycling-center.js";
import { BANGLADESH_DIVISIONS } from "../data/bangladesh-locations.js";

export interface SeedCategory {
  name: string;
  slug: string;
  description: string;
  image: CategoryImage;
  acceptedExamples: string[];
  pricePerKgPoisha: number;
  active: boolean;
}

export interface SeedArea {
  name: string;
  city: string;
  description: string;
  active: boolean;
}

export interface SeedCenter {
  name: string;
  address: string;
  description: string;
  active: boolean;
}

export interface SeedCollectionResult {
  created: number;
  updated: number;
  unchanged: number;
  total: number;
}

export interface SeedCatalogResult {
  categories: SeedCollectionResult;
  areas: SeedCollectionResult;
  centers: SeedCollectionResult;
}

function categoryImage(slug: string): CategoryImage {
  return {
    url: `/images/catalog/categories/${slug}.svg`,
    publicId: `seed-category-${slug}`,
  };
}

/**
 * Every upazila from the bundled Bangladesh reference dataset becomes an
 * active, bookable service area. Existing Dhaka neighbourhood seeds keep their
 * richer descriptions, while the generated rows make every district and
 * upazila searchable in the public finder and valid in pickup requests.
 */
function buildNationalAreaSeeds(): SeedArea[] {
  const seen = new Set<string>();
  const rows: SeedArea[] = [];
  for (const division of BANGLADESH_DIVISIONS) {
    for (const district of division.districts) {
      for (const rawName of district.upazilas) {
        const name = rawName.trim();
        if (!name) continue;
        const key = `${name.toLowerCase()}::${district.name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          name,
          city: district.name,
          description: `Doorstep pickup for homes and offices across ${name}, ${district.name} district.`,
          active: true,
        });
      }
    }
  }
  return rows;
}

const NATIONAL_AREA_SEEDS = buildNationalAreaSeeds();

/**
 * Deterministic demo catalog. Six active collection categories plus one
 * inactive example; active Dhaka neighbourhoods, every upazila in Bangladesh
 * and one inactive example area; four active recycling centers plus one
 * inactive. Local illustrations live in the client
 * `public/images/catalog/categories/` folder.
 */
export const CATALOG_SEED: {
  categories: SeedCategory[];
  areas: SeedArea[];
  centers: SeedCenter[];
} = {
  categories: [
    {
      name: "Plastic",
      slug: "plastic",
      description:
        "Bottles, jugs, tubs and clean plastic packaging collected for sorting, washing and remoulding into new material.",
      image: categoryImage("plastic"),
      acceptedExamples: [
        "PET water and soft-drink bottles",
        "HDPE shampoo, oil and detergent bottles",
        "Clean plastic tubs, trays and lids",
        "Rigid plastic buckets and crates",
      ],
      pricePerKgPoisha: 2_500,
      active: true,
    },
    {
      name: "Paper & Cardboard",
      slug: "paper",
      description:
        "Dry paper, cardboard boxes, cartons and printed sheets that can be pulped and pressed into fresh paper products.",
      image: categoryImage("paper"),
      acceptedExamples: [
        "Corrugated cardboard boxes",
        "Newspapers, magazines and office paper",
        "Clean food-grade paper cartons",
        "Paper bags and envelopes",
      ],
      pricePerKgPoisha: 1_200,
      active: true,
    },
    {
      name: "Glass",
      slug: "glass",
      description:
        "Rinse-clean glass bottles and jars separated by colour and crushed into cullet for glassworks.",
      image: categoryImage("glass"),
      acceptedExamples: [
        "Clear, green and amber beverage bottles",
        "Glass food jars and sauce bottles",
        "Unbroken cosmetic glass containers",
        "Rinsed glass tumblers and bowls",
      ],
      pricePerKgPoisha: 800,
      active: true,
    },
    {
      name: "Metal",
      slug: "metal",
      description:
        "Aluminium and steel cans, clean foil and small metal scrap sorted for melting and remanufacturing.",
      image: categoryImage("metal"),
      acceptedExamples: [
        "Aluminium beverage cans",
        "Tin-plated steel food cans",
        "Clean aluminium foil and trays",
        "Small metal lids, wires and hardware",
      ],
      pricePerKgPoisha: 9_000,
      active: true,
    },
    {
      name: "Organic",
      slug: "organic",
      description:
        "Fruit and vegetable scraps, garden trimmings and other biodegradable waste turned into compost.",
      image: categoryImage("organic"),
      acceptedExamples: [
        "Fruit and vegetable peelings",
        "Cooked food leftovers without packaging",
        "Garden leaves and plant trimmings",
        "Tea leaves, coffee grounds and eggshells",
      ],
      pricePerKgPoisha: 500,
      active: true,
    },
    {
      name: "E-Waste",
      slug: "e-waste",
      description:
        "Small electronics, cables and components handled carefully so recoverable metals and plastics stay in the loop.",
      image: categoryImage("e-waste"),
      acceptedExamples: [
        "Chargers, cables and adapters",
        "Small household appliances",
        "Keyboards, mice and circuit boards",
        "Old mobile phones and tablets",
      ],
      pricePerKgPoisha: 8_000,
      active: true,
    },
    {
      name: "Textile & Fabric",
      slug: "textile",
      description:
        "Clean clothing, fabric offcuts and household textiles collected for reuse and fibre recovery once this category is activated.",
      image: categoryImage("textile"),
      acceptedExamples: [
        "Clean wearable clothing",
        "Fabric offcuts and tailoring scraps",
        "Towels, bedsheets and curtains",
        "Bags, belts and fabric accessories",
      ],
      pricePerKgPoisha: 1_000,
      active: false,
    },
  ],
  areas: [
    {
      name: "Dhanmondi",
      city: "Dhaka",
      description: "Residential blocks, lakeside walkways and local markets around Dhanmondi Lake.",
      active: true,
    },
    {
      name: "Gulshan",
      city: "Dhaka",
      description: "Apartments, embassies, offices and retail lanes across Gulshan 1 and 2.",
      active: true,
    },
    {
      name: "Banani",
      city: "Dhaka",
      description: "Compact residential streets, offices and restaurants around Banani Lake.",
      active: true,
    },
    {
      name: "Uttara",
      city: "Dhaka",
      description: "Sectors 1 to 14, including residential blocks, schools and shopping areas.",
      active: true,
    },
    {
      name: "Mirpur",
      city: "Dhaka",
      description: "Dense residential neighbourhoods, markets and light industrial pockets.",
      active: true,
    },
    {
      name: "Mohammadpur",
      city: "Dhaka",
      description: "Family apartment blocks, student housing and neighbourhood bazaars.",
      active: true,
    },
    {
      name: "Bashundhara R/A",
      city: "Dhaka",
      description: "Planned residential blocks and gated communities around Bashundhara Lake.",
      active: true,
    },
    {
      name: "Ashulia",
      city: "Dhaka District",
      description: "Outer residential and industrial areas awaiting collection route availability.",
      active: false,
    },
    ...NATIONAL_AREA_SEEDS,
  ],
  centers: [
    {
      name: "Mirpur Green Recovery Hub",
      address: "Plot 12, Mirpur 10 Roundabout, Dhaka 1216",
      description: "Manual sorting lines for plastics, metals and paper with separate glass cullet bays.",
      active: true,
    },
    {
      name: "Gulshan Material Recovery Point",
      address: "Road 11, Gulshan 1, Dhaka 1212",
      description: "Neighbourhood drop-off and sorting point serving offices and apartment blocks.",
      active: true,
    },
    {
      name: "Uttara Circular Warehouse",
      address: "Sector 7, Uttara Model Town, Dhaka 1230",
      description: "Storage, baling and onward dispatch for dry recyclables collected in northern Dhaka.",
      active: true,
    },
    {
      name: "Dhanmondi Compost & Sorting Studio",
      address: "Road 8/A, Dhanmondi, Dhaka 1209",
      description: "Small-scale organics composting and clean dry-material sorting workshop.",
      active: true,
    },
    {
      name: "Old Dhaka Sorting Shed",
      address: "Waiz Ghat Road, Old Dhaka, Dhaka 1100",
      description: "Legacy sorting shed being refurbished before it reopens for collections.",
      active: false,
    },
  ],
};

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

interface SeedModel {
  find(query: Record<string, unknown>): {
    lean(): Promise<Record<string, unknown>[]>;
  };
  insertMany(docs: Record<string, unknown>[]): Promise<unknown>;
  bulkWrite(operations: Record<string, unknown>[]): Promise<unknown>;
}

function seedKey(record: Record<string, unknown>, fields: readonly string[]): string {
  return JSON.stringify(fields.map((field) => record[field]));
}

async function upsertSeedRows<T extends object>(
  rows: T[],
  keyFields: readonly string[],
  model: SeedModel,
): Promise<SeedCollectionResult> {
  let unchanged = 0;
  const existingRows = await model.find({ deletedAt: null }).lean();
  const existingByKey = new Map<string, Record<string, unknown>>();
  for (const existing of existingRows) {
    existingByKey.set(seedKey(existing, keyFields), existing);
  }

  const toInsert: Record<string, unknown>[] = [];
  const updateOperations: Record<string, unknown>[] = [];

  for (const row of rows) {
    const record = row as Record<string, unknown>;
    const existing = existingByKey.get(seedKey(record, keyFields));
    if (!existing) {
      toInsert.push(record);
      continue;
    }
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!sameValue(existing[key], value)) changes[key] = value;
    }
    if (Object.keys(changes).length === 0) {
      unchanged += 1;
    } else {
      updateOperations.push({
        updateOne: {
          filter: { _id: existing._id },
          update: { $set: changes },
        },
      });
    }
  }

  if (toInsert.length > 0) await model.insertMany(toInsert);
  if (updateOperations.length > 0) await model.bulkWrite(updateOperations);

  return {
    created: toInsert.length,
    updated: updateOperations.length,
    unchanged,
    total: rows.length,
  };
}

const categoryModel = WasteCategoryModel as unknown as SeedModel;
const areaModel = ServiceAreaModel as unknown as SeedModel;
const centerModel = RecyclingCenterModel as unknown as SeedModel;

/**
 * Inserts or converges the deterministic demo catalog. Running it repeatedly
 * leaves the same live rows with no duplicates; manually edited fields are
 * restored to the seed values. Soft-deleted rows are ignored (live uniqueness).
 */
export async function seedCatalog(): Promise<SeedCatalogResult> {
  const [categories, areas, centers] = await Promise.all([
    upsertSeedRows(CATALOG_SEED.categories, ["slug"], categoryModel),
    upsertSeedRows(CATALOG_SEED.areas, ["name", "city"], areaModel),
    upsertSeedRows(CATALOG_SEED.centers, ["name"], centerModel),
  ]);
  return { categories, areas, centers };
}
