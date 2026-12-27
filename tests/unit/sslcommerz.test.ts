import { describe, expect, it, vi } from "vitest";
import { AppError } from "../../src/lib/errors.js";
import {
  formatPoishaAmount,
  formatPoishaLabel,
  parseBdtAmountToPoisha,
} from "../../src/lib/money.js";
import {
  PaymentProviderUnavailableError,
  type CreateCheckoutInput,
} from "../../src/services/payment-provider.js";
import {
  mapSslCommerzRecord,
  SslCommerzProvider,
} from "../../src/services/sslcommerz.js";

const STORE_ID = "testbox";
const STORE_PASSWORD = "S21_SECRET_STORE_PASSWORD_9K3Q";

const checkoutInput: CreateCheckoutInput = {
  attemptId: "64b7f0c2a1b2c3d4e5f60718",
  tranId: "BSM4X1A2B3C4D5E6F7",
  amountPoisha: 125_050,
  currency: "BDT",
  requestNumber: "BS-2026-000123",
  customer: {
    name: "Test Customer",
    email: "customer@example.com",
    phone: "01712345678",
  },
  addressLine: "House 12, Road 5, Dhanmondi",
  city: "Dhaka",
  successUrl: "https://api.example.com/api/payments/sslcommerz/success",
  failUrl: "https://api.example.com/api/payments/sslcommerz/fail",
  cancelUrl: "https://api.example.com/api/payments/sslcommerz/cancel",
  ipnUrl: "https://api.example.com/api/payments/sslcommerz/ipn",
};

function jsonResponse(body: unknown, ok = true): Response {
  return {
    ok,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function providerWith(fetchImpl: typeof fetch): SslCommerzProvider {
  return new SslCommerzProvider({
    storeId: STORE_ID,
    storePassword: STORE_PASSWORD,
    sandbox: true,
    fetchImpl,
    timeoutMs: 1_000,
  });
}

describe("money helpers", () => {
  it("formats poisha as plain gateway BDT strings without floating point", () => {
    expect(formatPoishaAmount(125_050)).toBe("1250.50");
    expect(formatPoishaAmount(5)).toBe("0.05");
    expect(formatPoishaAmount(0)).toBe("0.00");
    expect(formatPoishaAmount(100_000_000)).toBe("1000000.00");
    expect(() => formatPoishaAmount(-1)).toThrow(RangeError);
    expect(() => formatPoishaAmount(1.5)).toThrow(RangeError);
  });

  it("formats poisha labels for notifications", () => {
    expect(formatPoishaLabel(125_050)).toBe("৳ 1,250.50");
    expect(() => formatPoishaLabel(-1)).toThrow(RangeError);
  });

  it("parses gateway BDT amounts into integer poisha", () => {
    expect(parseBdtAmountToPoisha("1250.50")).toBe(125_050);
    expect(parseBdtAmountToPoisha("1250.5")).toBe(125_050);
    expect(parseBdtAmountToPoisha("1250")).toBe(125_000);
    expect(parseBdtAmountToPoisha("0.05")).toBe(5);
    expect(parseBdtAmountToPoisha(1250.5)).toBe(125_050);
    expect(parseBdtAmountToPoisha(" 99.99 ")).toBe(9_999);
  });

  it("rejects malformed, negative, comma-grouped or over-precise amounts", () => {
    for (const value of [
      "1,250.00",
      "-5.00",
      "৳ 1250.00",
      "12.345",
      "",
      "abc",
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "9999999999999.99",
    ]) {
      expect(parseBdtAmountToPoisha(value)).toBeNull();
    }
  });
});

describe("mapSslCommerzRecord", () => {
  const base = {
    tran_id: "BS2026ABCDEF123456",
    amount: "1250.50",
    currency: "bdt",
    val_id: "2612261234567890",
    bank_tran_id: "BANK123",
    card_type: "VISA-Dutch Bangla",
  };

  it("maps verified success statuses and extracts allowlisted fields", () => {
    for (const status of ["VALID", "VALIDATED", "validated"]) {
      const outcome = mapSslCommerzRecord({ ...base, status });
      expect(outcome).toMatchObject({
        outcome: "SUCCESS",
        tranId: "BS2026ABCDEF123456",
        amountPoisha: 125_050,
        currency: "BDT",
        providerStatus: status.toUpperCase(),
        providerMethod: "VISA-Dutch Bangla",
        validationId: "2612261234567890",
        providerBankTranId: "BANK123",
        failureCode: null,
      });
    }
  });

  it("maps failed, cancelled and pending statuses to canonical outcomes", () => {
    expect(mapSslCommerzRecord({ ...base, status: "FAILED" })).toMatchObject({
      outcome: "FAILED",
      failureCode: "PAYMENT_FAILED",
    });
    expect(mapSslCommerzRecord({ ...base, status: "EXPIRED" })).toMatchObject({
      outcome: "FAILED",
      failureCode: "PAYMENT_EXPIRED",
    });
    expect(mapSslCommerzRecord({ ...base, status: "UNATTEMPTED" })).toMatchObject({
      outcome: "FAILED",
      failureCode: "PAYMENT_UNATTEMPTED",
    });
    expect(mapSslCommerzRecord({ ...base, status: "INVALID_TRANSACTION" })).toMatchObject({
      outcome: "FAILED",
      failureCode: "VERIFICATION_FAILED",
    });
    expect(mapSslCommerzRecord({ ...base, status: "CANCELLED" })).toMatchObject({
      outcome: "CANCELLED",
      failureCode: "PAYMENT_CANCELLED",
    });
    expect(mapSslCommerzRecord({ ...base, status: "PENDING" })).toMatchObject({
      outcome: "PENDING",
      failureCode: null,
    });
  });

  it("returns UNVERIFIED for unknown statuses, bad tran ids and non-objects", () => {
    expect(mapSslCommerzRecord({ ...base, status: "SOMETHING_NEW" }).outcome).toBe(
      "UNVERIFIED",
    );
    // Refund/chargeback-style statuses are never treated as verified success.
    for (const status of ["REFUNDED", "REFUND", "REFUND_REQUESTED", "CHARGEBACK"]) {
      expect(mapSslCommerzRecord({ ...base, status }).outcome).toBe("UNVERIFIED");
    }
    expect(mapSslCommerzRecord({ ...base, status: "VALID", tran_id: "bad id!" }).outcome).toBe(
      "UNVERIFIED",
    );
    expect(mapSslCommerzRecord({ ...base, status: "VALID", tran_id: "" }).outcome).toBe(
      "UNVERIFIED",
    );
    expect(mapSslCommerzRecord(null).outcome).toBe("UNVERIFIED");
    expect(mapSslCommerzRecord("VALID").outcome).toBe("UNVERIFIED");
    expect(mapSslCommerzRecord({ ...base, status: "VALID", tran_id: undefined }).outcome).toBe(
      "UNVERIFIED",
    );
  });

  it("keeps missing or malformed amounts as null instead of guessing", () => {
    const outcome = mapSslCommerzRecord({
      ...base,
      status: "VALID",
      amount: "1,250.50",
    });
    expect(outcome.outcome).toBe("SUCCESS");
    expect(outcome.amountPoisha).toBeNull();
  });
});

describe("SslCommerzProvider configuration", () => {
  it("is unconfigured without store credentials or in live mode", () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const missingCreds = new SslCommerzProvider({
      storeId: "",
      storePassword: "",
      sandbox: true,
      fetchImpl,
    });
    expect(missingCreds.isConfigured()).toBe(false);
    const live = new SslCommerzProvider({
      storeId: STORE_ID,
      storePassword: STORE_PASSWORD,
      sandbox: false,
      fetchImpl,
    });
    expect(live.isConfigured()).toBe(false);
  });

  it("refuses to create a checkout or verify without configuration", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const live = new SslCommerzProvider({
      storeId: STORE_ID,
      storePassword: STORE_PASSWORD,
      sandbox: false,
      fetchImpl,
    });
    await expect(live.createCheckout(checkoutInput)).rejects.toBeInstanceOf(
      PaymentProviderUnavailableError,
    );
    await expect(
      live.verifyCallback({ hint: "ipn", payload: { tran_id: checkoutInput.tranId, val_id: "v1" } }),
    ).rejects.toBeInstanceOf(PaymentProviderUnavailableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("SslCommerzProvider.createCheckout", () => {
  it("posts the allowlisted checkout form to the sandbox v4 endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: "SUCCESS",
        GatewayPageURL: "https://sandbox.sslcommerz.com/EasyCheckOut/testbox/abc123",
        sessionkey: "sess-abc-123",
      }),
    );
    const provider = providerWith(fetchImpl as unknown as typeof fetch);
    const result = await provider.createCheckout(checkoutInput);

    expect(result).toEqual({
      providerSessionId: "sess-abc-123",
      checkoutUrl: "https://sandbox.sslcommerz.com/EasyCheckOut/testbox/abc123",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://sandbox.sslcommerz.com/gwprocess/v4/api.php");
    expect(init.method).toBe("POST");
    const form = new URLSearchParams(String(init.body));
    expect(form.get("store_id")).toBe(STORE_ID);
    expect(form.get("store_passwd")).toBe(STORE_PASSWORD);
    expect(form.get("total_amount")).toBe("1250.50");
    expect(form.get("currency")).toBe("BDT");
    expect(form.get("tran_id")).toBe(checkoutInput.tranId);
    expect(form.get("success_url")).toBe(checkoutInput.successUrl);
    expect(form.get("fail_url")).toBe(checkoutInput.failUrl);
    expect(form.get("cancel_url")).toBe(checkoutInput.cancelUrl);
    expect(form.get("ipn_url")).toBe(checkoutInput.ipnUrl);
    expect(form.get("cus_email")).toBe("customer@example.com");
    expect(form.get("cus_phone")).toBe("01712345678");
    expect(form.get("product_name")).toContain("BS-2026-000123");
  });

  it("rejects checkout URLs outside the SSLCommerz sandbox host", async () => {
    for (const checkoutUrl of [
      "https://evil.example/EasyCheckOut/testbox/abc",
      "http://sandbox.sslcommerz.com/EasyCheckOut/testbox/abc",
      "https://securepay.sslcommerz.com/EasyCheckOut/testbox/abc",
      "javascript:alert(1)",
      "",
    ]) {
      const fetchImpl = vi.fn().mockResolvedValue(
        jsonResponse({ status: "SUCCESS", GatewayPageURL: checkoutUrl }),
      );
      const provider = providerWith(fetchImpl as unknown as typeof fetch);
      await expect(provider.createCheckout(checkoutInput)).rejects.toMatchObject({
        statusCode: 502,
        code: "PAYMENT_PROVIDER_ERROR",
      });
    }
  });

  it("maps provider errors to safe application errors without secrets", async () => {
    const rejected = vi.fn().mockResolvedValue(jsonResponse({ status: "FAILED" }, true));
    await expect(
      providerWith(rejected as unknown as typeof fetch).createCheckout(checkoutInput),
    ).rejects.toMatchObject({ statusCode: 502, code: "PAYMENT_PROVIDER_ERROR" });

    const network = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const networkError = await providerWith(
      network as unknown as typeof fetch,
    )
      .createCheckout(checkoutInput)
      .catch((error: unknown) => error);
    expect(networkError).toBeInstanceOf(AppError);
    expect((networkError as AppError).code).toBe("PAYMENT_PROVIDER_ERROR");
    expect(String((networkError as AppError).message)).not.toContain(STORE_PASSWORD);

    const timeout = vi.fn().mockRejectedValue(
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    );
    await expect(
      providerWith(timeout as unknown as typeof fetch).createCheckout(checkoutInput),
    ).rejects.toMatchObject({ statusCode: 504, code: "PAYMENT_GATEWAY_TIMEOUT" });

    const httpError = vi.fn().mockResolvedValue(jsonResponse({}, false));
    await expect(
      providerWith(httpError as unknown as typeof fetch).createCheckout(checkoutInput),
    ).rejects.toMatchObject({ statusCode: 502, code: "PAYMENT_PROVIDER_ERROR" });

    const badJson = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        throw new SyntaxError("bad json");
      },
    });
    await expect(
      providerWith(badJson as unknown as typeof fetch).createCheckout(checkoutInput),
    ).rejects.toMatchObject({ statusCode: 502, code: "PAYMENT_PROVIDER_ERROR" });
  });
});

describe("SslCommerzProvider.verifyCallback", () => {
  it("validates a callback server-side with val_id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: "VALID",
        tran_id: checkoutInput.tranId,
        amount: "1250.50",
        currency: "BDT",
        val_id: "VAL-1",
        bank_tran_id: "BANK-1",
        card_type: "BKASH",
      }),
    );
    const provider = providerWith(fetchImpl as unknown as typeof fetch);
    const outcome = await provider.verifyCallback({
      hint: "ipn",
      payload: {
        tran_id: checkoutInput.tranId,
        val_id: "VAL-1",
        status: "VALID",
      },
    });
    expect(outcome).toMatchObject({
      outcome: "SUCCESS",
      tranId: checkoutInput.tranId,
      amountPoisha: 125_050,
      currency: "BDT",
      providerMethod: "BKASH",
      validationId: "VAL-1",
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php",
    );
    expect(parsed.searchParams.get("val_id")).toBe("VAL-1");
    expect(parsed.searchParams.get("store_id")).toBe(STORE_ID);
    expect(parsed.searchParams.get("store_passwd")).toBe(STORE_PASSWORD);
    expect(parsed.searchParams.get("format")).toBe("json");
    expect(init.method).toBe("GET");
  });

  it("supports the element-wrapped validator response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        element: [
          {
            status: "VALID",
            tran_id: checkoutInput.tranId,
            amount: "1250.50",
            currency: "BDT",
          },
        ],
      }),
    );
    const outcome = await providerWith(
      fetchImpl as unknown as typeof fetch,
    ).verifyCallback({
      hint: "success",
      payload: { tran_id: checkoutInput.tranId, val_id: "VAL-2" },
    });
    expect(outcome.outcome).toBe("SUCCESS");
    expect(outcome.amountPoisha).toBe(125_050);
  });

  it("falls back to merchant tran_id lookup when no val_id is present", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: "CANCELLED",
        tran_id: checkoutInput.tranId,
        amount: "1250.50",
        currency: "BDT",
      }),
    );
    const provider = providerWith(fetchImpl as unknown as typeof fetch);
    const outcome = await provider.verifyCallback({
      hint: "cancel",
      payload: { tran_id: checkoutInput.tranId, status: "VALID" },
    });
    expect(outcome.outcome).toBe("CANCELLED");
    const [url] = fetchImpl.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://sandbox.sslcommerz.com/validator/api/merchantTransIDvalidationAPI.php",
    );
    expect(parsed.searchParams.get("tran_id")).toBe(checkoutInput.tranId);
  });

  it("returns UNVERIFIED without calling the gateway when no identifiers exist", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const outcome = await providerWith(fetchImpl).verifyCallback({
      hint: "success",
      payload: { status: "VALID" },
    });
    expect(outcome.outcome).toBe("UNVERIFIED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
