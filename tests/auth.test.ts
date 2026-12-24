import express from "express";
import { ObjectId, type Db } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getAuth, resetAuthRuntime } from "../src/config/auth.js";
import { connectDatabase, disconnectDatabase, getDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import {
  requireAuth,
  requireCompleteCustomer,
  requireRole,
} from "../src/middleware/auth.js";
import { errorHandler } from "../src/middleware/error-handler.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 10_000, windowMs: 60_000 } });
const guardApp = createGuardApp();

let db: Db;

function createGuardApp() {
  const guard = express();
  guard.get("/guard/auth", requireAuth(), (req, res) => {
    res.json({
      data: { userId: req.auth?.userId, role: req.auth?.user.role },
    });
  });
  guard.get(
    "/guard/operator",
    requireAuth(),
    requireRole("operator"),
    (req, res) => {
      res.json({ data: { role: req.auth?.user.role } });
    },
  );
  guard.get("/guard/admin", requireAuth(), requireRole("admin"), (req, res) => {
    res.json({ data: { role: req.auth?.user.role } });
  });
  guard.get(
    "/guard/customer-action",
    requireAuth(),
    requireCompleteCustomer,
    (_req, res) => {
      res.json({ data: { allowed: true } });
    },
  );
  guard.use(errorHandler);
  return guard;
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw;
  return typeof raw === "string" ? [raw] : [];
}

function sessionSetCookie(res: request.Response): string {
  return setCookies(res).find((c) => c.startsWith("binsmart.session_token=")) ?? "";
}

function sessionCookie(res: request.Response): string {
  return sessionSetCookie(res).split(";")[0] ?? "";
}

let emailCounter = 0;
function nextEmail(prefix = "user"): string {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.com`;
}

interface SignupOverrides {
  name?: string;
  email?: string;
  password?: string;
  phone?: string | null;
  [key: string]: unknown;
}

async function signUp(
  overrides: SignupOverrides = {},
  origin = ORIGIN,
): Promise<{ res: request.Response; email: string }> {
  const body: Record<string, unknown> = {
    name: "Test Customer",
    email: nextEmail(),
    password: "Secret123",
    phone: "01712345678",
    ...overrides,
  };
  if (overrides.phone === null) delete body.phone;
  const res = await request(app)
    .post("/api/auth/sign-up/email")
    .set("Origin", origin)
    .send(body);
  return { res, email: String(body.email).toLowerCase() };
}

async function createCustomer(overrides: SignupOverrides = {}) {
  const { res, email } = await signUp(overrides);
  expect(res.status).toBe(200);
  const cookie = sessionCookie(res);
  expect(cookie).toContain("binsmart.session_token=");
  return { res, email, cookie, userId: String(res.body.user.id) };
}

async function signIn(email: string, password: string) {
  return request(app)
    .post("/api/auth/sign-in/email")
    .set("Origin", ORIGIN)
    .send({ email, password });
}

function getMe(cookie?: string) {
  const req = request(app).get("/api/me");
  if (cookie) req.set("Cookie", cookie);
  return req;
}

function guardGet(path: string, cookie?: string) {
  const req = request(guardApp).get(path);
  if (cookie) req.set("Cookie", cookie);
  return req;
}

async function createGoogleStyleUser(email: string, name = "Google User") {
  const userId = new ObjectId();
  const now = new Date();
  await db.collection("user").insertOne({
    _id: userId,
    name,
    email,
    emailVerified: true,
    image: "https://example.com/avatar.png",
    role: "customer",
    phone: null,
    mustChangePassword: false,
    createdAt: now,
    updatedAt: now,
  });
  const context = await getAuth().$context;
  const password = await context.password.hash("GooglePass1");
  await context.internalAdapter.linkAccount({
    userId: userId.toString(),
    providerId: "credential",
    accountId: userId.toString(),
    password,
  });
  return userId.toString();
}

async function callValidateUserInfo(
  user: Record<string, unknown>,
  source: Record<string, unknown>,
) {
  const validate = getAuth().options.user?.validateUserInfo;
  if (!validate) throw new Error("validateUserInfo must be configured");
  return validate(
    { user, source } as unknown as Parameters<typeof validate>[0],
  );
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
});

beforeEach(async () => {
  await Promise.all(
    ["user", "session", "account", "verification"].map((name) =>
      db.collection(name).deleteMany({}),
    ),
  );
});

afterAll(async () => {
  await Promise.all(
    ["user", "session", "account", "verification"].map((name) =>
      db.collection(name).deleteMany({}),
    ),
  );
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("email/password signup", () => {
  it("creates a customer with normalized fields, ignores privileged inputs, sets a session cookie and serves /api/me", async () => {
    const { res, email } = await signUp({
      name: "  Rahim   Uddin ",
      email: "Rahim@Example.com",
      phone: "+880 1712-345678",
      role: "admin",
      mustChangePassword: true,
    });

    expect(res.status).toBe(200);
    const setCookie = sessionSetCookie(res);
    expect(setCookie).toMatch(/^binsmart\.session_token=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//i);
    expect(setCookie).toMatch(/Max-Age=604800/i);
    expect(setCookie).not.toMatch(/;\s*Secure/i);
    expect(setCookie).not.toMatch(/;\s*Domain=/i);

    const userDoc = await db.collection("user").findOne({ email });
    expect(userDoc).not.toBeNull();
    expect(userDoc).toMatchObject({
      name: "Rahim Uddin",
      email: "rahim@example.com",
      phone: "01712345678",
      role: "customer",
      mustChangePassword: false,
    });
    expect(userDoc?.disabledAt ?? null).toBeNull();

    const accountDoc = await db
      .collection("account")
      .findOne({ userId: userDoc?._id, providerId: "credential" });
    expect(accountDoc).not.toBeNull();
    expect(typeof accountDoc?.password).toBe("string");
    expect(accountDoc?.password).not.toBe("Secret123");
    expect(String(accountDoc?.password).length).toBeGreaterThan(20);

    const cookie = sessionCookie(res);
    const me = await getMe(cookie);
    expect(me.status).toBe(200);
    expect(me.headers["cache-control"]).toBe("no-store");
    expect(me.body).toEqual({
      data: {
        id: String(userDoc?._id),
        role: "customer",
        name: "Rahim Uddin",
        email: "rahim@example.com",
        phone: "01712345678",
        image: null,
        onboardingComplete: true,
        mustChangePassword: false,
      },
    });
  });

  it("rejects attempts to set disabledAt during signup without creating an account", async () => {
    const { res, email } = await signUp({
      email: "disabled-attempt@example.com",
      disabledAt: "2026-01-01T00:00:00.000Z",
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("FIELD_NOT_ALLOWED");
    expect(await db.collection("user").findOne({ email })).toBeNull();
  });

  it.each([
    ["missing phone", { phone: null }, 400, "PHONE_REQUIRED"],
    ["invalid phone", { phone: "12345" }, 400, "INVALID_PHONE"],
    ["non-Bangladeshi phone", { phone: "+14155550123" }, 400, "INVALID_PHONE"],
    ["short password", { password: "Abc1234" }, 400, "INVALID_PASSWORD"],
    ["password without digit", { password: "abcdefgh" }, 400, "INVALID_PASSWORD"],
    ["password without letter", { password: "12345678" }, 400, "INVALID_PASSWORD"],
    ["blank name", { name: "   " }, 400, "INVALID_NAME"],
  ] as const)(
    "rejects %s and creates no user",
    async (label, overrides, status, code) => {
      const { res, email } = await signUp({ email: `${label.replace(/\s+/g, "-")}@example.com`, ...overrides });

      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
      expect(await db.collection("user").findOne({ email })).toBeNull();
    },
  );

  it("rejects duplicate emails case-insensitively without creating a second account", async () => {
    const first = await createCustomer({ email: "duplicate@example.com" });
    expect(first.res.status).toBe(200);

    const { res } = await signUp({ email: "DUPLICATE@example.com" });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
    expect(await db.collection("user").countDocuments({})).toBe(1);
    expect(await db.collection("account").countDocuments({})).toBe(1);
  });

  it("rejects untrusted origins", async () => {
    const { res, email } = await signUp(
      { email: "evil-origin@example.com" },
      "https://evil.example",
    );

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("INVALID_ORIGIN");
    expect(await db.collection("user").findOne({ email })).toBeNull();
  });
});

describe("sign-in, sign-out and Google configuration", () => {
  it("returns 401 for unauthenticated /api/me with the standard error shape", async () => {
    const res = await getMe();

    expect(res.status).toBe(401);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Authentication required." },
    });
  });

  it("authenticates with email and password and revokes the session on sign-out", async () => {
    await createCustomer({ email: "login@example.com", password: "Secret123" });

    const wrong = await signIn("login@example.com", "WrongPass1");
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe("INVALID_EMAIL_OR_PASSWORD");
    expect(sessionCookie(wrong)).toBe("");

    const unknown = await signIn("nobody@example.com", "Secret123");
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe("INVALID_EMAIL_OR_PASSWORD");

    const ok = await signIn("LOGIN@example.com", "Secret123");
    expect(ok.status).toBe(200);
    const cookie = sessionCookie(ok);
    expect(cookie).toContain("binsmart.session_token=");

    const me = await getMe(cookie);
    expect(me.status).toBe(200);
    expect(me.body.data.role).toBe("customer");

    const signOut = await request(app)
      .post("/api/auth/sign-out")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({});
    expect(signOut.status).toBe(200);
    expect(signOut.body).toEqual({ success: true });

    const afterSignOut = await getMe(cookie);
    expect(afterSignOut.status).toBe(401);
    const sessionLookup = await request(app)
      .get("/api/auth/get-session")
      .set("Cookie", cookie);
    expect(sessionLookup.status).toBe(200);
    expect(sessionLookup.body).toBeNull();
  });

  it("wires Google OAuth with the app callback URL and never exposes the client secret", async () => {
    const res = await request(app)
      .post("/api/auth/sign-in/social")
      .set("Origin", ORIGIN)
      .send({ provider: "google", callbackURL: "/dashboard" });

    expect(res.status).toBe(200);
    expect(res.body.redirect).toBe(true);
    const authorizeUrl = new URL(String(res.body.url));
    expect(authorizeUrl.origin).toBe("https://accounts.google.com");
    expect(authorizeUrl.pathname).toBe("/o/oauth2/v2/auth");
    expect(authorizeUrl.searchParams.get("client_id")).toBe(env.googleClientId);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(
      `${env.clientUrl}/api/auth/callback/google`,
    );
    expect(authorizeUrl.searchParams.get("response_type")).toBe("code");
    expect(authorizeUrl.searchParams.get("scope")).toContain("email");
    expect(authorizeUrl.searchParams.get("scope")).toContain("profile");
    expect(JSON.stringify(res.body)).not.toContain(env.googleClientSecret);
  });

  it("disables implicit account linking and enforces OAuth/email-password user validation", async () => {
    const options = getAuth().options;
    const linking = options.account?.accountLinking as
      | { enabled?: boolean; disableImplicitLinking?: boolean }
      | undefined;
    expect(linking?.enabled).toBe(false);
    expect(linking?.disableImplicitLinking).toBe(true);
    expect(options.user?.additionalFields?.role).toMatchObject({
      defaultValue: "customer",
      input: false,
    });

    const base = { id: "507f1f77bcf86cd799439011", email: "a@example.com", name: "A" };
    const oauthSource = { method: "oauth", oauth: { providerId: "google" } };

    await expect(
      callValidateUserInfo(
        { ...base, phone: "01712345678", role: "customer" },
        oauthSource,
      ),
    ).resolves.toMatchObject({ error: "OAUTH_PHONE_NOT_ALLOWED" });

    await expect(
      callValidateUserInfo(
        { ...base, phone: null, role: "operator" },
        oauthSource,
      ),
    ).resolves.toMatchObject({ error: "INVALID_ROLE" });

    await expect(
      callValidateUserInfo({ ...base, phone: null, role: "customer" }, oauthSource),
    ).resolves.toBeUndefined();

    await expect(
      callValidateUserInfo(
        { ...base, phone: null, role: "customer" },
        { method: "email-password" },
      ),
    ).resolves.toMatchObject({ error: "PHONE_REQUIRED" });

    await expect(
      callValidateUserInfo(
        { ...base, phone: "01712345678", role: "customer" },
        { method: "email-password" },
      ),
    ).resolves.toBeUndefined();
  });
});

describe("profile update endpoint protections", () => {
  it("normalizes name updates but rejects role and disabledAt changes", async () => {
    const { cookie, email } = await createCustomer();

    const roleAttempt = await request(app)
      .post("/api/auth/update-user")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ role: "admin" });
    expect(roleAttempt.status).toBe(400);
    expect(roleAttempt.body.code).toBe("FIELD_NOT_ALLOWED");

    const disabledAttempt = await request(app)
      .post("/api/auth/update-user")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ disabledAt: "2026-01-01T00:00:00.000Z" });
    expect(disabledAttempt.status).toBe(400);
    expect(disabledAttempt.body.code).toBe("FIELD_NOT_ALLOWED");

    let userDoc = await db.collection("user").findOne({ email });
    expect(userDoc?.role).toBe("customer");
    expect(userDoc?.disabledAt ?? null).toBeNull();

    const nameUpdate = await request(app)
      .post("/api/auth/update-user")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ name: "  Updated   Name " });
    expect(nameUpdate.status).toBe(200);

    userDoc = await db.collection("user").findOne({ email });
    expect(userDoc?.name).toBe("Updated Name");
    const me = await getMe(cookie);
    expect(me.body.data.name).toBe("Updated Name");
  });
});

describe("role, status and ownership guards", () => {
  it("reads the role from the database on every request and enforces role gates", async () => {
    const { cookie, email } = await createCustomer({ email: "roles@example.com" });

    expect((await guardGet("/guard/auth")).status).toBe(401);
    expect((await guardGet("/guard/auth", cookie)).status).toBe(200);
    expect((await guardGet("/guard/operator", cookie)).status).toBe(403);
    expect((await guardGet("/guard/admin", cookie)).status).toBe(403);
    expect((await guardGet("/guard/customer-action", cookie)).status).toBe(200);

    await db.collection("user").updateOne({ email }, { $set: { role: "admin" } });

    const meAsAdmin = await getMe(cookie);
    expect(meAsAdmin.status).toBe(200);
    expect(meAsAdmin.body.data.role).toBe("admin");
    expect((await guardGet("/guard/admin", cookie)).status).toBe(200);
    expect((await guardGet("/guard/operator", cookie)).status).toBe(403);
    expect((await guardGet("/guard/customer-action", cookie)).status).toBe(403);

    await db.collection("user").updateOne({ email }, { $set: { role: "operator" } });

    expect((await guardGet("/guard/operator", cookie)).status).toBe(200);
    expect((await guardGet("/guard/admin", cookie)).status).toBe(403);
    expect((await getMe(cookie)).body.data.role).toBe("operator");

    await db.collection("user").updateOne({ email }, { $set: { role: "superadmin" } });

    const invalidRoleMe = await getMe(cookie);
    expect(invalidRoleMe.status).toBe(403);
    expect(invalidRoleMe.body.error.code).toBe("FORBIDDEN");
    const invalidRoleGuard = await guardGet("/guard/auth", cookie);
    expect(invalidRoleGuard.status).toBe(403);
    expect(invalidRoleGuard.body.error.code).toBe("FORBIDDEN");
  });

  it("rejects disabled accounts on existing sessions and blocks new sign-ins", async () => {
    const { cookie, email, res } = await createCustomer({
      email: "disabled@example.com",
    });
    const userId = res.body.user.id;

    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(String(userId)) }, { $set: { disabledAt: new Date() } });

    const me = await getMe(cookie);
    expect(me.status).toBe(403);
    expect(me.body.error).toEqual({
      code: "ACCOUNT_DISABLED",
      message: "This account has been disabled.",
    });
    const guard = await guardGet("/guard/auth", cookie);
    expect(guard.status).toBe(403);
    expect(guard.body.error.code).toBe("ACCOUNT_DISABLED");

    const sessionsBefore = await db.collection("session").countDocuments({});
    const signInAttempt = await signIn(email, "Secret123");
    expect(signInAttempt.status).toBe(403);
    expect(signInAttempt.body.code).toBe("ACCOUNT_DISABLED");
    expect(await db.collection("session").countDocuments({})).toBe(sessionsBefore);

    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(String(userId)) }, { $set: { disabledAt: null } });

    const restored = await signIn(email, "Secret123");
    expect(restored.status).toBe(200);
    expect((await getMe(sessionCookie(restored))).status).toBe(200);
  });
});

describe("forced password change", () => {
  it("blocks an operator with mustChangePassword until the password is changed through the wrapper", async () => {
    const { cookie: originalCookie, email, userId } = await createCustomer({
      email: "operator@example.com",
      password: "TempPass1",
    });
    await db.collection("user").updateOne(
      { _id: new ObjectId(userId) },
      { $set: { role: "operator", mustChangePassword: true } },
    );

    const meBefore = await getMe(originalCookie);
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.data).toMatchObject({
      role: "operator",
      mustChangePassword: true,
    });

    const blocked = await guardGet("/guard/operator", originalCookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toEqual({
      code: "PASSWORD_CHANGE_REQUIRED",
      message: "Change your temporary password before continuing.",
    });

    const blockedComplete = await request(app)
      .post("/api/me/complete-profile")
      .set("Origin", ORIGIN)
      .set("Cookie", originalCookie)
      .send({ phone: "01912345678" });
    expect(blockedComplete.status).toBe(403);
    expect(blockedComplete.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");

    const unauthChange = await request(app)
      .post("/api/me/change-password")
      .set("Origin", ORIGIN)
      .send({ currentPassword: "TempPass1", newPassword: "NewPass123" });
    expect(unauthChange.status).toBe(401);

    const wrongCurrent = await request(app)
      .post("/api/me/change-password")
      .set("Origin", ORIGIN)
      .set("Cookie", originalCookie)
      .send({ currentPassword: "WrongPass1", newPassword: "NewPass123" });
    expect(wrongCurrent.status).toBe(400);
    expect(wrongCurrent.body.error).toEqual({
      code: "INVALID_PASSWORD",
      message: "Invalid password",
    });

    const weakNew = await request(app)
      .post("/api/me/change-password")
      .set("Origin", ORIGIN)
      .set("Cookie", originalCookie)
      .send({ currentPassword: "TempPass1", newPassword: "abcdefgh" });
    expect(weakNew.status).toBe(422);
    expect(weakNew.body.error.code).toBe("VALIDATION_ERROR");
    expect(weakNew.body.error.fields).toEqual([
      {
        path: "newPassword",
        message: "Password must include at least one letter and one number.",
      },
    ]);

    const flagStillSet = await db.collection("user").findOne({ email });
    expect(flagStillSet?.mustChangePassword).toBe(true);

    const changed = await request(app)
      .post("/api/me/change-password")
      .set("Origin", ORIGIN)
      .set("Cookie", originalCookie)
      .send({ currentPassword: "TempPass1", newPassword: "NewPass123" });

    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({
      role: "operator",
      mustChangePassword: false,
    });
    const newCookie = sessionCookie(changed);
    expect(newCookie).toContain("binsmart.session_token=");
    expect(newCookie).not.toBe(originalCookie);

    const docAfter = await db.collection("user").findOne({ email });
    expect(docAfter?.mustChangePassword).toBe(false);

    expect((await getMe(originalCookie)).status).toBe(401);
    expect((await getMe(newCookie)).status).toBe(200);
    const allowed = await guardGet("/guard/operator", newCookie);
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.role).toBe("operator");

    expect((await signIn(email, "TempPass1")).status).toBe(401);
    const newLogin = await signIn(email, "NewPass123");
    expect(newLogin.status).toBe(200);
    expect(newLogin.body.user.role).toBe("operator");
  });

  it("clears the flag only after a successful direct Better Auth change-password", async () => {
    const { cookie, email } = await createCustomer({
      email: "direct-change@example.com",
      password: "TempPass1",
    });
    await db
      .collection("user")
      .updateOne({ email }, { $set: { mustChangePassword: true } });

    const failed = await request(app)
      .post("/api/auth/change-password")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ currentPassword: "WrongPass1", newPassword: "NewPass123" });
    expect(failed.status).toBe(400);
    expect((await db.collection("user").findOne({ email }))?.mustChangePassword).toBe(
      true,
    );

    const direct = await request(app)
      .post("/api/auth/change-password")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({
        currentPassword: "TempPass1",
        newPassword: "NewPass123",
        revokeOtherSessions: true,
      });
    expect(direct.status).toBe(200);
    expect((await db.collection("user").findOne({ email }))?.mustChangePassword).toBe(
      false,
    );
    expect(sessionCookie(direct)).toContain("binsmart.session_token=");
  });
});

describe("Google onboarding gate", () => {
  it("lets a Google-created customer sign in, blocks customer actions until phone onboarding, then completes the profile", async () => {
    const userId = await createGoogleStyleUser("google.user@example.com");

    const login = await signIn("google.user@example.com", "GooglePass1");
    expect(login.status).toBe(200);
    const cookie = sessionCookie(login);

    const me = await getMe(cookie);
    expect(me.status).toBe(200);
    expect(me.body.data).toEqual({
      id: userId,
      role: "customer",
      name: "Google User",
      email: "google.user@example.com",
      phone: null,
      image: "https://example.com/avatar.png",
      onboardingComplete: false,
      mustChangePassword: false,
    });

    expect((await guardGet("/guard/auth", cookie)).status).toBe(200);
    expect((await guardGet("/guard/operator", cookie)).status).toBe(403);
    const blocked = await guardGet("/guard/customer-action", cookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toEqual({
      code: "PROFILE_INCOMPLETE",
      message: "Complete your phone number to continue.",
    });

    const invalidPhone = await request(app)
      .post("/api/me/complete-profile")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ phone: "12345" });
    expect(invalidPhone.status).toBe(422);
    expect(invalidPhone.body.error.code).toBe("VALIDATION_ERROR");
    expect(invalidPhone.body.error.fields[0].path).toBe("phone");

    const privilegeAttempt = await request(app)
      .post("/api/me/complete-profile")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ phone: "01712345678", role: "admin" });
    expect(privilegeAttempt.status).toBe(422);
    expect(privilegeAttempt.body.error.code).toBe("VALIDATION_ERROR");
    const stillCustomer = await db
      .collection("user")
      .findOne({ _id: new ObjectId(userId) });
    expect(stillCustomer?.role).toBe("customer");
    expect(stillCustomer?.phone ?? null).toBeNull();

    const unauthComplete = await request(app)
      .post("/api/me/complete-profile")
      .set("Origin", ORIGIN)
      .send({ phone: "01712345678" });
    expect(unauthComplete.status).toBe(401);

    const completed = await request(app)
      .post("/api/me/complete-profile")
      .set("Origin", ORIGIN)
      .set("Cookie", cookie)
      .send({ phone: "+880 1812-345678", name: "  Google   User  " });
    expect(completed.status).toBe(200);
    expect(completed.body.data).toMatchObject({
      id: userId,
      role: "customer",
      name: "Google User",
      phone: "01812345678",
      image: "https://example.com/avatar.png",
      onboardingComplete: true,
      mustChangePassword: false,
    });

    const afterComplete = await guardGet("/guard/customer-action", cookie);
    expect(afterComplete.status).toBe(200);
    expect(afterComplete.body.data.allowed).toBe(true);

    const doc = await db.collection("user").findOne({ _id: new ObjectId(userId) });
    expect(doc).toMatchObject({
      name: "Google User",
      phone: "01812345678",
      role: "customer",
    });
  });
});
