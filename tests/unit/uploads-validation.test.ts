import { describe, expect, it } from "vitest";
import { AppError } from "../../src/lib/errors.js";
import { assertUploadAccess, validateUploadImage } from "../../src/services/uploads.js";

// Tiny valid fixtures generated offline (PNG, JPEG, WebP, GIF, BMP, 4x4 px).
const PNG_4X4 =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGMUjXNmgAEmBiSAmwMAJGIAvjB4IMQAAAAASUVORK5CYII=";
const JPEG_4X4 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDhKKKKR4J//9k=";
const WEBP_4X4 =
  "UklGRjAAAABXRUJQVlA4ICQAAABQAQCdASoEAAQAAUAmJaAABAAAAP71iL//+LQ/t5/wa2lAAAA=";
const GIF_1X1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function errorInfo(error: unknown): { status?: number; code?: string; fields?: unknown } {
  if (error instanceof AppError) {
    return { status: error.statusCode, code: error.code, fields: error.fields };
  }
  return {};
}

async function expectAppError(promise: Promise<unknown>) {
  const caught = await promise.catch((error: unknown) => error);
  return errorInfo(caught);
}

describe("validateUploadImage", () => {
  it.each([
    ["PNG", Buffer.from(PNG_4X4, "base64"), "png", "image/png"],
    ["JPEG", Buffer.from(JPEG_4X4, "base64"), "jpg", "image/jpeg"],
    ["WebP", Buffer.from(WEBP_4X4, "base64"), "webp", "image/webp"],
  ] as const)("accepts a valid %s by magic bytes with real dimensions", async (_label, buffer, format, mime) => {
    const image = await validateUploadImage(buffer);
    expect(image).toMatchObject({
      format,
      mime,
      bytes: buffer.length,
      width: 4,
      height: 4,
    });
  });

  it("rejects text files, disguised PNGs, SVG and GIF with field errors", async () => {
    const cases: Array<[string, Buffer]> = [
      ["text", Buffer.from("hello not an image")],
      ["fake.png", Buffer.from("this is text disguised as png")],
      ["svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>')],
      ["gif", Buffer.from(GIF_1X1, "base64")],
    ];

    for (const [_label, buffer] of cases) {
      const info = await expectAppError(validateUploadImage(buffer));
      expect(info.code).toBe("INVALID_IMAGE_TYPE");
      expect(info.status).toBe(422);
      expect(info.fields).toEqual([
        { path: "image", message: "Upload a JPG, PNG or WebP image." },
      ]);
    }

    const empty = await expectAppError(validateUploadImage(Buffer.alloc(0)));
    expect(empty).toEqual({
      status: 422,
      code: "VALIDATION_ERROR",
      fields: [{ path: "image", message: "Choose an image to upload." }],
    });
  });

  it("rejects a truncated PNG whose header is valid but dimensions cannot be read", async () => {
    const full = Buffer.from(PNG_4X4, "base64");
    const truncated = full.subarray(0, 8);
    const info = await expectAppError(validateUploadImage(truncated));
    expect(info.code).toBe("INVALID_IMAGE_TYPE");
  });

  it("rejects files over 4 MB with 413 FILE_TOO_LARGE", async () => {
    const oversized = Buffer.concat([
      Buffer.from(PNG_4X4, "base64"),
      Buffer.alloc(4 * 1024 * 1024 + 1),
    ]);
    const info = await expectAppError(validateUploadImage(oversized));
    expect(info).toEqual({
      status: 413,
      code: "FILE_TOO_LARGE",
      fields: [{ path: "image", message: "Image must be 4 MB or smaller." }],
    });
  });

  it("rejects an image with dimensions above the pixel bound", async () => {
    // Hand-built PNG header claiming 9000 x 9000 px. The header CRC is not
    // checked by image-size, and the pixel bound triggers before any decode.
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(4 + 4 + 13 + 4);
    ihdr.writeUInt32BE(13, 0); // length
    ihdr.write("IHDR", 4, "ascii");
    ihdr.writeUInt32BE(9000, 8); // width
    ihdr.writeUInt32BE(9000, 12); // height
    ihdr.writeUInt8(8, 16); // bit depth
    ihdr.writeUInt8(6, 17); // color type RGBA
    const hugePng = Buffer.concat([signature, ihdr, Buffer.alloc(32)]);

    const info = await expectAppError(validateUploadImage(hugePng));
    expect(info.status).toBe(422);
    expect(info.code).toBe("INVALID_IMAGE_DIMENSIONS");
  });
});

describe("assertUploadAccess", () => {
  const complete = { userId: "507f1f77bcf86cd799439011", onboardingComplete: true };

  it("allows each purpose only for its permitted role", () => {
    expect(() =>
      assertUploadAccess({ ...complete, role: "admin" }, "category"),
    ).not.toThrow();
    expect(() =>
      assertUploadAccess({ ...complete, role: "admin" }, "operator-profile"),
    ).not.toThrow();
    expect(() =>
      assertUploadAccess({ ...complete, role: "operator" }, "collection-proof"),
    ).not.toThrow();
    expect(() =>
      assertUploadAccess({ ...complete, role: "customer" }, "waste"),
    ).not.toThrow();

    for (const role of ["customer", "operator"] as const) {
      const caught = (() => {
        try {
          assertUploadAccess({ ...complete, role }, "category");
          return null;
        } catch (error) {
          return error as AppError;
        }
      })();
      expect(caught?.statusCode).toBe(403);
      expect(caught?.code).toBe("FORBIDDEN");
    }

    expect(() =>
      assertUploadAccess({ ...complete, role: "admin" }, "waste"),
    ).toThrow(AppError);
  });

  it("requires customer phone onboarding before waste uploads only", () => {
    let caught: AppError | null = null;
    try {
      assertUploadAccess(
        { ...complete, role: "customer", onboardingComplete: false },
        "waste",
      );
    } catch (error) {
      caught = error as AppError;
    }
    expect(caught?.statusCode).toBe(403);
    expect(caught?.code).toBe("PROFILE_INCOMPLETE");
  });
});
