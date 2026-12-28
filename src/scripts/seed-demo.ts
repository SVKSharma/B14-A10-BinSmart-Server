import {
  connectDatabase,
  disconnectDatabase,
} from "../config/database.js";
import { env } from "../config/env.js";
import { seedDemoData } from "../services/demo-seed.js";

function out(message: string): void {
  process.stdout.write(`${message}\n`);
}

function fail(message: string): void {
  process.stderr.write(`${message}\n`);
}

function compactSummary(summary: Record<string, unknown>): void {
  const admin = summary.admin as
    | { cards?: Record<string, number> }
    | undefined;
  const customer = summary.customer as
    | { cards?: Record<string, number> }
    | undefined;
  const operator = summary.operator as
    | { cards?: Record<string, number> }
    | undefined;
  if (admin?.cards) {
    out(
      `Admin overview: ${admin.cards.totalRequests ?? 0} requests, ` +
        `${admin.cards.totalCustomers ?? 0} customers, ` +
        `${admin.cards.totalOperators ?? 0} operators, ` +
        `${admin.cards.completedRequests ?? 0} completed, ` +
        `${admin.cards.totalRecycledGrams ?? 0} g recycled, ` +
        `${admin.cards.totalRevenuePoisha ?? 0} poisha revenue.`,
    );
  }
  if (customer?.cards) {
    out(
      `Primary customer: ${customer.cards.totalRequests ?? 0} requests, ` +
        `${customer.cards.scheduledPickups ?? 0} scheduled, ` +
        `${customer.cards.completedRequests ?? 0} completed, ` +
        `${customer.cards.totalWasteCollectedGrams ?? 0} g collected.`,
    );
  }
  if (operator?.cards) {
    out(
      `Primary operator: ${operator.cards.totalAssignedRequests ?? 0} assigned, ` +
        `${operator.cards.newAssignedRequests ?? 0} new, ` +
        `${operator.cards.scheduledPickups ?? 0} scheduled, ` +
        `${operator.cards.completedRequests ?? 0} completed, ` +
        `${operator.cards.totalCollectedGrams ?? 0} g collected.`,
    );
  }
}

async function main(): Promise<void> {
  if (env.nodeEnv !== "development") {
    fail(
      `Refusing to seed demo rows with NODE_ENV=${env.nodeEnv}. This script only runs against the development database.`,
    );
    process.exitCode = 1;
    return;
  }

  await connectDatabase();
  try {
    out("Seeding Bin Smart demo data into the development database...");
    const result = await seedDemoData({ log: out });
    if (result.alreadySeeded) {
      out("Demo data is already present (dashboard-demo-v1 marker found).");
    } else {
      out(`Created ${result.createdRequests.length} requests.`);
    }

    if (result.accounts.length > 0) {
      out("Accounts:");
      for (const account of result.accounts) {
        out(
          `  - ${account.email} (${account.role}) ${account.created ? "[created]" : "[existing]"}`,
        );
      }
      const createdDemoAccounts = result.accounts.filter(
        (account) =>
          account.created &&
          account.email !== "admin.demo@example.com" &&
          !account.email.endsWith(".demo@example.com"),
      );
      if (createdDemoAccounts.length > 0) {
        out(
          `New demo accounts use the password: ${result.demoPassword} (they can sign in immediately).`,
        );
      }
    }

    compactSummary(result.dashboardSummary);
    out("Done. Open the admin, customer and operator dashboards to review the data.");
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  fail(
    `Could not seed demo data: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
});
