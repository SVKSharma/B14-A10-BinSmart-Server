import { ObjectId, type Collection, type Db, type WithId } from "mongodb";
import {
  isUserRole,
  normalizePhone,
  type UserRole,
} from "../lib/auth-policy.js";

/**
 * Raw Better Auth user document shape in the `user` collection. Better Auth
 * owns the collection; the app only reads it for authorization and updates
 * its own extended profile fields.
 */
export interface AuthUserDocument {
  _id: ObjectId;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  phone?: string | null;
  role?: string;
  disabledAt?: Date | null;
  mustChangePassword?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type AuthUserRecord = WithId<AuthUserDocument>;

export interface MeResponse {
  id: string;
  role: UserRole;
  name: string;
  email: string;
  phone: string | null;
  image: string | null;
  onboardingComplete: boolean;
  mustChangePassword: boolean;
  /** False for Google-only accounts, which have no Bin Smart password. */
  hasPassword: boolean;
}

export interface AuthProfileUpdate {
  phone?: string;
  name?: string;
  image?: string | null;
  mustChangePassword?: boolean;
}

export function authUserCollection(db: Db): Collection<AuthUserDocument> {
  return db.collection<AuthUserDocument>("user");
}

function toObjectId(id: string): ObjectId | null {
  if (!/^[0-9a-f]{24}$/i.test(id)) return null;
  try {
    return new ObjectId(id);
  } catch {
    return null;
  }
}

/**
 * True when the Better Auth session referenced by a JWT is still present and
 * unexpired. Ties stateless access tokens to session revocation (sign-out,
 * password change, operator deactivation) without re-reading cookies.
 */
export async function hasActiveSession(
  db: Db,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const sid = toObjectId(sessionId);
  const uid = toObjectId(userId);
  if (!sid || !uid) return false;
  const session = await db.collection("session").findOne(
    { _id: sid, userId: uid, expiresAt: { $gt: new Date() } },
    { projection: { _id: 1 } },
  );
  return session !== null;
}

export async function findAuthUserById(
  db: Db,
  id: string,
): Promise<AuthUserRecord | null> {
  const objectId = toObjectId(id);
  if (!objectId) return null;
  return authUserCollection(db).findOne({ _id: objectId });
}

export function resolveUserRole(user: Pick<AuthUserDocument, "role">): UserRole | null {
  return isUserRole(user.role) ? user.role : null;
}

/**
 * Customers must have a valid phone number to be considered onboarded.
 * Staff accounts are created with a phone, so the same check applies.
 */
export function isOnboardingComplete(user: Pick<AuthUserDocument, "phone">): boolean {
  return normalizePhone(user.phone) !== null;
}

/**
 * True when the user has a Better Auth credential account with a password.
 * Google-only sign-ups have an OAuth account row but no credential row, so
 * there is no Bin Smart password they can change.
 */
export async function accountHasPassword(
  db: Db,
  userId: string,
): Promise<boolean> {
  const objectId = toObjectId(userId);
  if (!objectId) return false;
  const account = await db.collection("account").findOne(
    { userId: objectId, providerId: "credential" },
    { projection: { password: 1 } },
  );
  return typeof account?.password === "string" && account.password.length > 0;
}

export function toMeResponse(
  user: AuthUserRecord | AuthUserDocument,
  role: UserRole,
  hasPassword: boolean,
): MeResponse {
  return {
    id: user._id.toString(),
    role,
    name: user.name,
    email: user.email,
    phone: normalizePhone(user.phone),
    image: user.image ?? null,
    onboardingComplete: isOnboardingComplete(user),
    mustChangePassword: Boolean(user.mustChangePassword),
    hasPassword,
  };
}

/**
 * Updates only the app-owned profile/policy fields. Role, disabledAt and
 * email are deliberately not accepted here; role changes go through the
 * database and policy changes through dedicated admin services.
 */
export async function updateAuthProfile(
  db: Db,
  id: string,
  updates: AuthProfileUpdate,
): Promise<AuthUserRecord | null> {
  const objectId = toObjectId(id);
  if (!objectId) return null;

  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (updates.phone !== undefined) set.phone = updates.phone;
  if (updates.name !== undefined) set.name = updates.name;
  if (updates.image !== undefined) set.image = updates.image;
  if (updates.mustChangePassword !== undefined) {
    set.mustChangePassword = updates.mustChangePassword;
  }

  return authUserCollection(db).findOneAndUpdate(
    { _id: objectId },
    { $set: set },
    { returnDocument: "after" },
  );
}
