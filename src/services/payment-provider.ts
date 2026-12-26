import { AppError } from "../lib/errors.js";
import type { PaymentCurrency, PaymentProvider } from "../models/payment.js";

export type PaymentCallbackHint = "success" | "fail" | "cancel" | "ipn";

export type CanonicalProviderOutcome =
  | "SUCCESS"
  | "FAILED"
  | "CANCELLED"
  | "PENDING"
  | "UNVERIFIED";

export interface CreateCheckoutInput {
  attemptId: string;
  tranId: string;
  amountPoisha: number;
  currency: PaymentCurrency;
  requestNumber: string;
  customer: {
    name: string;
    email: string;
    phone: string;
  };
  addressLine: string;
  city: string;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
  ipnUrl: string;
}

export interface CreateCheckoutResult {
  providerSessionId: string | null;
  checkoutUrl: string;
}

export interface VerifiedProviderOutcome {
  outcome: CanonicalProviderOutcome;
  /** Provider-confirmed `tran_id` (must be matched against our attempt). */
  tranId: string | null;
  /** Parsed integer poisha from the provider response, when supplied. */
  amountPoisha: number | null;
  currency: string | null;
  providerStatus: string | null;
  providerMethod: string | null;
  validationId: string | null;
  providerBankTranId: string | null;
  failureCode: string | null;
}

export interface VerifyCallbackInput {
  hint: PaymentCallbackHint;
  /** Allowlisted string fields from the callback request body. */
  payload: Record<string, string>;
}

/**
 * Provider-neutral payment gateway adapter. Provider-specific HTTP calls stay
 * inside the adapter; business services only see canonical outcomes.
 */
export interface PaymentProviderAdapter {
  readonly id: PaymentProvider;
  readonly label: string;
  /** False when required credentials are absent or invalid for this env. */
  isConfigured(): boolean;
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>;
  /**
   * Server-side verification of an untrusted callback/IPN. Must verify with
   * the gateway (never trust callback status/amount alone) and return a
   * canonical outcome; throw `PaymentProviderUnavailableError` on transport
   * failures so callers can retry instead of mutating state.
   */
  verifyCallback(input: VerifyCallbackInput): Promise<VerifiedProviderOutcome>;
  /** Server-side status lookup by our `tran_id` for reconciliation/retry. */
  queryAttempt(tranId: string): Promise<VerifiedProviderOutcome>;
}

export class PaymentProviderUnavailableError extends Error {
  readonly timedOut: boolean;

  constructor(message = "The payment gateway is temporarily unavailable.", timedOut = false) {
    super(message);
    this.name = "PaymentProviderUnavailableError";
    this.timedOut = timedOut;
  }
}

export function assertPaymentProviderConfigured(
  provider: PaymentProviderAdapter,
): void {
  if (!provider.isConfigured()) {
    throw new AppError(
      503,
      "PAYMENT_NOT_CONFIGURED",
      "Online payments are not configured yet. Please contact support.",
    );
  }
}

export function unverifiedOutcome(
  overrides: Partial<VerifiedProviderOutcome> = {},
): VerifiedProviderOutcome {
  return {
    outcome: "UNVERIFIED",
    tranId: null,
    amountPoisha: null,
    currency: null,
    providerStatus: null,
    providerMethod: null,
    validationId: null,
    providerBankTranId: null,
    failureCode: null,
    ...overrides,
  };
}
