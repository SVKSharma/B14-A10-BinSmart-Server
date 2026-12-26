import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";
import { formatPoishaAmount, parseBdtAmountToPoisha } from "../lib/money.js";
import {
  PaymentProviderUnavailableError,
  unverifiedOutcome,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type PaymentProviderAdapter,
  type VerifiedProviderOutcome,
  type VerifyCallbackInput,
} from "./payment-provider.js";

const SANDBOX_BASE_URL = "https://sandbox.sslcommerz.com";
const LIVE_BASE_URL = "https://securepay.sslcommerz.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const CALLBACK_TIMEOUT_MS = 15_000;

const SUCCESS_STATUSES = new Set(["VALID", "VALIDATED", "PAID", "SUCCESS", "COMPLETED"]);
const FAILED_STATUSES = new Set([
  "FAILED",
  "INVALID",
  "INVALID_TRANSACTION",
  "EXPIRED",
  "UNATTEMPTED",
  "ERROR",
]);
const CANCELLED_STATUSES = new Set(["CANCELLED", "CANCELED", "USER_CANCELLED"]);
const PENDING_STATUSES = new Set(["PENDING", "PROCESSING", "INITIATED", "INCOMPLETE"]);

function sanitizeString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function sanitizeStatus(value: unknown): string | null {
  const text = sanitizeString(value, 80);
  return text ? text.toUpperCase().replace(/\s+/g, "_") : null;
}

function isAllowedCheckoutUrl(value: unknown, sandbox: boolean): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    const hostname = url.hostname.toLowerCase();
    if (hostname !== "sslcommerz.com" && !hostname.endsWith(".sslcommerz.com")) {
      return false;
    }
    if (sandbox && hostname !== "sandbox.sslcommerz.com") return false;
    return true;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function extractSingleRecord(body: Record<string, unknown>): Record<string, unknown> | null {
  for (const key of ["element", "data"]) {
    const value = body[key];
    if (Array.isArray(value)) {
      const first = asRecord(value[0]);
      if (first) return first;
    } else {
      const record = asRecord(value);
      if (record) return record;
    }
  }
  return body;
}

function failureCodeForStatus(status: string | null): string {
  switch (status) {
    case "CANCELLED":
    case "CANCELED":
    case "USER_CANCELLED":
      return "PAYMENT_CANCELLED";
    case "EXPIRED":
      return "PAYMENT_EXPIRED";
    case "UNATTEMPTED":
      return "PAYMENT_UNATTEMPTED";
    case "INVALID":
    case "INVALID_TRANSACTION":
      return "VERIFICATION_FAILED";
    default:
      return "PAYMENT_FAILED";
  }
}

/** Maps one allowlisted SSLCommerz response record to a canonical outcome. */
export function mapSslCommerzRecord(
  value: unknown,
): VerifiedProviderOutcome {
  const record = asRecord(value);
  if (!record) return unverifiedOutcome();

  const tranId = sanitizeString(record.tran_id, 64);
  const status = sanitizeStatus(record.status);
  if (!tranId || !/^[A-Za-z0-9_-]{8,64}$/.test(tranId) || !status) {
    return unverifiedOutcome({ providerStatus: status });
  }

  let outcome: VerifiedProviderOutcome["outcome"];
  if (SUCCESS_STATUSES.has(status)) outcome = "SUCCESS";
  else if (FAILED_STATUSES.has(status)) outcome = "FAILED";
  else if (CANCELLED_STATUSES.has(status)) outcome = "CANCELLED";
  else if (PENDING_STATUSES.has(status)) outcome = "PENDING";
  else {
    return unverifiedOutcome({
      tranId,
      providerStatus: status,
    });
  }

  const amountPoisha = parseBdtAmountToPoisha(record.amount);
  const currency = sanitizeString(record.currency, 10)?.toUpperCase() ?? null;
  const method =
    sanitizeString(record.card_type, 120) ??
    sanitizeString(record.card_brand, 120) ??
    sanitizeString(record.payment_method, 120);
  const validationId = sanitizeString(record.val_id, 160);
  const providerBankTranId = sanitizeString(record.bank_tran_id, 160);

  return {
    outcome,
    tranId,
    amountPoisha,
    currency,
    providerStatus: status,
    providerMethod: method,
    validationId,
    providerBankTranId,
    failureCode:
      outcome === "FAILED" || outcome === "CANCELLED"
        ? failureCodeForStatus(status)
        : null,
  };
}

export interface SslCommerzOptions {
  storeId?: string;
  storePassword?: string;
  sandbox?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class SslCommerzProvider implements PaymentProviderAdapter {
  readonly id = "sslcommerz" as const;
  readonly label = "SSLCommerz";

  private readonly storeId?: string;
  private readonly storePassword?: string;
  private readonly sandbox: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SslCommerzOptions = {}) {
    this.storeId = options.storeId ?? env.sslcommerzStoreId;
    this.storePassword =
      options.storePassword ?? env.sslcommerzStorePassword;
    this.sandbox = options.sandbox ?? env.paymentSandbox;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  isConfigured(): boolean {
    return Boolean(
      env.paymentProvider === "sslcommerz" &&
        this.sandbox &&
        this.storeId &&
        this.storePassword,
    );
  }

  private get baseUrl(): string {
    return this.sandbox ? SANDBOX_BASE_URL : LIVE_BASE_URL;
  }

  private credentialsOrThrow(): { storeId: string; storePassword: string } {
    if (!this.isConfigured() || !this.storeId || !this.storePassword) {
      throw new PaymentProviderUnavailableError(
        "SSLCommerz credentials are not configured.",
      );
    }
    return { storeId: this.storeId, storePassword: this.storePassword };
  }

  private async fetchJson(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      throw new PaymentProviderUnavailableError(
        timedOut
          ? "The payment gateway timed out."
          : "The payment gateway could not be reached.",
        timedOut,
      );
    }
    if (!response.ok) {
      throw new PaymentProviderUnavailableError(
        "The payment gateway returned an error.",
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new PaymentProviderUnavailableError(
        "The payment gateway returned an invalid response.",
      );
    }
    const record = asRecord(body);
    if (!record) {
      throw new PaymentProviderUnavailableError(
        "The payment gateway returned an invalid response.",
      );
    }
    return record;
  }

  async createCheckout(
    input: CreateCheckoutInput,
  ): Promise<CreateCheckoutResult> {
    const { storeId, storePassword } = this.credentialsOrThrow();
    const body = new URLSearchParams({
      store_id: storeId,
      store_passwd: storePassword,
      total_amount: formatPoishaAmount(input.amountPoisha),
      currency: input.currency,
      tran_id: input.tranId,
      success_url: input.successUrl,
      fail_url: input.failUrl,
      cancel_url: input.cancelUrl,
      ipn_url: input.ipnUrl,
      shipping_method: "NO",
      product_name: `Bin Smart pickup ${input.requestNumber}`.slice(0, 250),
      product_category: "Waste collection",
      product_profile: "general",
      cus_name: input.customer.name.slice(0, 100),
      cus_email: input.customer.email.slice(0, 320),
      cus_phone: input.customer.phone.slice(0, 20),
      cus_add1: input.addressLine.slice(0, 100),
      cus_city: input.city.slice(0, 50),
      cus_country: "Bangladesh",
    });

    let response: Record<string, unknown>;
    try {
      response = await this.fetchJson(
        `${this.baseUrl}/gwprocess/v4/api.php`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
        },
        this.timeoutMs,
      );
    } catch (error) {
      if (error instanceof PaymentProviderUnavailableError) {
        const timedOut = error.timedOut;
        throw new AppError(
          timedOut ? 504 : 502,
          timedOut ? "PAYMENT_GATEWAY_TIMEOUT" : "PAYMENT_PROVIDER_ERROR",
          timedOut
            ? "The payment gateway timed out. Please try again."
            : "Could not start the payment checkout. Please try again.",
        );
      }
      throw error;
    }

    const status = sanitizeStatus(response.status);
    const checkoutUrl = response.GatewayPageURL;
    if (
      status !== "SUCCESS" ||
      !isAllowedCheckoutUrl(checkoutUrl, this.sandbox)
    ) {
      throw new AppError(
        502,
        "PAYMENT_PROVIDER_ERROR",
        "Could not start the payment checkout. Please try again.",
      );
    }

    return {
      providerSessionId: sanitizeString(response.sessionkey, 512),
      checkoutUrl: checkoutUrl.trim(),
    };
  }

  private async validateByValidationId(
    validationId: string,
  ): Promise<VerifiedProviderOutcome> {
    const { storeId, storePassword } = this.credentialsOrThrow();
    const query = new URLSearchParams({
      val_id: validationId,
      store_id: storeId,
      store_passwd: storePassword,
      format: "json",
      v: "1",
    });
    const body = await this.fetchJson(
      `${this.baseUrl}/validator/api/validationserverAPI.php?${query.toString()}`,
      { method: "GET", headers: { Accept: "application/json" } },
      CALLBACK_TIMEOUT_MS,
    );
    return mapSslCommerzRecord(extractSingleRecord(body));
  }

  async queryAttempt(tranId: string): Promise<VerifiedProviderOutcome> {
    const { storeId, storePassword } = this.credentialsOrThrow();
    const query = new URLSearchParams({
      tran_id: tranId,
      store_id: storeId,
      store_passwd: storePassword,
      format: "json",
    });
    const body = await this.fetchJson(
      `${this.baseUrl}/validator/api/merchantTransIDvalidationAPI.php?${query.toString()}`,
      { method: "GET", headers: { Accept: "application/json" } },
      CALLBACK_TIMEOUT_MS,
    );
    return mapSslCommerzRecord(extractSingleRecord(body));
  }

  async verifyCallback(
    input: VerifyCallbackInput,
  ): Promise<VerifiedProviderOutcome> {
    const tranId = sanitizeString(input.payload.tran_id, 64);
    const validationId = sanitizeString(input.payload.val_id, 160);

    if (validationId) {
      const validated = await this.validateByValidationId(validationId);
      if (validated.outcome !== "UNVERIFIED") return validated;
    }
    if (!tranId) return unverifiedOutcome();
    return this.queryAttempt(tranId);
  }
}

export function createConfiguredPaymentProvider(): PaymentProviderAdapter {
  return new SslCommerzProvider();
}
