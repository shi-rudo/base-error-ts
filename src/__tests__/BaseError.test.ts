import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BaseError, StructuredError } from "../index.js";
import { formatsStackOnCapture } from "./stack-formatting.fixture.js";

// Add the same local interface here for tests
interface V8ErrorConstructor {
  stackTraceLimit?: number;
}
const V8Error = Error as V8ErrorConstructor;

// Ensure consistent behavior in tests
beforeEach(() => {
  // Reset any mocks
  vi.restoreAllMocks();

  // Ensure stack traces are consistent in tests
  vi.spyOn(Error, "captureStackTrace");
});

// Test error class that extends BaseError
class TestError extends BaseError<"TestError"> {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
  }

  override toJSON() {
    // Call parent toJSON, then override cause formatting for test consistency
    const baseJson = super.toJSON();
    return {
      ...baseJson,
      // Override cause formatting for test consistency
      cause: (() => {
        const causeValue = (this as unknown as Record<string, unknown>).cause;
        return causeValue instanceof Error ? causeValue.toString() : causeValue;
      })(),
    };
  }
}

// Test error class using automatic name inference
class AutoNamedError extends BaseError<"AutoNamedError"> {
  constructor(message: string, cause?: unknown) {
    super(message, cause); // Automatic name inference
  }
}

// Another test error class for automatic name inference
class ValidationError extends BaseError<"ValidationError"> {
  constructor(field: string, message: string) {
    super(`${field}: ${message}`); // Automatic name inference without cause
  }
}

describe("BaseError", () => {
  // Mock Date for consistent timestamps in tests
  const mockDate = new Date("2025-01-01T00:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(mockDate);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should create an error with the correct name and message", () => {
    const error = new TestError("Something went wrong");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(BaseError);
    expect(error.name).toBe("TestError");
    expect(error.message).toBe("Something went wrong");
  });

  it("should support an explicit construction name for stable observability", () => {
    class NamedError extends BaseError<"DOMAIN_RULE_BROKEN"> {
      constructor(message: string) {
        super(message, undefined, { name: "DOMAIN_RULE_BROKEN" });
      }
    }

    const error = new NamedError("Domain rule failed");

    expect(error.name).toBe("DOMAIN_RULE_BROKEN");
    expect(error.stack?.split("\n")[0]).toBe(
      "DOMAIN_RULE_BROKEN: Domain rule failed",
    );
    // _tag derives from the resolved name, so an explicit name stabilizes the
    // discriminant too (survives class-name minification), with no divergence.
    expect(error._tag).toBe("DOMAIN_RULE_BROKEN");
    expect(error._tag).toBe(error.name);
  });

  it("should include timestamps", () => {
    const error = new TestError("Test");

    expect(error.timestamp).toBe(mockDate.getTime());
    expect(error.toLogObject().timestampIso).toBe(mockDate.toISOString());
  });

  it("derives the logged timestampIso from timestamp, not from a second clock read", () => {
    // Mock ONLY Date.now (not the Date constructor): a second clock read
    // would show the real time and disagree.
    vi.useRealTimers();
    vi.spyOn(Date, "now").mockReturnValue(1_000);

    const error = new TestError("Test");

    expect(error.timestamp).toBe(1_000);
    expect(error.toLogObject().timestampIso).toBe("1970-01-01T00:00:01.000Z");
  });

  it("should include a stack trace", () => {
    const error = new TestError("Test");

    // Just verify that a stack trace exists and is a string
    expect(error.stack).toBeDefined();
    expect(typeof error.stack).toBe("string");
  });

  it("should handle error causes", () => {
    const cause = new Error("Root cause");
    const error = new TestError("Wrapper error", cause);

    // Access the cause property which is not in the standard Error type
    expect((error as unknown as Record<string, unknown>).cause).toBe(cause);
    expect(error.toString()).toContain("Caused by: Error: Root cause");
  });

  it("should serialize to JSON correctly", () => {
    const cause = new Error("Root cause");
    const error = new TestError("Test error", cause);

    const json = error.toJSON();

    // Check the basic structure of the JSON output
    expect(json).toMatchObject({
      name: "TestError",
      message: "Test error",
      timestamp: mockDate.getTime(),
      timestampIso: mockDate.toISOString(),
      cause: "Error: Root cause",
    });

    // Verify stack is a string if it exists
    if ("stack" in json) {
      expect(typeof json.stack).toBe("string");
    }
  });

  it("should expose toLogObject as the explicit logging representation", () => {
    const cause = new Error("Root cause");
    const error = new AutoNamedError("Database password leaked", cause);

    const logObject = error.toLogObject();

    expect(logObject).toMatchObject({
      name: "AutoNamedError",
      message: "Database password leaked",
      timestamp: mockDate.getTime(),
      timestampIso: mockDate.toISOString(),
      cause: {
        name: "Error",
        message: "Root cause",
        stack: expect.any(String),
      },
    });
    expect(logObject.stack).toEqual(expect.any(String));
    expect(error.toJSON()).toEqual(logObject);
  });

  it("should handle undefined cause", () => {
    const error = new TestError("Test");

    // Access the cause property which is not in the standard Error type
    expect((error as unknown as Record<string, unknown>).cause).toBeUndefined();
    expect(error.toString()).not.toContain("Caused by");
  });

  it("should maintain prototype chain", () => {
    const error = new TestError("Test");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(BaseError);
    expect(error).toBeInstanceOf(TestError);
  });

  describe("Automatic Name Inference (v2.0+)", () => {
    it("should automatically infer error name from class name", () => {
      const error = new AutoNamedError("Something went wrong");

      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(BaseError);
      expect(error).toBeInstanceOf(AutoNamedError);
      expect(error.name).toBe("AutoNamedError");
      expect(error.message).toBe("Something went wrong");
    });

    it("should automatically infer error name with cause", () => {
      const cause = new Error("Root cause");
      const error = new AutoNamedError("Wrapper error", cause);

      expect(error.name).toBe("AutoNamedError");
      expect(error.message).toBe("Wrapper error");
      expect((error as unknown as Record<string, unknown>).cause).toBe(cause);
      expect(error.toString()).toContain("Caused by: Error: Root cause");
    });

    it("should work with different error class names", () => {
      const error = new ValidationError("email", "must be a valid email");

      expect(error.name).toBe("ValidationError");
      expect(error.message).toBe("email: must be a valid email");
      expect(error).toBeInstanceOf(ValidationError);
    });

    it("should include timestamps with automatic name inference", () => {
      const error = new AutoNamedError("Test");

      expect(error.timestamp).toBe(mockDate.getTime());
      expect(error.toLogObject().timestampIso).toBe(mockDate.toISOString());
    });

    it("should include stack trace with automatic name inference", () => {
      const error = new AutoNamedError("Test");

      expect(error.stack).toBeDefined();
      expect(typeof error.stack).toBe("string");
      // Just verify that a stack trace exists (content varies by environment)
      expect(error.stack!.length).toBeGreaterThan(0);
    });

    it("should serialize to JSON correctly with automatic name", () => {
      const cause = new Error("Root cause");
      const error = new AutoNamedError("Test error", cause);

      const json = error.toJSON();

      expect(json).toMatchObject({
        name: "AutoNamedError",
        message: "Test error",
        timestamp: mockDate.getTime(),
        timestampIso: mockDate.toISOString(),
        cause: {
          name: "Error",
          message: "Root cause",
          stack: expect.any(String),
        },
      });
      // cause should not have a nested cause property when undefined
      expect((json.cause as Record<string, unknown>).cause).toBeUndefined();

      if ("stack" in json) {
        expect(typeof json.stack).toBe("string");
      }
    });

    it("should handle undefined cause with automatic name inference", () => {
      const error = new AutoNamedError("Test");

      expect(
        (error as unknown as Record<string, unknown>).cause,
      ).toBeUndefined();
      expect(error.toString()).not.toContain("Caused by");
      expect(error.toString()).toBe("[AutoNamedError] Test");
    });
  });

  describe("Stack Trace Frames", () => {
    it("should not include internal BaseError frames in stack trace", () => {
      function createError() {
        return new TestError("Test error message");
      }

      function callCreateError() {
        // Bound first: a tail call drops this frame on JavaScriptCore.
        const error = createError();
        return error;
      }

      const error = callCreateError();

      expect(error.stack).toBeDefined();
      expect(typeof error.stack).toBe("string");

      if (error.stack) {
        // Should not contain internal method names
        expect(error.stack).not.toContain("installLazyStack");
        expect(error.stack).not.toContain("BaseError.constructor");

        // Should contain the proper error header
        expect(error.stack).toContain("TestError: Test error message");

        // Should contain user code frames
        expect(error.stack).toContain("createError");
        expect(error.stack).toContain("callCreateError");
      }
    });

    it("should handle stack trace gracefully when Error.captureStackTrace is not available", () => {
      // Temporarily disable Error.captureStackTrace to test fallback
      const originalCaptureStackTrace = Error.captureStackTrace;
      delete (Error as unknown as Record<string, unknown>).captureStackTrace;

      try {
        const error = new TestError("Fallback test");

        expect(error.stack).toBeDefined();
        expect(typeof error.stack).toBe("string");

        if (error.stack) {
          expect(error.stack).toContain("TestError: Fallback test");
          expect(error.stack).not.toContain("installLazyStack");
        }
      } finally {
        // Restore the original function
        if (originalCaptureStackTrace) {
          Error.captureStackTrace = originalCaptureStackTrace;
        }
      }
    });

    it("should handle automatic name inference errors with clean stack traces", () => {
      const error = new AutoNamedError("Auto named test");

      expect(error.stack).toBeDefined();
      expect(typeof error.stack).toBe("string");

      if (error.stack) {
        expect(error.stack).toContain("AutoNamedError: Auto named test");
        expect(error.stack).not.toContain("installLazyStack");
      }
    });

    describe("lazy materialization", () => {
      it.skipIf(formatsStackOnCapture)(
        "does not symbolize the stack during construction (V8 formats on first read)",
        () => {
          // V8 formats stacks lazily via Error.prepareStackTrace. Counting its
          // invocations proves construction does not pay for symbolization.
          const original = Error.prepareStackTrace;
          let calls = 0;
          Error.prepareStackTrace = (err, frames) => {
            calls++;
            return original
              ? original(err, frames)
              : `${String(err)}\n    at <formatted>`;
          };
          try {
            const before = calls;
            const error = new TestError("lazy-construct");
            const afterConstruct = calls;
            void error.stack;
            const afterRead = calls;

            expect(afterConstruct - before).toBe(0);
            expect(afterRead - afterConstruct).toBeGreaterThan(0);
          } finally {
            Error.prepareStackTrace = original;
          }
        },
      );

      it("defers stack formatting to the first read (accessor before, memoized data after)", () => {
        const error = new TestError("lazy");

        // Construction must not force stack symbolization: until the first
        // read, `stack` is a lazy own accessor.
        const before = Object.getOwnPropertyDescriptor(error, "stack");
        expect(before?.get).toBeTypeOf("function");

        void error.stack; // first read materializes and memoizes

        const after = Object.getOwnPropertyDescriptor(error, "stack");
        expect(after?.get).toBeUndefined();
        expect(after?.value).toBeTypeOf("string");
      });

      it("returns a stable, filtered stack across repeated reads", () => {
        const error = new TestError("stable");
        const first = error.stack;
        expect(first).toContain("TestError: stable");
        expect(error.stack).toBe(first);
      });

      it("stays non-enumerable before and after materialization", () => {
        const error = new TestError("enum");
        expect(
          Object.getOwnPropertyDescriptor(error, "stack")?.enumerable,
        ).toBe(false);
        void error.stack;
        expect(
          Object.getOwnPropertyDescriptor(error, "stack")?.enumerable,
        ).toBe(false);
      });

      it("supports assigning a custom stack before the first read", () => {
        const error = new TestError("assign");
        (error as { stack?: string }).stack = "CUSTOM";
        expect(error.stack).toBe("CUSTOM");
      });

      it("supports assigning a custom stack after materialization", () => {
        const error = new TestError("assign-late");
        void error.stack;
        (error as { stack?: string }).stack = "CUSTOM-LATE";
        expect(error.stack).toBe("CUSTOM-LATE");
      });

      it.each([
        ["frozen", Object.freeze],
        ["sealed", Object.seal],
      ])("reads the stack of a %s error without a throw", (_kind, lock) => {
        const error = lock(new TestError("locked"));

        expect(error.stack).toContain("TestError: locked");
        expect(error.stack).toBe(error.stack);
        expect(error.toLogObject().stack).toContain("TestError: locked");
      });

      it("takes a custom stack on a sealed error before the first read", () => {
        const error = Object.seal(new TestError("sealed-assign"));

        (error as { stack?: string }).stack = "CUSTOM-SEALED";

        expect(error.stack).toBe("CUSTOM-SEALED");
      });
    });
  });

  describe("Enhanced Cause Handling", () => {
    it("should handle Error causes with preserved stack traces in JSON", () => {
      const rootCause = new Error("Database connection failed");
      const error = new AutoNamedError("Service unavailable", rootCause);

      const json = error.toJSON();

      expect(json.cause).toMatchObject({
        name: "Error",
        message: "Database connection failed",
        stack: expect.any(String),
      });
      // cause should not have a nested cause property when undefined
      expect((json.cause as Record<string, unknown>).cause).toBeUndefined();

      // Verify the stack trace is preserved
      expect((json.cause as Record<string, unknown>).stack).toContain(
        "Database connection failed",
      );
    });

    it("should handle nested Error causes recursively", () => {
      const rootCause = new Error("Network timeout");
      const middleCause = new AutoNamedError("Database error", rootCause);
      const topError = new AutoNamedError("Service error", middleCause);

      const json = topError.toJSON();
      const middleCauseSerialized = json.cause as Record<string, unknown>;
      const rootCauseSerialized = middleCauseSerialized.cause as Record<
        string,
        unknown
      >;

      // Check the nested structure
      expect(middleCauseSerialized).toMatchObject({
        name: "AutoNamedError",
        message: "Database error",
        stack: expect.any(String),
      });
      expect(rootCauseSerialized).toMatchObject({
        name: "Error",
        message: "Network timeout",
        stack: expect.any(String),
      });
      // Root cause should not have a nested cause property when undefined
      expect(rootCauseSerialized.cause).toBeUndefined();
    });

    it("should handle non-Error object causes", () => {
      const objectCause = {
        code: "ECONNREFUSED",
        port: 5432,
        host: "localhost",
        details: { retry: true, timeout: 5000 },
      };

      const error = new AutoNamedError("Connection failed", objectCause);
      const json = error.toJSON();

      expect(json.cause).toEqual(objectCause);
    });

    it("keeps every field of a plain object tagged as an Error", () => {
      // Object.prototype.toString honors Symbol.toStringTag, so a tagged DTO
      // masquerades as "[object Error]". It is still a plain object: taking
      // the native-error path would drop every enumerable field.
      const tagged = {
        [Symbol.toStringTag]: "Error",
        requestId: "abc",
        detail: "important",
      };

      const error = new AutoNamedError("outer", tagged);

      expect(error.toJSON().cause).toEqual({
        requestId: "abc",
        detail: "important",
      });
    });

    it("keeps the fields of a tagged plain object even under a loose Error.isError polyfill", () => {
      // A toString-based polyfill answers true for a tagged plain object; the
      // tag rejection must run before the delegation, whatever the slot check
      // would say.
      const ErrorCtor = Error as { isError?: (value: unknown) => boolean };
      const original = ErrorCtor.isError;
      try {
        ErrorCtor.isError = (value) =>
          Object.prototype.toString.call(value) === "[object Error]";

        const tagged = {
          [Symbol.toStringTag]: "Error",
          requestId: "abc",
        };
        const error = new AutoNamedError("outer", tagged);

        expect(error.toJSON().cause).toEqual({ requestId: "abc" });
      } finally {
        if (original !== undefined) ErrorCtor.isError = original;
        else delete ErrorCtor.isError;
      }
    });

    it("should handle primitive causes", () => {
      const stringCause = "Simple error message";
      const numberCause = 404;
      const booleanCause = false;

      const stringError = new AutoNamedError("String cause test", stringCause);
      const numberError = new AutoNamedError("Number cause test", numberCause);
      const booleanError = new AutoNamedError(
        "Boolean cause test",
        booleanCause,
      );

      expect(stringError.toJSON().cause).toBe(stringCause);
      expect(numberError.toJSON().cause).toBe(numberCause);
      expect(booleanError.toJSON().cause).toBe(booleanCause);
    });

    it("should handle circular reference causes gracefully", () => {
      const circularCause: Record<string, unknown> = { name: "CircularObject" };
      circularCause.self = circularCause; // Create circular reference

      const error = new AutoNamedError("Circular cause test", circularCause);
      const json = error.toJSON();

      expect(json.cause).toEqual({
        name: "CircularObject",
        self: "[Circular Object with keys: [name, self]]",
      });
    });

    it("should handle null and undefined causes", () => {
      const nullError = new AutoNamedError("Null cause test", null);
      const undefinedError = new AutoNamedError(
        "Undefined cause test",
        undefined,
      );
      const noError = new AutoNamedError("No cause test");

      expect(nullError.toJSON().cause).toBeNull();
      expect(undefinedError.toJSON().cause).toBeUndefined();
      expect(noError.toJSON().cause).toBeUndefined();
    });

    it("should maintain cause property accessibility", () => {
      const cause = new Error("Original error");
      const error = new AutoNamedError("Wrapper error", cause);

      // Should be able to access cause property
      expect((error as unknown as Record<string, unknown>).cause).toBe(cause);
      expect(
        ((error as unknown as Record<string, unknown>).cause as Error).message,
      ).toBe("Original error");
    });

    it("should work with automatic name inference and causes", () => {
      const cause = { code: "VALIDATION_ERROR", field: "email" };
      const error = new AutoNamedError("Validation failed", cause);

      expect(error.name).toBe("AutoNamedError");
      expect((error as unknown as Record<string, unknown>).cause).toEqual(
        cause,
      );
      expect(error.toJSON().cause).toEqual(cause);
    });

    it("should detect native cause support correctly", () => {
      // This test verifies our runtime detection works
      // We can't easily test both paths in the same environment,
      // but we can verify the detection runs without errors
      const error = new AutoNamedError("Detection test", "test cause");

      expect(error.toJSON()).toHaveProperty("cause");
      expect((error as unknown as Record<string, unknown>).cause).toBe(
        "test cause",
      );
    });
  });

  describe("Nominal Typing", () => {
    // Two structurally identical error classes
    class UserNotFoundError extends BaseError<"UserNotFoundError"> {
      constructor(userId: string) {
        super(`User ${userId} not found`);
      }
    }

    class ProductNotFoundError extends BaseError<"ProductNotFoundError"> {
      constructor(productId: string) {
        super(`Product ${productId} not found`);
      }
    }

    it("should prevent assignment between structurally identical error types", () => {
      const userError = new UserNotFoundError("123");
      const productError = new ProductNotFoundError("456");

      // Runtime: Both errors work correctly with their own types
      expect(userError).toBeInstanceOf(UserNotFoundError);
      expect(productError).toBeInstanceOf(ProductNotFoundError);
      expect(userError.name).toBe("UserNotFoundError");
      expect(productError.name).toBe("ProductNotFoundError");

      // Compile-time: TypeScript should reject cross-assignments
      // @ts-expect-error - UserNotFoundError cannot be assigned to ProductNotFoundError (nominal typing)
      const shouldFail1: UserNotFoundError = productError;

      // @ts-expect-error - ProductNotFoundError cannot be assigned to UserNotFoundError (nominal typing)
      const shouldFail2: ProductNotFoundError = userError;

      // Verify variables exist at runtime (they will be assigned despite type errors in dev)
      expect(shouldFail1).toBeDefined();
      expect(shouldFail2).toBeDefined();
    });

    it("should allow correct type assignments", () => {
      const userError1 = new UserNotFoundError("123");
      const userError2 = new UserNotFoundError("456");

      // Same type assignments should work fine
      const assigned1: UserNotFoundError = userError1;
      const assigned2: UserNotFoundError = userError2;

      expect(assigned1).toBe(userError1);
      expect(assigned2).toBe(userError2);
    });

    it("should work with BaseError base type", () => {
      const userError = new UserNotFoundError("123");
      const productError = new ProductNotFoundError("456");

      // Both can be assigned to BaseError (base type)
      const base1: BaseError<"UserNotFoundError"> = userError;
      const base2: BaseError<"ProductNotFoundError"> = productError;

      expect(base1).toBe(userError);
      expect(base2).toBe(productError);
    });

    it("should verify runtime instanceof checks still work correctly", () => {
      const userError = new UserNotFoundError("123");
      const productError = new ProductNotFoundError("456");

      // Runtime instanceof should work correctly
      expect(userError).toBeInstanceOf(BaseError);
      expect(userError).toBeInstanceOf(UserNotFoundError);
      expect(userError).not.toBeInstanceOf(ProductNotFoundError);

      expect(productError).toBeInstanceOf(BaseError);
      expect(productError).toBeInstanceOf(ProductNotFoundError);
      expect(productError).not.toBeInstanceOf(UserNotFoundError);
    });
  });

  describe("Edge Cases and Implementation Details", () => {
    it("should ensure cause property is non-enumerable", () => {
      const cause = new Error("Test cause");
      const error = new AutoNamedError("Test error", cause);

      // Cause should exist but not be enumerable
      expect((error as unknown as Record<string, unknown>).cause).toBe(cause);
      expect(Object.keys(error)).not.toContain("cause");

      // Should not appear in for...in loop
      const enumerableProps: string[] = [];
      for (const prop in error) {
        enumerableProps.push(prop);
      }
      expect(enumerableProps).not.toContain("cause");
    });

    it("should preserve original Error.stackTraceLimit after construction", () => {
      // Use the locally-typed V8Error object
      const originalLimit = V8Error.stackTraceLimit;

      // Set a custom limit
      V8Error.stackTraceLimit = 5;

      // Create error (this should not permanently change the limit)
      const error = new AutoNamedError("Stack limit test");

      // Verify the limit is restored
      expect(V8Error.stackTraceLimit).toBe(5);

      // Restore original for other tests
      V8Error.stackTraceLimit = originalLimit;

      expect(error.name).toBe("AutoNamedError");
    });

    it("should test both native and non-native cause support branches", () => {
      // Test the non-native branch by mocking the detection
      const originalVersions = process.versions;

      // Mock older Node.js version to force non-native path
      Object.defineProperty(process, "versions", {
        value: { ...originalVersions, node: "14.0.0" },
        configurable: true,
      });

      try {
        const error = new AutoNamedError("Non-native test", "test cause");

        expect((error as unknown as Record<string, unknown>).cause).toBe(
          "test cause",
        );
        expect(error.toJSON().cause).toBe("test cause");
      } finally {
        // Restore original process.versions
        Object.defineProperty(process, "versions", {
          value: originalVersions,
          configurable: true,
        });
      }
    });

    it("should test browser environment detection branch", () => {
      // Test browser environment detection by mocking process and window
      const originalProcess = global.process;
      const originalWindow = (global as unknown as Record<string, unknown>)
        .window;

      // Mock browser environment
      delete (global as unknown as Record<string, unknown>).process;
      (global as unknown as Record<string, unknown>).window = {};

      try {
        // This should use the browser detection branch
        const error = new AutoNamedError("Browser test", "browser cause");

        expect((error as unknown as Record<string, unknown>).cause).toBe(
          "browser cause",
        );
        expect(error.toJSON().cause).toBe("browser cause");
      } finally {
        // Restore original environment
        global.process = originalProcess;
        if (originalWindow !== undefined) {
          (global as unknown as Record<string, unknown>).window =
            originalWindow;
        } else {
          delete (global as unknown as Record<string, unknown>).window;
        }
      }
    });

    it("should properly rewrite stack trace header", () => {
      const error = new AutoNamedError("Header test message");

      expect(error.stack).toBeDefined();

      if (error.stack) {
        const lines = error.stack.split("\n");
        const headerLine = lines[0];

        // First line should be exactly the expected format
        expect(headerLine).toBe("AutoNamedError: Header test message");

        // Should start with the correct error name, not generic "Error:"
        expect(headerLine?.startsWith("AutoNamedError:")).toBe(true);
        expect(headerLine?.startsWith("Error:")).toBe(false);
      }
    });

    it("should handle stack trace header rewriting with special characters", () => {
      const specialMessage = 'Test with: colons, [brackets], and "quotes"';
      const error = new AutoNamedError(specialMessage);

      if (error.stack) {
        const headerLine = error.stack.split("\n")[0];
        expect(headerLine).toBe(`AutoNamedError: ${specialMessage}`);
      }
    });

    it("should handle defineProperty failures gracefully", () => {
      // Mock Object.defineProperty to fail only for cause property
      const originalDefineProperty = Object.defineProperty;

      Object.defineProperty = vi
        .fn()
        .mockImplementation(
          (obj: object, prop: PropertyKey, descriptor: PropertyDescriptor) => {
            // Only fail when setting the 'cause' property
            if (prop === "cause") {
              throw new Error("defineProperty failed for cause");
            }
            // Allow other properties to succeed normally
            return originalDefineProperty.call(Object, obj, prop, descriptor);
          },
        );

      try {
        const error = new AutoNamedError("DefineProperty test", "test cause");

        // Should still have cause via fallback mechanism (direct assignment)
        expect((error as unknown as Record<string, unknown>).cause).toBe(
          "test cause",
        );
        expect(error.toJSON().cause).toBe("test cause");
      } finally {
        // Restore original defineProperty
        Object.defineProperty = originalDefineProperty;
      }
    });

    it("should handle missing stack gracefully", () => {
      // Mock Error.captureStackTrace to not set stack
      const originalCaptureStackTrace = Error.captureStackTrace;

      Error.captureStackTrace = vi.fn().mockImplementation(() => {
        // Don't set stack property
      });

      try {
        const error = new AutoNamedError("No stack test");

        // Should handle missing stack gracefully
        expect(error.name).toBe("AutoNamedError");
        expect(error.message).toBe("No stack test");
        // Stack might be undefined, but error should still be functional
      } finally {
        // Restore original function
        if (originalCaptureStackTrace) {
          Error.captureStackTrace = originalCaptureStackTrace;
        }
      }
    });
  });

  describe("toString cause chain", () => {
    it("should show circular cause chain", () => {
      const errorA = new AutoNamedError("A");
      const errorB = new AutoNamedError("B", errorA);
      // Manually create circular reference
      (errorA as unknown as Record<string, unknown>).cause = errorB;

      const str = errorA.toString();
      expect(str).toContain("[AutoNamedError] A");
      expect(str).toContain("[AutoNamedError] B");
      expect(str).toContain("[Circular cause chain]");
    });

    it("should show primitive causes", () => {
      const error = new AutoNamedError("wrapper", "string cause");
      const str = error.toString();
      expect(str).toContain("[AutoNamedError] wrapper");
      expect(str).toContain("Caused by: string cause");
    });

    it("should show numeric causes", () => {
      const error = new AutoNamedError("wrapper", 42);
      expect(error.toString()).toContain("Caused by: 42");
    });
  });

  describe("toJSON cause serialization", () => {
    it("should detect circular Error cause chains", () => {
      const errorA = new AutoNamedError("A");
      const errorB = new AutoNamedError("B", errorA);
      (errorA as unknown as Record<string, unknown>).cause = errorB;

      const json = errorA.toJSON();

      // A is the root and an ancestor of B, so B's cause closes the cycle.
      const causeB = json.cause as Record<string, unknown>;
      expect(causeB.message).toBe("B");
      expect(causeB.cause).toBe("[Circular cause chain]");
    });

    it("caps a very deep (non-circular) cause chain instead of recursing unbounded", () => {
      // A chain longer than the depth cap must serialize without a stack
      // overflow and be bounded: the deepest links are replaced by a marker,
      // mirroring how every other traversal in the library caps at 100.
      let chain: unknown = new Error("deepest cause");
      for (let i = 0; i < 500; i++) {
        const next = new Error(`level ${i}`);
        (next as unknown as Record<string, unknown>).cause = chain;
        chain = next;
      }
      const top = new AutoNamedError("top", chain);

      let json: Record<string, unknown> | undefined;
      expect(() => {
        json = top.toJSON();
      }).not.toThrow();

      // Descend the serialized cause chain, counting nested error objects.
      let node: unknown = (json as Record<string, unknown>).cause;
      let depth = 0;
      while (node !== null && typeof node === "object" && "cause" in node) {
        node = (node as Record<string, unknown>).cause;
        depth++;
      }

      // The terminal is the depth-cap marker, and the chain is bounded well
      // below its true length, so the deepest cause never gets serialized.
      expect(node).toBe("[Max cause depth exceeded]");
      expect(depth).toBeLessThanOrEqual(101);
      expect(JSON.stringify(json)).not.toContain("deepest cause");
    });

    describe("plain-object cause payloads (JSON semantics, characterization)", () => {
      const causeOf = (cause: unknown): unknown =>
        new AutoNamedError("wrap", cause).toJSON().cause;

      it("deep-clones a plain object, decoupled from the source", () => {
        const source = { a: 1, nested: { b: "x" } };
        const cause = causeOf(source) as { nested: { b: string } };
        expect(cause).toEqual({ a: 1, nested: { b: "x" } });
        source.nested.b = "mutated";
        expect(cause.nested.b).toBe("x");
      });

      it("honors toJSON on the payload (a Date becomes its ISO string)", () => {
        const cause = causeOf({
          when: new Date("2020-01-01T00:00:00.000Z"),
          custom: { toJSON: () => "custom-json" },
        });
        expect(cause).toEqual({
          when: "2020-01-01T00:00:00.000Z",
          custom: "custom-json",
        });
      });

      it("maps non-finite numbers to null and drops undefined/function/symbol values", () => {
        const cause = causeOf({
          nan: Number.NaN,
          inf: Number.POSITIVE_INFINITY,
          missing: undefined,
          fn: () => "x",
          sym: Symbol("s"),
          kept: 1,
          arr: [undefined, () => "x", Number.NaN, 2],
        });
        expect(cause).toEqual({
          nan: null,
          inf: null,
          kept: 1,
          arr: [null, null, null, 2],
        });
      });

      it("serializes exotic containers to their enumerable shape (Map/Set become {})", () => {
        const cause = causeOf({
          map: new Map([["k", "v"]]),
          set: new Set([1]),
        });
        expect(cause).toEqual({ map: {}, set: {} });
      });

      it("writes a nested bigint as its decimal string and keeps the rest of the payload", () => {
        const cause = causeOf({ big: 10n, id: "x", list: [1n, { deep: 2n }] });
        expect(cause).toEqual({
          big: "10",
          id: "x",
          list: ["1", { deep: "2" }],
        });
      });

      it("degrades a shared-reference (DAG) payload to the fallback instead of expanding it", () => {
        // Exponential expansion guard: 2 refs per level x 18 levels ≈ 500k
        // logical nodes from ~18 allocations. Serialization must cut this off.
        let node: Record<string, unknown> = { leaf: "x" };
        for (let i = 0; i < 18; i++) node = { a: node, b: node };

        const cause = causeOf(node);
        expect(typeof cause).toBe("string");
        expect(cause).toBe("[Max log size exceeded]");
      });
    });

    it("should serialize StructuredError fields in cause via duck-typing", () => {
      const structuredCause = new StructuredError({
        code: "DB_ERROR",
        category: "DATABASE",
        retryable: true,
        message: "connection lost",
        details: { host: "db.local" },
      });
      const wrapper = new AutoNamedError("operation failed", structuredCause);

      const json = wrapper.toJSON();
      const cause = json.cause as Record<string, unknown>;
      expect(cause.code).toBe("DB_ERROR");
      expect(cause.category).toBe("DATABASE");
      expect(cause.retryable).toBe(true);
      expect(cause.details).toEqual({ host: "db.local" });
    });
  });

  describe("serializeCircularObject edge cases", () => {
    it("should handle objects without constructor", () => {
      const noProto = Object.create(null);
      noProto.a = 1;
      noProto.self = noProto;

      const error = new AutoNamedError("test", noProto);
      const json = error.toJSON();
      expect(json.cause).toEqual({
        a: 1,
        self: "[Circular Object with keys: [a, self]]",
      });
    });

    it("should truncate objects with more than 5 keys", () => {
      const bigObj: Record<string, unknown> = {};
      for (let i = 0; i < 7; i++) bigObj[`key${i}`] = i;
      bigObj.self = bigObj; // make circular

      const error = new AutoNamedError("test", bigObj);
      const json = error.toJSON();
      expect(json.cause).toEqual({
        key0: 0,
        key1: 1,
        key2: 2,
        key3: 3,
        key4: 4,
        key5: 5,
        key6: 6,
        self: "[Circular Object with keys: [key0, key1, key2, key3, key4]...]",
      });
    });

    it("handles an object whose only field repeats itself", () => {
      const emptyCircular: Record<string, unknown> = {};
      emptyCircular.self = emptyCircular;

      const error = new AutoNamedError("test", emptyCircular);
      const json = error.toJSON();
      expect(json.cause).toEqual({
        self: "[Circular Object with keys: [self]]",
      });
    });
  });
});
