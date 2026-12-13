import { describe, it, expect, expectTypeOf } from "vitest";
import { toStructuredError, StructuredError } from "../index.js";

describe("toStructuredError", () => {
  it("returns an existing StructuredError unchanged", () => {
    const original = new StructuredError({
      code: "USER_NOT_FOUND",
      category: "NOT_FOUND",
      retryable: false,
      message: "nope",
    });
    expect(toStructuredError(original)).toBe(original);
  });

  it("has an honest return type: code/category are string, not the option literal", () => {
    // Because a pre-existing StructuredError passes through unchanged, the
    // return type must not promise the option's literal code/category.
    const e = toStructuredError(new Error("x"), {
      code: "DB_ERROR",
      category: "INFRASTRUCTURE",
    });
    expectTypeOf(e.code).toEqualTypeOf<string>();
    expectTypeOf(e.category).toEqualTypeOf<string>();
    expect(e.code).toBe("DB_ERROR"); // runtime still applies the fallback
  });

  it("ignores options when passing a StructuredError through", () => {
    const original = new StructuredError({
      code: "A",
      category: "B",
      retryable: false,
      message: "m",
    });
    const out = toStructuredError(original, { code: "OVERRIDE" });
    expect(out).toBe(original);
    expect(out.code).toBe("A");
  });

  it("wraps an Error: message kept, original preserved as cause, safe defaults", () => {
    const cause = new Error("boom");
    const err = toStructuredError(cause);
    expect(err).toBeInstanceOf(StructuredError);
    expect(err.message).toBe("boom");
    expect(err.code).toBe("UNKNOWN_ERROR");
    expect(err.category).toBe("INTERNAL");
    expect(err.retryable).toBe(false);
    expect((err as unknown as { cause: unknown }).cause).toBe(cause);
  });

  it("wraps a plain BaseError-like Error preserving it as cause", () => {
    const cause = new TypeError("bad type");
    const err = toStructuredError(cause);
    expect(err.message).toBe("bad type");
    expect((err as unknown as { cause: unknown }).cause).toBe(cause);
  });

  it("uses a string value as the message, with no cause", () => {
    const err = toStructuredError("just a string");
    expect(err.message).toBe("just a string");
    expect((err as unknown as { cause: unknown }).cause).toBeUndefined();
  });

  it("passes through a structured error from another copy of the package", () => {
    // Same shape and behavior, different prototype chain: what a second copy
    // of this package (CJS next to ESM, two versions in one tree) produces.
    const foreign = Object.assign(new Error("foreign"), {
      code: "FOREIGN",
      category: "REMOTE",
      retryable: true,
      toLogObject: () => ({}),
    });

    expect(toStructuredError(foreign)).toBe(foreign);
  });

  it("wraps a plain object with the structured shape but no behavior", () => {
    // A parsed JSON payload is not a StructuredError: it cannot log itself.
    const payload = { code: "REMOTE", category: "REMOTE", retryable: false };

    const err = toStructuredError(payload);

    expect(err).not.toBe(payload);
    expect(err).toBeInstanceOf(StructuredError);
    expect(err.message).toBe("Unknown error");
    expect((err as unknown as { cause: unknown }).cause).toBe(payload);
  });

  it("wraps a bare payload even when it carries a callable toLogObject", () => {
    // The pass-through promises the full StructuredError surface (toJSON,
    // redact, Error identity for `throw`). A payload that is not even
    // error-like cannot honor it, however many methods it fakes.
    const payload = {
      code: "R",
      category: "X",
      retryable: false,
      toLogObject: () => ({}),
    };

    const err = toStructuredError(payload);

    expect(err).not.toBe(payload);
    expect(err).toBeInstanceOf(StructuredError);
    expect((err as unknown as { cause: unknown }).cause).toBe(payload);
  });

  it("preserves a non-Error object as cause with a fallback message", () => {
    const value = { weird: true };
    const err = toStructuredError(value);
    expect(err.message).toBe("Unknown error");
    expect((err as unknown as { cause: unknown }).cause).toBe(value);
  });

  it("handles undefined with a fallback message and no cause", () => {
    const err = toStructuredError(undefined);
    expect(err.message).toBe("Unknown error");
    expect((err as unknown as { cause: unknown }).cause).toBeUndefined();
  });

  it("applies option overrides for code/category/retryable/message", () => {
    const err = toStructuredError(new Error("low-level"), {
      code: "DB_ERROR",
      category: "INFRASTRUCTURE",
      retryable: true,
      message: "Database is unavailable",
    });
    expect(err.code).toBe("DB_ERROR");
    expect(err.category).toBe("INFRASTRUCTURE");
    expect(err.retryable).toBe(true);
    expect(err.message).toBe("Database is unavailable");
  });
});

describe("the stack of a coerced error", () => {
  function callerOfTheCoercion(value: unknown) {
    // Bound first: a tail call drops this frame on JavaScriptCore.
    const error = toStructuredError(value);
    return error;
  }

  it.each([
    ["an error", new Error("raw")],
    ["a string", "raw"],
    ["an object", { raw: true }],
  ])("starts at the caller of toStructuredError for %s", (_name, value) => {
    const [, firstFrame] = String(callerOfTheCoercion(value).stack).split("\n");

    expect(firstFrame).toContain("callerOfTheCoercion");
  });

  it("gives every frame of the limit to the caller", () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 1;
    let error: Error;
    try {
      error = callerOfTheCoercion("raw");
    } finally {
      Error.stackTraceLimit = limit;
    }

    const frames = String(error.stack).split("\n").slice(1);

    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain("callerOfTheCoercion");
  });

  it("leaves the stack of an error that is already structured", () => {
    function callerOfTheConstructor() {
      return new StructuredError({
        code: "ALREADY_STRUCTURED",
        category: "INTERNAL",
        retryable: false,
        message: "m",
      });
    }
    const error = callerOfTheConstructor();

    const coerced = callerOfTheCoercion(error);

    expect(coerced).toBe(error);
    expect(String(coerced.stack).split("\n")[1]).toContain(
      "callerOfTheConstructor",
    );
  });
});
