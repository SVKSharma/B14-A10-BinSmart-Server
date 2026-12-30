import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
});

afterAll(async () => {
  await disconnectDatabase();
});

describe("GET /", () => {
  it("returns a public running status without authentication", async () => {
    const response = await request(createApp()).get("/");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: "Bin Smart Server is running",
      service: "bin-smart-server",
      health: "/api/health",
    });
  });
});

describe("GET /api/health", () => {
  it("returns service and database status when connected", async () => {
    const response = await request(createApp()).get("/api/health");

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      status: "ok",
      service: "bin-smart-server",
      environment: "test",
      database: "connected",
    });
    expect(typeof response.body.data.uptimeSeconds).toBe("number");
    expect(new Date(response.body.data.timestamp).toString()).not.toBe("Invalid Date");
  });

  it("returns 503 when the database is disconnected", async () => {
    await disconnectDatabase();
    const response = await request(createApp()).get("/api/health");

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: { code: "SERVICE_UNAVAILABLE", message: "Database is not available" },
    });

    await connectDatabase();
  });
});

describe("foundation middleware", () => {
  it("sets security headers and hides x-powered-by", async () => {
    const response = await request(createApp()).get("/api/health");

    expect(response.headers["x-powered-by"]).toBeUndefined();
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("returns a consistent error body for unknown routes", async () => {
    const response = await request(createApp()).get("/api/does-not-exist");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: "NOT_FOUND", message: "Route GET /api/does-not-exist not found" },
    });
  });

  it("returns 400 for malformed JSON bodies", async () => {
    const response = await request(createApp())
      .post("/api/does-not-exist")
      .set("Content-Type", "application/json")
      .send('{"broken":');

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("INVALID_JSON");
  });

  it("returns 413 for oversized JSON bodies", async () => {
    const response = await request(createApp())
      .post("/api/does-not-exist")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ data: "x".repeat(1_100_000) }));

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("generates a request id and echoes a valid incoming one", async () => {
    const generated = await request(createApp()).get("/api/health");
    expect(generated.headers["x-request-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const echoed = await request(createApp())
      .get("/api/health")
      .set("x-request-id", "client-request-123");
    expect(echoed.headers["x-request-id"]).toBe("client-request-123");

    const rejected = await request(createApp())
      .get("/api/health")
      .set("x-request-id", "bad id with spaces");
    expect(rejected.headers["x-request-id"]).not.toBe("bad id with spaces");
  });

  it("rate limits /api requests and returns the standard error shape", async () => {
    const app = createApp({ rateLimit: { limit: 2, windowMs: 60_000 } });

    const first = await request(app).get("/api/does-not-exist");
    const second = await request(app).get("/api/does-not-exist");
    const third = await request(app).get("/api/does-not-exist");

    expect(first.status).toBe(404);
    expect(second.status).toBe(404);
    expect(third.status).toBe(429);
    expect(third.body).toEqual({
      error: { code: "RATE_LIMITED", message: "Too many requests. Please try again later." },
    });
    expect(third.headers["ratelimit-policy"]).toBeDefined();
  });
});
