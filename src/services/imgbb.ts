import { z } from "zod";
import { env } from "../config/env.js";

/**
 * ImgBB API v1 client. The API key only ever travels in the server-to-ImgBB
 * upload URL; it is never logged, echoed in errors or returned to clients.
 */
export const IMGBB_UPLOAD_ENDPOINT = "https://api.imgbb.com/1/upload";

const DEFAULT_TIMEOUT_MS = 15_000;

export type ImgbbFailureKind = "timeout" | "network" | "http" | "invalid_response";

export class ImgbbError extends Error {
  readonly kind: ImgbbFailureKind;
  readonly providerStatus?: number;

  constructor(kind: ImgbbFailureKind, message: string, providerStatus?: number) {
    super(message);
    this.name = "ImgbbError";
    this.kind = kind;
    this.providerStatus = providerStatus;
  }
}

export interface ImgbbUploadResult {
  /** ImgBB image id, stored as `uploads.publicId`. */
  id: string;
  /** Direct CDN URL on i.ibb.co. */
  url: string;
  /** Manual-cleanup page link returned by ImgBB. */
  deleteUrl: string | null;
  width: number | null;
  height: number | null;
  size: number | null;
}

export interface UploadToImgbbOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
}

const optionalNumber = z
  .union([z.string(), z.number()])
  .optional()
  .transform((value) => {
    if (value === undefined) return null;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  });

const imgbbResponseSchema = z.object({
  success: z.literal(true),
  status: z.number().optional(),
  data: z.object({
    id: z.string().min(1).max(128),
    url: z.string().min(1),
    display_url: z.string().min(1).optional(),
    delete_url: z.string().min(1).optional(),
    width: optionalNumber,
    height: optionalNumber,
    size: optionalNumber,
  }),
});

function isAbortFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function assertImgbbHost(value: string, allowedHosts: readonly string[]): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    if (!allowedHosts.includes(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Uploads one validated image buffer as base64 multipart data to ImgBB API v1.
 * Throws `ImgbbError` with a generic message on every failure path; raw
 * provider responses and request URLs (which contain the API key) are never
 * included in errors.
 */
export async function uploadToImgbb(
  buffer: Buffer,
  options: UploadToImgbbOptions = {},
): Promise<ImgbbUploadResult> {
  if (buffer.length === 0) {
    throw new ImgbbError("invalid_response", "Image buffer is empty");
  }

  const apiKey = options.apiKey ?? env.imgbbApiKey;
  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const endpoint = options.endpoint ?? IMGBB_UPLOAD_ENDPOINT;

  let requestUrl: URL;
  try {
    requestUrl = new URL(endpoint);
    requestUrl.searchParams.set("key", apiKey);
  } catch {
    throw new ImgbbError("invalid_response", "Image host endpoint is invalid");
  }

  const form = new FormData();
  form.append("image", buffer.toString("base64"));

  let response: Response;
  try {
    response = await fetcher(requestUrl.toString(), {
      method: "POST",
      body: form,
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isAbortFailure(error)) {
      throw new ImgbbError("timeout", "Image host timed out");
    }
    throw new ImgbbError("network", "Could not reach image host");
  }

  let payload: unknown;
  const raw = await response.text().catch(() => "");
  try {
    payload = raw ? JSON.parse(raw) : undefined;
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    throw new ImgbbError("http", "Image host rejected the upload", response.status);
  }

  const parsed = imgbbResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ImgbbError("invalid_response", "Unexpected image host response");
  }

  const directUrl =
    (parsed.data.data.display_url
      ? assertImgbbHost(parsed.data.data.display_url, ["i.ibb.co"])
      : null) ?? assertImgbbHost(parsed.data.data.url, ["i.ibb.co"]);
  if (!directUrl) {
    throw new ImgbbError("invalid_response", "Image host returned an unexpected URL");
  }

  const deleteUrl = parsed.data.data.delete_url
    ? assertImgbbHost(parsed.data.data.delete_url, ["ibb.co", "i.ibb.co"])
    : null;

  return {
    id: parsed.data.data.id,
    url: directUrl,
    deleteUrl,
    width: parsed.data.data.width,
    height: parsed.data.data.height,
    size: parsed.data.data.size,
  };
}
