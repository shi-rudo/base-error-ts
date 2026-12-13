/**
 * The application context of the skill examples: the names that a block uses
 * as given, such as a logger, a caught value or a domain catalog of the
 * application. Each name has a real type, so a call on it is checked.
 */
import type { Logger } from "pino";
import {
  defineErrors,
  detailsType,
  type ErrorCatalogDefinition,
  type StructuredError,
  type ValidationIssue,
} from "@shirudo/base-error";

/** A test of the application, which a block of the skill shows. */
export { expect } from "vitest";

export declare const logger: Logger;

/** A caught value, as a `catch` clause or a rejected promise gives it. */
export declare const e: unknown;
export declare const caught: unknown;
export declare const error: unknown;

export interface Order {
  readonly id: string;
  readonly lines: readonly string[];
}
export declare const order: Order | undefined;
export declare const store: { save(order: unknown): Promise<void> };
export declare function placeOrder(input: unknown): Promise<Order>;

export declare const request: Request;
export declare function handle(request: Request): Promise<Response>;

export declare const input: unknown;
export declare const results: readonly PromiseSettledResult<Order>[];
export declare const schema: {
  readonly "~standard": {
    validate(value: unknown): Promise<{
      readonly value?: unknown;
      readonly issues?: readonly ValidationIssue[];
    }>;
  };
};

export declare const orderId: string;
export declare const requestId: string;
export declare const traceId: string;
export declare const dsn: string;
export declare const userId: string;
export declare const email: string;
export declare const taxId: string;

/** The answers of an HTTP handler. */
export declare function notFound(orderId: string | undefined): Response;
export declare function forbidden(message: string): Response;
export declare function retryLater(): Response;

/** The error side of a `Result`, as neverthrow or a similar library gives it. */
export declare function err<E>(error: E): {
  readonly ok: false;
  readonly error: E;
};

/** Errors of a network client that the application owns. */
export declare class TimeoutError extends Error {}
export declare class ConnectionRefusedError extends Error {}
export declare const defaults: Readonly<Record<string, string>>;
export declare function retry(
  error: TimeoutError | ConnectionRefusedError,
): Promise<unknown>;

export declare const accessError: StructuredError<
  | "restaurant.authz.not_a_member"
  | "restaurant.authz.missing_role"
  | "restaurant.storage.not_found",
  string
>;

export const billingErrors = {
  PAYMENT_DECLINED: { category: "PAYMENT", retryable: false },
} satisfies ErrorCatalogDefinition;
export const BillingErrors = defineErrors(billingErrors);

export const AccountErrors = defineErrors({
  PROFILE_UPDATE_FAILED: {
    category: "INFRASTRUCTURE",
    retryable: true,
    details: detailsType<{ userId: string; email: string; taxId: string }>(),
  },
});
