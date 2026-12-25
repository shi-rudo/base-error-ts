import { isInstanceOf } from "./guarded-read.js";

/**
 * Handles the rejection of a promise that a synchronous consumer callback
 * returned. The library does not wait for such a promise, and a rejection
 * that nobody handles ends a Node process.
 *
 * Only a native promise counts. The `then` of another thenable can start work,
 * such as the query of a lazy query builder, so this never calls it.
 */
export function ignoreRejection(value: unknown): void {
  if (!isInstanceOf(value, Promise)) return;
  try {
    Promise.prototype.then.call(value, undefined, () => undefined);
  } catch {
    // An object with the prototype of a promise only cannot reject.
  }
}
