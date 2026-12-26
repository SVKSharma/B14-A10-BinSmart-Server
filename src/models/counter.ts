import { getDatabase } from "../config/database.js";

/**
 * Durable counters for human-facing sequence numbers. Each key is a single
 * document (`_id: string`) incremented atomically with `$inc` upsert, so
 * concurrent submissions never receive the same value without transactions.
 */
export const COUNTERS_COLLECTION = "counters";

export interface CounterDocument {
  _id: string;
  seq: number;
}

/** Atomically increments and returns the next value for a counter key. */
export async function nextCounterValue(key: string): Promise<number> {
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new Error("Counter key is required.");
  }
  const counters = getDatabase().collection<CounterDocument>(
    COUNTERS_COLLECTION,
  );
  const updated = await counters.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  if (
    !updated ||
    !Number.isSafeInteger(updated.seq) ||
    updated.seq < 1
  ) {
    throw new Error(`Counter ${key} did not return a positive sequence value.`);
  }
  return updated.seq;
}
