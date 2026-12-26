import pino from "pino";
import { env } from "./env.js";

export const logger = pino({
  level: env.nodeEnv === "test" ? "silent" : env.logLevel,
  base: { service: "bin-smart-server", environment: env.nodeEnv },
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "res.headers[\"set-cookie\"]",
      "password",
      "*.password",
      "newPassword",
      "currentPassword",
      "token",
      "*.token",
      "secret",
      "*.secret",
      "authorization",
      "*.authorization",
      "cookie",
      "*.cookie",
      "imgbbApiKey",
      "*.imgbbApiKey",
      "apiKey",
      "*.apiKey",
      "IMGBB_API_KEY",
      "sslcommerzStorePassword",
      "*.sslcommerzStorePassword",
      "SSLCOMMERZ_STORE_PASSWORD",
      "store_passwd",
      "*.store_passwd",
    ],
    censor: "[redacted]",
  },
});
