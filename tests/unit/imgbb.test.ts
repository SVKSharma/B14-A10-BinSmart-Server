import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { ImgbbError, uploadToImgbb } from "../../src/services/imgbb.js";

const require = createRequire(import.meta.url);

function tinyGif(): Buffer {
  // 1x1 GIF (binary fixture, no external requests).
  return Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    "base64",
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const GOOD_RESPONSE = {
  success: true,
  status: 200,
  data: {
    id: "2ndCYJK",
    url: "https://i.ibb.co/w04Prt6/c1f64245afb2.png",
    display_url: "https://i.ibb.co/98W13PY/c1f64245afb2.png",
    delete_url: "https://ibb.co/2ndCYJK/670a7e48ddcb85ac340c717a41047e5c",
    width: "640",
    height: "480",
    size: "2048",
  },
};

describe("uploadToImgbb", () => {
  it("posts base64 form data to ImgBB API v1 and normalizes the response", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(GOOD_RESPONSE));
    const result = await uploadToImgbb(tinyGif(), {
      apiKey: "SI_SECRET_IMGBB_KEY_UNIT1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.imgbb.com/1/upload?key=SI_SECRET_IMGBB_KEY_UNIT1");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("image")).toBe(tinyGif().toString("base64"));
    expect(init.headers).toEqual({ Accept: "application/json" });

    expect(result).toEqual({
      id: "2ndCYJK",
      url: "https://i.ibb.co/98W13PY/c1f64245afb2.png",
      deleteUrl: "https://ibb.co/2ndCYJK/670a7e48ddcb85ac340c717a41047e5c",
      width: 640,
      height: 480,
      size: 2048,
    });
  });

  it("prefers display_url and falls back to url when display_url is missing", async () => {
    const withDisplay = await uploadToImgbb(tinyGif(), {
      apiKey: "test-key",
      fetchImpl: vi.fn(async () => jsonResponse(GOOD_RESPONSE)) as unknown as typeof fetch,
    });
    expect(withDisplay.url).toBe("https://i.ibb.co/98W13PY/c1f64245afb2.png");

    const fallback = await uploadToImgbb(tinyGif(), {
      apiKey: "test-key",
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          success: true,
          data: {
            id: "abc123",
            url: "https://i.ibb.co/abc123/pic.png",
            width: 1,
            height: 1,
            size: 42,
          },
        }),
      ) as unknown as typeof fetch,
    });
    expect(fallback.url).toBe("https://i.ibb.co/abc123/pic.png");
    expect(fallback.deleteUrl).toBeNull();
  });

  it("times out via an aborted signal and maps to a timeout error", async () => {
    const neverResolves: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "TimeoutError"));
        });
      });

    await expect(
      uploadToImgbb(tinyGif(), {
        apiKey: "test-key",
        timeoutMs: 5,
        fetchImpl: neverResolves,
      }),
    ).rejects.toMatchObject({ name: "ImgbbError", kind: "timeout" });
  });

  it("maps network failures without leaking the request URL or key", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError(
        "fetch failed for https://api.imgbb.com/1/upload?key=SI_SECRET_IMGBB_KEY_NET1",
      );
    });

    const error = await uploadToImgbb(tinyGif(), {
      apiKey: "SI_SECRET_IMGBB_KEY_NET1",
      fetchImpl: failing as unknown as typeof fetch,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ImgbbError);
    expect(error).toMatchObject({ kind: "network" });
    expect(String((error as Error).message)).not.toContain("SI_SECRET_IMGBB_KEY_NET1");
    expect(String((error as Error).message)).not.toContain("api.imgbb.com");
  });

  it("maps provider HTTP failures and malformed JSON to ImgbbError", async () => {
    const providerError = await uploadToImgbb(tinyGif(), {
      apiKey: "test-key",
      fetchImpl: vi.fn(async () =>
        jsonResponse({ success: false, status: 400, error: { message: "Invalid API key" } }, 400),
      ) as unknown as typeof fetch,
    }).catch((caught: unknown) => caught);
    expect(providerError).toMatchObject({ kind: "http", providerStatus: 400 });
    expect(String((providerError as Error).message)).not.toContain("Invalid API key");

    const malformed = await uploadToImgbb(tinyGif(), {
      apiKey: "test-key",
      fetchImpl: vi.fn(async () =>
        new Response("<html>oops</html>", { status: 200 }),
      ) as unknown as typeof fetch,
    }).catch((caught: unknown) => caught);
    expect(malformed).toMatchObject({ kind: "invalid_response" });
  });

  it("rejects non-HTTPS or non-ImgBB URLs and falls back to url only when it is valid", async () => {
    for (const displayUrl of [
      "http://i.ibb.co/abc/pic.png",
      "https://evil.example/abc/pic.png",
      "javascript:alert(1)",
    ]) {
      await expect(
        uploadToImgbb(tinyGif(), {
          apiKey: "test-key",
          fetchImpl: vi.fn(async () =>
            jsonResponse({
              success: true,
              data: {
                id: "abc",
                url: "https://i.ibb.co/abc/pic.png",
                display_url: displayUrl,
                width: 1,
                height: 1,
                size: 10,
              },
            }),
          ) as unknown as typeof fetch,
        }),
      ).resolves.toMatchObject({ url: "https://i.ibb.co/abc/pic.png" });
    }

    await expect(
      uploadToImgbb(tinyGif(), {
        apiKey: "test-key",
        fetchImpl: vi.fn(async () =>
          jsonResponse({
            success: true,
            data: {
              id: "abc",
              url: "https://evil.example/abc/pic.png",
              display_url: "https://evil.example/abc/pic.png",
              width: 1,
              height: 1,
              size: 10,
            },
          }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("rejects an empty image buffer before making a request", async () => {
    const fetchImpl = vi.fn();
    await expect(
      uploadToImgbb(Buffer.alloc(0), {
        apiKey: "test-key",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("has the Web APIs it relies on in the Node 22 runtime", () => {
    expect(typeof require("node:crypto").randomUUID).toBe("function");
    expect(typeof FormData).toBe("function");
    expect(typeof AbortSignal.timeout).toBe("function");
  });
});
