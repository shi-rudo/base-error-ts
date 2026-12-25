import { describe, expect, it } from "vitest";

import { StructuredError, defineErrors } from "../index.js";
import {
  definePublicErrors,
  project,
  toProblem,
} from "../public-error/index.js";
import type { DetailsSchema } from "../errors/catalog.js";

/**
 * The rejections that nobody handles while `run` and its microtasks settle.
 * Node ends the process for such a rejection.
 */
async function unhandledRejectionsOf(run: () => void): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    run();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return unhandled;
}

const fallback = { publicCode: "internal_error", status: 500 } as const;

describe("a rejected promise from a consumer callback", () => {
  it("does not escape from an async onProject", async () => {
    const catalog = definePublicErrors({
      fallback,
      onProject: async () => {
        await Promise.reject(new Error("telemetry down"));
      },
    });

    const unhandled = await unhandledRejectionsOf(() => {
      expect(project(catalog, new Error("x")).code).toBe("internal_error");
    });

    expect(unhandled).toEqual([]);
  });

  it("does not escape from an async projectDetails", async () => {
    const catalog = definePublicErrors({
      fallback: {
        ...fallback,
        projectDetails: (() =>
          Promise.reject(new Error("lookup failed"))) as () => never,
      },
    });

    const unhandled = await unhandledRejectionsOf(() => {
      const { outcome } = toProblem(catalog, project(catalog, new Error("x")));
      expect(outcome.omitted).toEqual(["details"]);
    });

    expect(unhandled).toEqual([]);
  });

  it("does not escape from an async details schema", async () => {
    const details: DetailsSchema<{ userId: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => Promise.reject(new Error("schema store down")),
      },
    };
    const Errors = defineErrors({
      USER_NOT_FOUND: { category: "NOT_FOUND", retryable: false, details },
    });

    const unhandled = await unhandledRejectionsOf(() => {
      expect(() => Errors.fromJSON({ code: "USER_NOT_FOUND" })).toThrow(
        /returned a promise/,
      );
    });

    expect(unhandled).toEqual([]);
  });

  it.each([
    [
      "the log object",
      (error: StructuredError<string, string>) => error.toLogObject(),
    ],
    ["toString", (error: StructuredError<string, string>) => error.toString()],
  ])("does not escape from an async mask in %s", async (_name, render) => {
    const error = new StructuredError({
      code: "USER_NOT_FOUND",
      category: "NOT_FOUND",
      retryable: false,
      message: "ada@example.com is missing",
    }).redact(["message"], {
      mask: () => Promise.reject(new Error("hash service down")),
    });

    const unhandled = await unhandledRejectionsOf(() => {
      expect(JSON.stringify(render(error))).not.toContain("ada@example.com");
    });

    expect(unhandled).toEqual([]);
  });

  it("does not escape from a promise of another realm", async () => {
    // A promise of another realm fails `instanceof Promise` in this one.
    const foreign = Promise.reject(new Error("worker realm"));
    Object.setPrototypeOf(foreign, null);
    const catalog = definePublicErrors({ fallback, onProject: () => foreign });

    const unhandled = await unhandledRejectionsOf(() => {
      project(catalog, new Error("x"));
    });

    expect(unhandled).toEqual([]);
  });

  it("never calls the then of a lazy thenable, which can start work", async () => {
    let calls = 0;
    const query = {
      then() {
        calls++;
      },
    };
    const catalog = definePublicErrors({
      fallback: { ...fallback, projectDetails: (() => query) as () => never },
      onProject: () => query,
    });

    project(catalog, new Error("x"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toBe(0);
  });
});
