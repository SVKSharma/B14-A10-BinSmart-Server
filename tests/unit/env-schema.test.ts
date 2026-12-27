import { describe, expect, it } from "vitest";
import { extractDatabaseName, parseEnv } from "../../src/config/env-schema.js";

const baseEnv: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  PORT: "4100",
  CLIENT_URL: "http://localhost:3000/",
  SERVER_PUBLIC_URL: "https://api.example.com/",
  LOG_LEVEL: "silent",
  MONGODB_URI: "mongodb+srv://user:super-secret-pw@cluster.example/binsmart_dev?retryWrites=true",
  MONGODB_URI_TEST:
    "mongodb+srv://user:super-secret-pw@cluster.example/binsmart_test?retryWrites=true",
  BETTER_AUTH_SECRET: "test-only-better-auth-secret-32-chars-minimum",
  BETTER_AUTH_URL: "http://localhost:3000/",
  GOOGLE_CLIENT_ID: "test-google-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-google-client-secret",
  IMGBB_API_KEY: "SI_SECRET_IMGBB_KEY_QW8R2T7Y",
};

describe("extractDatabaseName", () => {
  it("reads the database from mongodb+srv URIs", () => {
    expect(extractDatabaseName("mongodb+srv://u:p@cluster.example/binsmart_test?x=1")).toBe(
      "binsmart_test",
    );
  });

  it("reads the database from multi-host mongodb URIs", () => {
    expect(
      extractDatabaseName("mongodb://u:p@host1:27017,host2:27017/binsmart_dev?replicaSet=rs0"),
    ).toBe("binsmart_dev");
  });

  it("returns null when the URI has no database path", () => {
    expect(extractDatabaseName("mongodb+srv://u:p@cluster.example?retryWrites=true")).toBeNull();
  });

  it("returns null for non-MongoDB schemes", () => {
    expect(extractDatabaseName("https://cluster.example/binsmart_dev")).toBeNull();
  });
});

describe("parseEnv", () => {
  it("selects and normalizes the test database in test mode", () => {
    const env = parseEnv(baseEnv);
    expect(env.nodeEnv).toBe("test");
    expect(env.port).toBe(4100);
    expect(env.clientUrl).toBe("http://localhost:3000");
    expect(env.serverPublicUrl).toBe("https://api.example.com");
    expect(env.betterAuthUrl).toBe("http://localhost:3000");
    expect(env.imgbbApiKey).toBe("SI_SECRET_IMGBB_KEY_QW8R2T7Y");
    expect(env.databaseName).toBe("binsmart_test");
  });

  it("selects the development database outside test mode", () => {
    const env = parseEnv({
      ...baseEnv,
      NODE_ENV: "development",
      MONGODB_URI_TEST: undefined,
    });
    expect(env.nodeEnv).toBe("development");
    expect(env.port).toBe(4100);
    expect(env.databaseName).toBe("binsmart_dev");
  });

  it("defaults port and log level when omitted", () => {
    const env = parseEnv({ ...baseEnv, PORT: "", LOG_LEVEL: undefined });
    expect(env.port).toBe(4000);
    expect(env.logLevel).toBe("info");
  });

  it("requires MONGODB_URI_TEST in test mode", () => {
    expect(() => parseEnv({ ...baseEnv, MONGODB_URI_TEST: undefined })).toThrow(
      /MONGODB_URI_TEST/,
    );
  });

  it("rejects a test database name that does not end in _test", () => {
    expect(() =>
      parseEnv({
        ...baseEnv,
        MONGODB_URI_TEST:
          "mongodb+srv://user:super-secret-pw@cluster.example/binsmart_dev?retryWrites=true",
      }),
    ).toThrow(/ending in _test/);
  });

  it("rejects a test URI missing the database path", () => {
    expect(() =>
      parseEnv({
        ...baseEnv,
        MONGODB_URI_TEST: "mongodb+srv://user:super-secret-pw@cluster.example/?retryWrites=true",
      }),
    ).toThrow(/ending in _test/);
  });

  it("requires MONGODB_URI outside test mode", () => {
    expect(() => parseEnv({ ...baseEnv, NODE_ENV: "production", MONGODB_URI: undefined })).toThrow(
      /MONGODB_URI: Required/,
    );
  });

  it("rejects a non-test environment pointing at a _test database", () => {
    expect(() =>
      parseEnv({
        ...baseEnv,
        NODE_ENV: "development",
        MONGODB_URI:
          "mongodb+srv://user:super-secret-pw@cluster.example/binsmart_test?retryWrites=true",
      }),
    ).toThrow(/Test databases are only allowed/);
  });

  it("rejects invalid URLs and ports", () => {
    expect(() => parseEnv({ ...baseEnv, CLIENT_URL: "localhost:3000" })).toThrow(/CLIENT_URL/);
    expect(() => parseEnv({ ...baseEnv, PORT: "99999" })).toThrow(/PORT/);
    expect(() => parseEnv({ ...baseEnv, PORT: "abc" })).toThrow(/PORT/);
  });

  it("never includes secret values in validation errors", () => {
    let message = "";
    try {
      parseEnv({ ...baseEnv, MONGODB_URI_TEST: "not-a-uri-with-super-secret-pw" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("MONGODB_URI_TEST");
    expect(message).not.toContain("super-secret-pw");
  });

  it("requires auth secrets and Google credentials", () => {
    expect(() => parseEnv({ ...baseEnv, BETTER_AUTH_SECRET: undefined })).toThrow(
      /BETTER_AUTH_SECRET: Required/,
    );
    expect(() => parseEnv({ ...baseEnv, BETTER_AUTH_SECRET: "too-short" })).toThrow(
      /BETTER_AUTH_SECRET: Must be at least 32 characters/,
    );
    expect(() => parseEnv({ ...baseEnv, GOOGLE_CLIENT_ID: "" })).toThrow(
      /GOOGLE_CLIENT_ID: Required/,
    );
    expect(() => parseEnv({ ...baseEnv, GOOGLE_CLIENT_SECRET: "   " })).toThrow(
      /GOOGLE_CLIENT_SECRET: Required/,
    );
  });

  it("requires BETTER_AUTH_URL to be an origin URL on the client origin", () => {
    expect(() => parseEnv({ ...baseEnv, BETTER_AUTH_URL: "not-a-url" })).toThrow(
      /BETTER_AUTH_URL/,
    );
    expect(() =>
      parseEnv({ ...baseEnv, BETTER_AUTH_URL: "http://localhost:4000" }),
    ).toThrow(/share the client origin/);
    expect(() =>
      parseEnv({ ...baseEnv, BETTER_AUTH_URL: "http://localhost:3000/api" }),
    ).toThrow(/without a path/);
    expect(
      parseEnv({
        ...baseEnv,
        CLIENT_URL: "https://app.example.com/",
        BETTER_AUTH_URL: "https://app.example.com/",
      }).betterAuthUrl,
    ).toBe("https://app.example.com");
  });

  it("never includes auth secret values in validation errors", () => {
    const shortSecret = "short-secret-value";
    let message = "";
    try {
      parseEnv({
        ...baseEnv,
        BETTER_AUTH_SECRET: shortSecret,
        GOOGLE_CLIENT_ID: "",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("BETTER_AUTH_SECRET");
    expect(message).toContain("GOOGLE_CLIENT_ID");
    expect(message).not.toContain(shortSecret);
  });

  it("defaults payment settings to SSLCommerz sandbox and keeps credentials optional at parse time", () => {
    const env = parseEnv(baseEnv);
    expect(env.paymentProvider).toBe("sslcommerz");
    expect(env.paymentSandbox).toBe(true);
    expect(env.sslcommerzStoreId).toBeUndefined();
    expect(env.sslcommerzStorePassword).toBeUndefined();

    const configured = parseEnv({
      ...baseEnv,
      PAYMENT_PROVIDER: "sslcommerz",
      PAYMENT_SANDBOX: " TRUE ",
      SSLCOMMERZ_STORE_ID: "testbox",
      SSLCOMMERZ_STORE_PASSWORD: "sandbox-secret-value",
    });
    expect(configured.paymentProvider).toBe("sslcommerz");
    expect(configured.paymentSandbox).toBe(true);
    expect(configured.sslcommerzStoreId).toBe("testbox");
    expect(configured.sslcommerzStorePassword).toBe("sandbox-secret-value");
  });

  it("rejects live payments, unknown providers and never leaks payment secrets", () => {
    expect(() => parseEnv({ ...baseEnv, PAYMENT_SANDBOX: "false" })).toThrow(
      /PAYMENT_SANDBOX/,
    );
    expect(() => parseEnv({ ...baseEnv, PAYMENT_PROVIDER: "stripe" })).toThrow(
      /PAYMENT_PROVIDER/,
    );
    const storePassword = "S21_SECRET_STORE_PASSWORD_LEAK";
    let message = "";
    try {
      parseEnv({
        ...baseEnv,
        SSLCOMMERZ_STORE_PASSWORD: storePassword,
        PAYMENT_SANDBOX: "no",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("PAYMENT_SANDBOX");
    expect(message).not.toContain(storePassword);
  });

  it("requires an ImgBB API key and never includes its value in validation errors", () => {
    expect(() => parseEnv({ ...baseEnv, IMGBB_API_KEY: undefined })).toThrow(
      /IMGBB_API_KEY: Required/,
    );
    expect(() => parseEnv({ ...baseEnv, IMGBB_API_KEY: "   " })).toThrow(
      /IMGBB_API_KEY: Required/,
    );

    const leakedKey = "SI_SECRET_IMGBB_KEY_LEAK0TEST";
    let message = "";
    try {
      parseEnv({
        ...baseEnv,
        IMGBB_API_KEY: leakedKey,
        CLIENT_URL: "not-a-url",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("CLIENT_URL");
    expect(message).not.toContain(leakedKey);
  });
});

describe("parseEnv Gemini assistant configuration", () => {
  it("treats the Gemini key as optional and defaults the model", () => {
    const defaults = parseEnv({ ...baseEnv });
    expect(defaults.geminiApiKey).toBeUndefined();
    expect(defaults.geminiModel).toBe("gemini-3.5-flash-lite");
    expect(defaults.geminiFallbackModel).toBe("gemma-4-31b");

    const empty = parseEnv({
      ...baseEnv,
      GEMINI_API_KEY: "",
      GEMINI_MODEL: "",
      GEMINI_FALLBACK_MODEL: "",
    });
    expect(empty.geminiApiKey).toBeUndefined();
    expect(empty.geminiModel).toBe("gemini-3.5-flash-lite");
    expect(empty.geminiFallbackModel).toBe("gemma-4-31b");
  });

  it("accepts a configured Gemini key and custom primary/fallback models", () => {
    const parsed = parseEnv({
      ...baseEnv,
      GEMINI_API_KEY: "test-only-gemini-key-value",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      GEMINI_FALLBACK_MODEL: "gemma-4-31b",
    });
    expect(parsed.geminiApiKey).toBe("test-only-gemini-key-value");
    expect(parsed.geminiModel).toBe("gemini-3.5-flash-lite");
    expect(parsed.geminiFallbackModel).toBe("gemma-4-31b");
  });

  it("rejects a malformed Gemini model name without echoing the API key", () => {
    const key = "SI_SECRET_GEMINI_KEY_LEAK1";
    let message = "";
    try {
      parseEnv({
        ...baseEnv,
        GEMINI_API_KEY: key,
        GEMINI_MODEL: "gemini model with spaces!",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("GEMINI_MODEL");
    expect(message).not.toContain(key);
  });
});

describe("parseEnv JWT configuration", () => {
  it("defaults the JWT issuer to BETTER_AUTH_URL and the audience to binsmart-api", () => {
    const defaults = parseEnv({ ...baseEnv });
    expect(defaults.jwtIssuer).toBe("http://localhost:3000");
    expect(defaults.jwtAudience).toBe("binsmart-api");

    const empty = parseEnv({ ...baseEnv, JWT_ISSUER: "", JWT_AUDIENCE: "   " });
    expect(empty.jwtIssuer).toBe("http://localhost:3000");
    expect(empty.jwtAudience).toBe("binsmart-api");
  });

  it("accepts explicit JWT_ISSUER and JWT_AUDIENCE overrides", () => {
    const parsed = parseEnv({
      ...baseEnv,
      JWT_ISSUER: "https://auth.example.com/",
      JWT_AUDIENCE: "binsmart-production-api",
    });
    expect(parsed.jwtIssuer).toBe("https://auth.example.com");
    expect(parsed.jwtAudience).toBe("binsmart-production-api");
  });

  it("rejects a malformed JWT_ISSUER URL", () => {
    let message = "";
    try {
      parseEnv({ ...baseEnv, JWT_ISSUER: "not-a-url" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("JWT_ISSUER");
  });
});

describe("parseEnv production transport hardening", () => {
  const productionEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    NODE_ENV: "production",
    CLIENT_URL: "https://app.example.com",
    BETTER_AUTH_URL: "https://app.example.com",
    SERVER_PUBLIC_URL: "https://api.example.com",
    MONGODB_URI_TEST: undefined,
  };

  it("accepts https origins and defaults the JWT issuer to the https auth URL", () => {
    const parsed = parseEnv(productionEnv);
    expect(parsed.nodeEnv).toBe("production");
    expect(parsed.clientUrl).toBe("https://app.example.com");
    expect(parsed.betterAuthUrl).toBe("https://app.example.com");
    expect(parsed.serverPublicUrl).toBe("https://api.example.com");
    expect(parsed.jwtIssuer).toBe("https://app.example.com");
  });

  it("rejects plain-http public URLs in production", () => {
    expect(() =>
      parseEnv({ ...productionEnv, CLIENT_URL: "http://app.example.com" }),
    ).toThrow(/CLIENT_URL: Must use https in production/);
    expect(() =>
      parseEnv({ ...productionEnv, BETTER_AUTH_URL: "http://app.example.com" }),
    ).toThrow(/BETTER_AUTH_URL: Must use https in production/);
    expect(() =>
      parseEnv({ ...productionEnv, SERVER_PUBLIC_URL: "http://api.example.com" }),
    ).toThrow(/SERVER_PUBLIC_URL: Must use https in production/);
    expect(() =>
      parseEnv({ ...productionEnv, JWT_ISSUER: "http://auth.example.com" }),
    ).toThrow(/JWT_ISSUER: Must use https in production/);
  });
});
