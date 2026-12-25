import {
  connectDatabase,
  disconnectDatabase,
} from "../config/database.js";
import { env } from "../config/env.js";
import { seedCatalog } from "../services/catalog-seed.js";

function out(message: string): void {
  process.stdout.write(`${message}\n`);
}

function fail(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function main(): Promise<void> {
  await connectDatabase();
  try {
    const result = await seedCatalog();
    out(`Catalog seed complete (${env.nodeEnv} database).`);
    for (const [label, counts] of [
      ["Categories", result.categories],
      ["Service areas", result.areas],
      ["Recycling centers", result.centers],
    ] as const) {
      out(
        `${label}: ${counts.created} created, ${counts.updated} updated, ${counts.unchanged} unchanged (${counts.total} total).`,
      );
    }
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  fail(
    `Could not seed the catalog: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
});
