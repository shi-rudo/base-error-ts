/**
 * Handles the rejection of a promise that a consumer callback returned. The
 * library does not wait for such a promise, and a rejection that nobody
 * handles ends a Node process. It covers the callbacks whose type admits a
 * promise.
 *
 * Only a native promise counts, from any realm: the native `then` checks the
 * internal slot and throws for any other value. The own `then` of a thenable
 * can start work, such as the query of a lazy query builder, so this never
 * calls it.
 */
export function ignoreRejection(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  try {
    Promise.prototype.then.call(value, undefined, () => undefined);
  } catch {
    // Not a promise.
  }
}
