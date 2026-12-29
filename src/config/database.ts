import mongoose from "mongoose";
import type { Db } from "mongodb";
import { extractDatabaseName } from "./env-schema.js";
import { env } from "./env.js";
import { logger } from "./logger.js";

let listenersAttached = false;
let pendingConnection: Promise<typeof mongoose> | null = null;

function attachConnectionLogging(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  mongoose.connection.on("error", (error) => {
    logger.error({ err: error }, "MongoDB connection error");
  });
  mongoose.connection.on("disconnected", () => {
    logger.warn("MongoDB disconnected");
  });
}

export async function connectDatabase(uri: string = env.databaseUri): Promise<typeof mongoose> {
  const databaseName = extractDatabaseName(uri);

  if (env.nodeEnv === "test" && (!databaseName || !databaseName.endsWith("_test"))) {
    throw new Error("Refusing to connect tests to a database whose name does not end in _test");
  }
  if (env.nodeEnv !== "test" && databaseName?.endsWith("_test")) {
    throw new Error("Refusing to connect a non-test environment to a *_test database");
  }

  attachConnectionLogging();

  if (mongoose.connection.readyState === 1) {
    return mongoose;
  }

  if (!pendingConnection) {
    pendingConnection = mongoose
      .connect(uri, {
        serverSelectionTimeoutMS: 10_000,
      })
      .then(() => {
        logger.info({ database: databaseName }, "Connected to MongoDB");
        return mongoose;
      })
      .finally(() => {
        pendingConnection = null;
      });
  }

  await pendingConnection;
  return mongoose;
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

/**
 * Native MongoDB database handle for drivers and adapters that bypass
 * Mongoose (for example the Better Auth MongoDB adapter). Throws when the
 * connection is not ready so callers can map it to a 503 error.
 */
export function getDatabase(): Db {
  const db = mongoose.connection.db;
  if (mongoose.connection.readyState !== 1 || !db) {
    throw new Error("Database is not connected");
  }
  return db;
}

export async function pingDatabase(timeoutMs = 2_000): Promise<void> {
  const db = mongoose.connection.db;
  if (mongoose.connection.readyState !== 1 || !db) {
    throw new Error("Database is not connected");
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.admin().command({ ping: 1 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Database ping timed out")), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
