import { describe, it, expect } from "vitest";
import { ValidationError, StructuredError } from "../index.js";
import type { ValidationIssue } from "../index.js";

describe("ValidationError", () => {
  describe("construction & identity", () => {
    it("is a StructuredError with validation defaults baked in", () => {
      const v = new ValidationError("Invalid input");
      expect(v).toBeInstanceOf(StructuredError);
      expect(v.code).toBe("VALIDATION_FAILED");
      expect(v.category).toBe("VALIDATION");
      expect(v.retryable).toBe(false);
      expect(v.message).toBe("Invalid input");
    });

    it("has a stable _tag literal", () => {
      expect(new ValidationError("x")._tag).toBe("ValidationError");
    });

    it("allows overriding code/category", () => {
      const v = new ValidationError("x", {
        code: "BAD_REQUEST",
        category: "CLIENT",
      });
      expect(v.code).toBe("BAD_REQUEST");
      expect(v.category).toBe("CLIENT");
    });
  });

  describe("accumulation", () => {
    it("starts empty", () => {
      const v = new ValidationError("x");
      expect(v.hasIssues()).toBe(false);
      expect(v.issues).toEqual([]);
    });

    it("collects issues via addIssue and chains", () => {
      const v = new ValidationError("x");
      const ret = v.addIssue({ message: "Bad email", path: ["email"] });
      expect(ret).toBe(v);
      expect(v.hasIssues()).toBe(true);
      expect(v.issues).toEqual([{ message: "Bad email", path: ["email"] }]);
    });

    it("collects many via addIssues", () => {
      const v = new ValidationError("x").addIssues([
        { message: "a", path: ["x"] },
        { message: "b", path: ["y"] },
      ]);
      expect(v.issues).toHaveLength(2);
    });

    it("takes a list that is longer than an argument list can be", () => {
      const issues = Array.from({ length: 1_000_000 }, () => ({
        message: "a",
      }));

      const v = new ValidationError("bad").addIssues(issues);

      expect(v.issues).toHaveLength(1_000_000);
    });

    it("doubles the issues when it receives its own live list", () => {
      const v = new ValidationError("bad", {
        issues: [{ message: "a" }, { message: "b" }],
      });

      v.addIssues(v.issues);

      expect(v.issues.map((issue) => issue.message)).toEqual([
        "a",
        "b",
        "a",
        "b",
      ]);
    });

    it("pre-populates from the constructor", () => {
      const v = new ValidationError("x", {
        issues: [{ message: "a", path: ["x"] }],
      });
      expect(v.hasIssues()).toBe(true);
    });

    it("ingests Standard-Schema-shaped issues unchanged", () => {
      const fromValidator: ValidationIssue[] = [
        { message: "Required", path: ["address", "zip"] },
      ];
      const v = new ValidationError("x", { issues: fromValidator });
      expect(v.issues[0]?.path).toEqual(["address", "zip"]);
    });
  });

  describe("publicIssues: safe whitelist", () => {
    it("projects path and pointer, without the message", () => {
      const v = new ValidationError("x").addIssue({
        message: "Required",
        path: ["address", "zip"],
      });

      expect(v.publicIssues()).toEqual([
        { path: ["address", "zip"], pointer: "address.zip" },
      ]);
    });

    it("drops raw validator extras (e.g. a received field that carries the rejected value)", () => {
      const v = new ValidationError("x");
      // Simulate a Zod-native issue carrying the rejected input.
      v.addIssue({
        message: "Too short",
        path: ["password"],
        received: "hunter2",
      } as ValidationIssue);

      const pub = v.publicIssues();
      expect(pub[0]).not.toHaveProperty("received");
      expect(JSON.stringify(pub)).not.toContain("hunter2");
    });

    it("leaves out a validator message that embeds the rejected value", () => {
      const v = new ValidationError("x").addIssue({
        message: 'Invalid email: Received "hunter2"',
        path: ["email"],
      });

      const pub = v.publicIssues();

      expect(pub[0]).not.toHaveProperty("message");
      expect(JSON.stringify(pub)).not.toContain("hunter2");
    });

    it("adds the message unchanged when messages is true", () => {
      const v = new ValidationError("x").addIssue({
        message: "Enter a valid email.",
        path: ["email"],
      });

      const pub = v.publicIssues({ messages: true });

      expect(pub).toEqual([
        { message: "Enter a valid email.", path: ["email"], pointer: "email" },
      ]);
    });

    it("drops the input and the value that a Valibot path item carries", () => {
      const v = new ValidationError("x").addIssue({
        message: "Invalid email",
        path: [
          {
            type: "object",
            origin: "value",
            input: { email: "a@", password: "hunter2" },
            key: "email",
            value: "a@",
          } as never,
        ],
      });

      const pub = v.publicIssues();

      expect(pub[0]?.path).toEqual([{ key: "email" }]);
      expect(JSON.stringify(pub)).not.toContain("hunter2");
    });

    it("replaces a segment key that is no property key with null", () => {
      const mapKey = { tenant: "hunter2" };
      const v = new ValidationError("x").addIssue({
        message: "Invalid entry",
        path: [
          { type: "map", origin: "key", key: mapKey, value: 1 } as never,
          { type: "set", origin: "value", key: null, value: 2 } as never,
          10n as never,
        ],
      });

      const pub = v.publicIssues();

      expect(pub[0]?.path).toEqual([{ key: null }, { key: null }, null]);
      expect(pub[0]?.pointer).toBe("null.null.null");
      expect(JSON.stringify(pub)).not.toContain("hunter2");
    });

    it("normalizes object path segments to { key } (segment extras never cross)", () => {
      const v = new ValidationError("x");
      // A Standard Schema segment object onto which a validator attached
      // internals; only `key` may survive the whitelist.
      v.addIssue({
        message: "Required",
        path: [
          { key: "email", secretInternal: "smtp-550 for a@b.com" } as never,
          "domain",
        ],
      });

      const pub = v.publicIssues();
      expect(pub[0]?.path?.[0]).toEqual({ key: "email" });
      expect(pub[0]?.path?.[1]).toBe("domain");
      expect(pub[0]?.pointer).toBe("email.domain");
      expect(JSON.stringify(pub)).not.toContain("secretInternal");
    });

    it("decouples the public path from the stored issue's path array", () => {
      const segment = { key: "email" };
      const path = [segment];
      const v = new ValidationError("x").addIssue({
        message: "Required",
        path,
      });

      const pub = v.publicIssues();
      path.push({ key: "added-later" });
      (segment as Record<string, unknown>).leaked = "yes";

      expect(pub[0]?.path).toHaveLength(1);
      expect(pub[0]?.path?.[0]).toEqual({ key: "email" });
    });

    it("includes a code only when the source issue carries one", () => {
      const v = new ValidationError("x")
        .addIssue({
          message: "a",
          path: ["x"],
          code: "TOO_SHORT",
        } as ValidationIssue)
        .addIssue({ message: "b", path: ["y"] });
      const pub = v.publicIssues();
      expect(pub[0]?.code).toBe("TOO_SHORT");
      expect(pub[1]).not.toHaveProperty("code");
    });

    it("supports a mapIssue hook for a custom (RFC-7807) shape", () => {
      const v = new ValidationError("x").addIssue({
        message: "Required",
        path: ["address", "zip"],
      });

      const params = v.publicIssues({
        mapIssue: (i) => ({
          name: (i.path ?? []).join("."),
          reason: i.message,
        }),
      });

      expect(params).toEqual([{ name: "address.zip", reason: "Required" }]);
    });
  });

  describe("publicIssues: hostile issues", () => {
    it("projects an issue whose code getter throws, without the code", () => {
      const hostile = { message: "bad value" } as Record<string, unknown>;
      Object.defineProperty(hostile, "code", {
        get() {
          throw new Error("code getter");
        },
        enumerable: true,
      });
      const error = new ValidationError("invalid", {
        issues: [hostile as never],
      });

      const issues = error.publicIssues();

      expect(issues).toEqual([{}]);
    });

    it("projects an issue whose message getter throws, without the message", () => {
      const hostile = { path: ["email"] } as Record<string, unknown>;
      Object.defineProperty(hostile, "message", {
        get() {
          throw new Error("message getter");
        },
        enumerable: true,
      });
      const error = new ValidationError("invalid", {
        issues: [hostile as never],
      });

      const issues = error.publicIssues({ messages: true });

      expect(issues).toEqual([{ path: ["email"], pointer: "email" }]);
    });

    it("projects a segment whose key getter throws as a null key", () => {
      const segment = {};
      Object.defineProperty(segment, "key", {
        get() {
          throw new Error("key getter");
        },
      });
      const error = new ValidationError("invalid", {
        issues: [{ message: "bad value", path: [segment as never] }],
      });

      const issues = error.publicIssues();

      expect(issues[0]?.path).toEqual([{ key: null }]);
      expect(issues[0]?.pointer).toBe("null");
    });

    it("projects an issue with a null path segment instead of throwing", () => {
      const error = new ValidationError("invalid", {
        issues: [
          { message: "bad value", path: ["user", null, "email"] } as never,
        ],
      });

      const issues = error.publicIssues();

      expect(issues[0]?.path).toEqual(["user", null, "email"]);
      expect(issues[0]?.pointer).toBe("user.null.email");
    });
  });

  describe("serialization", () => {
    it("carries the full issues (with extras) in toLogObject", () => {
      const v = new ValidationError("Invalid").addIssue({
        message: "Too short",
        path: ["password"],
        received: "hunter2",
      } as ValidationIssue);
      const log = v.toLogObject();
      const details = log.details as { issues: Array<Record<string, unknown>> };
      expect(details.issues[0]?.received).toBe("hunter2");
    });
  });
});
