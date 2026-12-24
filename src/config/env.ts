import dotenv from "dotenv";
import { parseEnv, type Env } from "./env-schema.js";

dotenv.config({ quiet: true });

/**
 * Validated server configuration. Importing this module fails fast when the
 * environment is incomplete. Never log this object: it contains the DB URI.
 */
export const env: Env = parseEnv(process.env);
