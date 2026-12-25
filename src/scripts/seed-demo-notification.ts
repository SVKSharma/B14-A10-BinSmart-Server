import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../config/database.js";
import { isUserRole, type UserRole } from "../lib/auth-policy.js";
import { deliverNotification } from "../services/notifications.js";

function out(message: string): void {
  process.stdout.write(`${message}\n`);
}

function fail(message: string): void {
  process.stderr.write(`${message}\n`);
}

function landingPath(role: UserRole): string {
  if (role === "operator") return "/operator/dashboard";
  if (role === "admin") return "/admin/dashboard";
  return "/dashboard";
}

async function main(): Promise<void> {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) {
    fail("Usage: npm run demo:notification -- <account-email>");
    process.exitCode = 1;
    return;
  }

  await connectDatabase();
  try {
    const db = getDatabase();
    const user = await db.collection("user").findOne({ email });
    if (!user) {
      fail(`No account found for ${email}.`);
      process.exitCode = 1;
      return;
    }
    const rawRole = (user as { role?: unknown }).role;
    const role = isUserRole(rawRole) ? rawRole : null;
    if (!role) {
      fail("That account has an invalid role; nothing was written.");
      process.exitCode = 1;
      return;
    }

    const userId = String(user._id);
    const result = await deliverNotification({
      userId,
      type: "SYSTEM",
      title: "Welcome to your notification centre",
      body: "Updates about your pickup requests, payments and recycling will appear here.",
      link: landingPath(role),
      dedupeKey: `demo-welcome:${userId}`,
    });

    out(
      `${result.alreadyExisted ? "Already present" : "Created"} notification ${result.notification.id} for ${email} (${role}).`,
    );
    out("Sign in as that user and open /notifications (or the bell) to see it.");
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  fail(
    `Could not seed the demo notification: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
});
