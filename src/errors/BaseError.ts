import { RESERVED_NODE_KEYS } from "./log-field-keys.js";
import {
  createLogBuildContext,
  type LogBuildContext,
} from "./log-build-context.js";
import {
  capLogStack,
  capLogString,
  normalizeLogNumber,
  serializeLogData,
} from "./log-data.js";
import type { LogRegion } from "./log-position.js";
import { allowListRedaction, denyListRedaction } from "./log-redaction.js";
import {
  renderCauseChain,
  renderValue,
  type MessageFilter,
} from "./cause-chain-render.js";
import { rootCauseWalk, type CauseWalk } from "./cause-walk.js";
import { isNativeError } from "./native-error.js";
import {
  readMembers,
  readOwnEnumerableKeys,
  readOwnProperty,
  readProperty,
  readPropertyResult,
  readStack,
  type AggregateMembers,
} from "./guarded-read.js";
import type { JsonSafeValue } from "./json-safe.js";
import { toTimestampIso } from "./timestamp-iso.js";
import {
  CIRCULAR_CAUSE_CHAIN_MARKER,
  LOG_REDACTION_FAILED_MARKER,
  MAX_CAUSE_DEPTH_MARKER,
  MAX_LOG_SIZE_MARKER,
  SHARED_CAUSE_MARKER,
  UNSERIALIZABLE_CAUSE_MARKER,
  UNSERIALIZABLE_VALUE_MARKER,
  isCauseSpineMarker,
  moreAggregatedErrorsMarker,
} from "./serializer-markers.js";
import {
  MAX_AGGREGATE_MEMBERS,
  MAX_CAUSE_DEPTH,
  MAX_OWN_LOG_FIELDS,
  MAX_OWN_LOG_FIELDS_READ,
} from "./walker-bounds.js";

type StackStart = (...args: never[]) => unknown;

// This avoids polluting the global scope
interface V8ErrorConstructor {
  captureStackTrace?(targetObject: object, constructorOpt?: StackStart): void;
}

/**
 * The function whose caller starts the stack of the next error. The constructor
 * reads and clears it before any code of the consumer can run.
 */
let nextStackStart: StackStart | undefined;

export type BaseErrorOptions = {
  /** Override the runtime error name. Intended for framework errors with stable codes. */
  name?: string;
};

/**
 * Recommended data contract for {@link BaseError.buildOwnLogFields} overrides.
 * Convert dates, collections, and bigints explicitly. Return a plain record
 * whose values are JSON primitives, arrays, or nested records.
 * Do not return getters or serialization callbacks.
 * Types cannot enforce finite numbers, plain prototypes, acyclicity, or size.
 * Runtime guards and redaction still apply, including the reserved-key rules.
 */
export type OwnLogFields = Readonly<Record<string, JsonSafeValue>>;

/**
 * Replacement used by {@link BaseError.redact}/{@link BaseError.redactAllow}.
 * Either a fixed value, or a function of the original `(value, key)`: useful
 * for partial masking (`****6789`) or preserving the value's type. A function
 * that returns `undefined` leaves the key with the value `undefined`, and
 * `JSON.stringify` drops such a key.
 */
export type RedactMask = string | ((value: unknown, key: string) => unknown);

let writeLogObjectOf: (value: unknown) => unknown;

/** A built-in policy: a deny-list or an allow-list of keys, with a mask. */
export type BuiltInRedactionPolicy = {
  readonly mode: "deny" | "allow";
  readonly keys: readonly string[];
  readonly mask?: RedactMask;
};

/**
 * A built-in policy, prepared once by {@link createRedactionFloor} and shared
 * by every error that {@link setRedactionFloor} gives it.
 */
export type RedactionFloor = {
  readonly redactor: (log: Record<string, unknown>) => Record<string, unknown>;
  /** The keys of a deny-list, which the triage record leaves out. */
  readonly denied: ReadonlySet<string> | undefined;
  /** The mask of a deny-list that covers `"message"`, for `toString`. */
  readonly messageMask: RedactMask | undefined;
};

let buildRedactionFloor: (policy: BuiltInRedactionPolicy) => RedactionFloor;

let installRedactionFloor: (
  error: BaseError<string>,
  floor: RedactionFloor,
) => void;

/**
 * Application-specific base error that works across full Node.js, isolate "edge"
 * runtimes (Cloudflare Workers, Deno Deploy, Vercel Edge Functions) and modern
 * browsers. It preserves the native `cause` field where available, and it
 * falls back gracefully where it is not. It also produces the richest stack
 * trace that the host can provide.
 *
 * @example
 * ```ts
 * // Using automatic name inference
 * class UserNotFoundError extends BaseError<'UserNotFoundError'> {
 * constructor(userId: string) {
 * super(`User with id ${userId} not found in database lookup`); // Technical message
 * }
 * }
 * ```
 */
export class BaseError<T extends string> extends Error {
  /**
   * Nominal type brand - makes each subclass structurally distinct at compile time.
   * Using 'this' ensures every subclass gets its own unique type identity.
   * @internal - This property is for type-checking only, never use it directly.
   */
  protected readonly __brand!: this;

  /**
   * Discriminant tag for type narrowing. Derived from the resolved error name
   * (an explicit `name` option, otherwise the constructor name), so it never
   * diverges from {@link name}.
   *
   * Because the fallback is `new.target.name`, a build that minifies class
   * names will mangle it. For a stable discriminant either pass an explicit
   * `name`, or override `_tag` with a literal, which also narrows the
   * type:
   *
   * @example
   * ```ts
   * class MyError extends BaseError<'MyError'> {
   *   readonly _tag = 'MyError' as const; // stable + strictly typed
   * }
   * ```
   */
  public readonly _tag: string;

  public override readonly name: T;

  /**
   * Epoch-ms timestamp (numeric). The log object also states it as an
   * ISO-8601 string, `timestampIso`, which each log build derives from this
   * field.
   */
  public readonly timestamp: number = Date.now();

  /** The stack from the caller of the constructor, where the host has one. */
  public override readonly stack?: string;

  #redactor?: (log: Record<string, unknown>) => Record<string, unknown>;

  /** Whether {@link redactWith} set the policy: its output is consumer data. */
  #customPolicy = false;

  /**
   * Mask for the technical `message` in {@link toString}, set only by a
   * deny-list {@link redact} whose keys include `"message"`. `toString` (unlike
   * `toLogObject`) cannot run an arbitrary redactor. But a denied `message` is
   * an explicit statement that the text is sensitive, so the one string render
   * that the library controls honors it. Follows the redactor's
   * last-wins semantics: `redactAllow`/`redactWith` clear it.
   */
  #messageMask?: RedactMask;

  /**
   * The redaction floor (proposal 0021). The log applies it after the policy
   * of this instance, so a per-instance call can add masking but never remove
   * the floor. No public method sets, reads or clears it.
   */
  #floor?: RedactionFloor;

  /**
   * Creates a new BaseError instance with automatic name inference.
   *
   * @param message - Human-readable explanation (name will be inferred from constructor)
   * @param cause - Optional underlying error or extra context
   * @param options - Optional runtime name settings
   */
  public constructor(
    message: string,
    cause?: unknown,
    options: BaseErrorOptions = {},
  ) {
    // `super` converts the message, and that can run code of the consumer,
    // which can create another error.
    const stackStart = nextStackStart;
    nextStackStart = undefined;

    // Always call super with just message for TypeScript compatibility
    super(message);

    // Resolve the error's stable identity once. An explicit `name` wins;
    // otherwise fall back to the constructor name. Both `name` and `_tag`
    // derive from it so they can never diverge. Passing an explicit
    // `name` stabilizes the discriminant under class-name minification.
    // An error of this class, also behind a proxy, uses the literal instead of
    // inference. The bundler rewrites this class into a renamed binding, because
    // its body reads its own statics. Without the literal, `new.target.name`
    // reports that binding (`_BaseError`). verify-dist.mjs guards this on every
    // build. A class without a usable name, such as an anonymous class from a
    // mixin, uses the literal too.
    const inferredName: unknown = new.target.name;
    const resolvedName =
      options.name ??
      (typeof inferredName === "string" &&
      inferredName !== "" &&
      inferredName !== BaseError.name
        ? inferredName
        : "BaseError");
    this.name = resolvedName as T;
    this._tag = resolvedName;

    // Handle cause with native support when available, fallback otherwise
    if (cause !== undefined) {
      this.#setCause(cause);
    }

    // Preserve prototype chain for `instanceof` checks after transpilation.
    // Guarded: under native class semantics the prototype is already correct,
    // and an unconditional setPrototypeOf would deopt every construction (V8
    // hidden-class transition) for nothing.
    // A target without an object prototype keeps the prototype that `super` set,
    // as a plain `Error` does.
    const targetPrototype: unknown = new.target.prototype;
    if (
      typeof targetPrototype === "object" &&
      targetPrototype !== null &&
      Object.getPrototypeOf(this) !== targetPrototype
    ) {
      Object.setPrototypeOf(this, targetPrototype);
    }

    // Cross-runtime best-effort stack collection, deferred: capturing is
    // cheap, symbolizing/formatting is not, so both happen on first read.
    this.#installLazyStack(stackStart);
  }

  /**
   * Redacts the given keys (deep, at any depth) from the **log** output
   * (`toLogObject`/`toJSON`). The policy is sticky on the instance. So it also
   * applies when a logger auto-serializes the error via `JSON.stringify`. It
   * also applies when another error of the same realm logs this one as its
   * `cause` (see {@link toLogObject}). It replaces an earlier per-instance
   * policy. A redaction floor of a catalog error stays, and the log applies
   * it after this policy.
   *
   * ⚠️ Scope: redaction rewrites the **log object**, not every string render.
   * If `keys` includes `"name"` or `"message"`, the redaction also covers the
   * `stack` fields of the log. This applies on the root, on every `cause`, and
   * on every aggregate member. If a stack starts with the node's own
   * `name: message` header, the redaction rewrites that header with the
   * masked fields and keeps the frames. If a stack does not start with that
   * header, the redaction hands the whole stack to the mask. The
   * {@link toString} render masks a deny-listed technical message as well:
   * the message of this error and of every cause and aggregate member below
   * it.
   * The log states the time in two keys, `timestamp` and `timestampIso`; to
   * hide it, deny both. The `err.stack` property stays unredacted.
   * `console.log(err)` prints the error itself, not the log object: every own
   * field with its raw value, the cause and the members of an aggregate. When
   * redaction matters, log `logObjectOf(err)` or use a logger setup that calls
   * it. Never pass the error to `console.log`, and never interpolate it into a
   * string.
   *
   * @param keys - Property names to mask wherever they appear in the log object.
   *   A name matches only a key with the same case: `authorization` does not
   *   mask `Authorization`.
   * @param options - `mask` defaults to `"[REDACTED]"`. The log copies the
   *   result of a function mask as log data.
   */
  public redact(keys: string[], options?: { mask?: RedactMask }): this {
    const mask = options?.mask ?? "[REDACTED]";
    this.#messageMask = keys.includes("message") ? mask : undefined;
    this.#redactor = BaseError.#denyListRedactor(keys, mask);
    this.#customPolicy = false;
    return this;
  }

  static #denyListRedactor(
    keys: readonly string[],
    mask: RedactMask,
  ): (log: Record<string, unknown>) => Record<string, unknown> {
    const denied = new Set(keys);
    return BaseError.#guardRedactor(
      (log) => denyListRedaction(log, denied, BaseError.#maskApplier(mask)),
      denied,
    );
  }

  static #allowListRedactor(
    keys: readonly string[],
    mask: RedactMask,
  ): (log: Record<string, unknown>) => Record<string, unknown> {
    const allow = new Set(keys);
    return BaseError.#guardRedactor((log) =>
      allowListRedaction(log, allow, BaseError.#maskApplier(mask)),
    );
  }

  /**
   * Allow-list redaction (higher assurance than {@link redact}). Within any
   * **data** region, it masks every leaf whose key is **not** listed. So a
   * newly-added field leaks nothing by default. A data region is a `details`
   * subtree at any depth, the data-bearing fields of a `cause`, or any
   * subclass-added top-level field. The redaction recurses into container
   * objects, so nested allowed leaves survive. A leaf inside an **array** has
   * no key of its own. The redaction judges it under the key of the array
   * that holds it. So a list of tokens is masked as a whole, unless that key
   * is allowed.
   * The redaction keeps only the library's own structural envelope. At the
   * top level, that is the fixed fields (`name`/`message`/`stack`/
   * `code`/`category`/`retryable`/`timestamp`/`timestampIso`). In a cause,
   * that is the top-level structural envelope keys (`name`/`message`/`stack`/
   * `code`/`category`/`retryable`). The top-level `cause` and `details` are
   * links, not envelope leaves. A primitive under them is data. The `cause`
   * slot keeps only a serializer marker or an absent cause. Any other
   * top-level field (e.g. one a
   * subclass adds via `buildOwnLogFields`) is data: its leaves are masked unless
   * allow-listed. The foreign fields of a cause are data: anything outside
   * that fixed set, and everything nested beneath them. So a plain object
   * that only *looks* like a structured error cannot smuggle siblings
   * through. It also cannot smuggle envelope-named keys buried in foreign
   * subtrees. An envelope key holds a primitive. A **container** under an
   * envelope name (`stack: {…}`, `code: {…}`) is data, at the root and inside
   * a cause. So its leaves are masked, whatever their names are. The policy
   * is sticky, and the last redactor wins. A redaction floor of a catalog
   * error stays: the log applies it after this policy. It also holds when
   * another error of the same realm logs this one as its `cause` (see
   * {@link toLogObject}).
   *
   * ⚠️ Scope: rewrites the **log object** only. The technical `message` is part
   * of the kept structural envelope. So `toString` and `err.stack` carry it
   * unchanged, unless a redaction floor denies `"message"`: then `toString`
   * masks it. To mask the message itself, see {@link redact}.
   * `console.log(err)` prints the error itself, not the log object, so it
   * shows every own field with its raw value, `details` among them.
   *
   * @param keys - Data leaf keys allowed to survive in the log. A name matches
   *   only a key with the same case: `userId` does not keep `UserId`.
   * @param options - `mask` defaults to `"[REDACTED]"`. The log copies the
   *   result of a function mask as log data.
   */
  public redactAllow(keys: string[], options?: { mask?: RedactMask }): this {
    const mask = options?.mask ?? "[REDACTED]";
    this.#messageMask = undefined;
    this.#redactor = BaseError.#allowListRedactor(keys, mask);
    this.#customPolicy = false;
    return this;
  }

  static #applyMask(mask: RedactMask, value: unknown, key: string): unknown {
    return typeof mask === "function" ? mask(value, key) : mask;
  }

  /**
   * The mask as one walk applies it. A function mask is consumer code and can
   * return any value. So each result passes through the log-data copier, and
   * an outer policy meets plain data only. One copy context per walk bounds
   * the results of all its mask calls together.
   */
  static #maskApplier(
    mask: RedactMask,
  ): (value: unknown, key: string) => unknown {
    if (typeof mask === "string") return () => mask;
    const context = BaseError.#newLogContext();
    return (value, key) => serializeLogData(mask(value, key), context);
  }

  /**
   * Sets a trusted, synchronous transform of the complete log record.
   * Sticky; the last policy wins, replacing any earlier built-in policy.
   * A redaction floor of a catalog error stays.
   * The callback can mutate its input or return another record.
   * When this error is logged, successful output is not validated, copied, or
   * implicitly redacted again. The consumer owns its shape, JSON safety, and
   * sensitive content. One exception: on an error with a redaction floor, the
   * log copies the output with the log-data copier, and the floor walks the
   * copy. When this error is the cause of another error, the log copies the
   * output with the log-data copier. The policy of the enclosing error then
   * walks that copy.
   * A synchronous throw returns the pre-call diagnostic fields without payload.
   * The input holds copies only, so a mutation cannot reach an error.
   * Public logging calls inside the callback start independent builds.
   * The consumer must bound those calls and terminate the callback.
   *
   * ⚠️ Scope: applies to the **log object** only. The library cannot map a
   * custom redactor onto the one-line {@link toString} render. So `toString`
   * and `err.stack` keep the raw technical message. This holds even when the
   * redactor scrubs the message from the log. Only a redaction floor that
   * denies `"message"` masks it in `toString`. `console.log(err)` prints the
   * error itself, not the log object, so it shows every own field with its raw
   * value.
   * Changing the log's `message` does not automatically scrub its `stack`.
   */
  public redactWith(
    redactor: (log: Record<string, unknown>) => Record<string, unknown>,
  ): this {
    this.#messageMask = undefined;
    this.#redactor = BaseError.#guardRedactor(redactor);
    this.#customPolicy = true;
    return this;
  }

  /** The library owns the envelope; each foreign field is read independently. */
  #baseLogObject(context: LogBuildContext): Record<string, unknown> {
    const json: Record<string, unknown> = {};
    const name = readProperty(this, "name");
    const message = readProperty(this, "message");
    // Both time keys come from one read, so they state one instant.
    const timestamp = readProperty(this, "timestamp");
    const envelope: ReadonlyArray<readonly [string, unknown]> = [
      ["name", name],
      ["message", message],
      ["timestamp", timestamp],
      ["timestampIso", toTimestampIso(timestamp)],
    ];
    for (const [key, read] of envelope) {
      const value = BaseError.#serializeEnvelopeField(read, context);
      if (value !== undefined) json[key] = value;
    }
    const stack = BaseError.#serializeStack(
      readStack(this, name, message),
      { name, message },
      json,
      context,
    );
    if (stack !== undefined) json.stack = stack;
    // The cause and the members get a walk each, so a node in both stays in
    // full in the members, where fromJSON rebuilds it.
    json.cause = BaseError.#serializeCause(
      readProperty(this, "cause"),
      rootCauseWalk(this),
      0,
      context,
    );

    // A subclass that aggregates failures carries them in `errors`, the field
    // a native `AggregateError` uses. Read by shape, so any such subclass gets
    // the same bounded, cycle-safe serialization as an aggregate cause.
    const aggregate = readMembers(this, MAX_AGGREGATE_MEMBERS);
    if (aggregate !== undefined && aggregate.total > 0) {
      json.errors = BaseError.#serializeAggregate(
        aggregate,
        rootCauseWalk(this),
        0,
        context,
      );
    }

    // Read structured fields by shape, as the cause serializer does. They
    // belong to the envelope, so an own-fields override cannot replace them.
    for (const key of ["code", "category", "retryable"]) {
      const value = BaseError.#serializeEnvelopeField(
        readProperty(this, key),
        context,
      );
      if (value !== undefined) json[key] = value;
    }
    // The root writes its diagnosis and its cause links before its data, so
    // oversized details cannot cut the chain that explains the failure.
    const details = serializeLogData(readProperty(this, "details"), context);
    if (details !== undefined) json.details = details;

    return json;
  }

  /**
   * Serialises the error for logs. Includes technical message, stack and cause,
   * with the instance redactor applied (see {@link redact} / {@link redactWith}).
   *
   * A cause can be a BaseError of the same realm with its own sticky policy.
   * That policy masks the cause first, over its node and everything beneath
   * it. The redactor of this error walks the result afterwards. This holds
   * for a nested cause and for an aggregate member alike. A cause from
   * another realm (a worker boundary, a second copy of the package) carries
   * no reachable policy. A Proxy around a BaseError carries none either. The
   * log writes both like a foreign error.
   *
   * The log writes an error that two branches share at its first position
   * only, and a cause policy covers the positions beneath its own error. If
   * the first position sits in a branch without a policy, the shared error
   * appears there unmasked. To mask a value at every position, give the
   * policy to the error that carries the value, or to the root.
   *
   * During data serialization, nested errors keep a primitive diagnostic
   * envelope and their sticky policy, without restarting hooks or traversal.
   * During own-fields processing, explicit nested calls skip own-fields hooks
   * across instances while retaining envelopes, causes, and redaction.
   *
   * ⚠️ This is a **log** serialization: it carries the technical message, stack,
   * cause chain and full `details`. **Never return it to a client.** Anything that
   * auto-serializes the error (`JSON.stringify`, `res.json(err)`, `Response.json`,
   * `return err`) reaches {@link toJSON}, which is an alias of this method, and
   * leaks the same payload. For client-safe output use the `public-error`
   * subpath (`@shirudo/base-error/public-error`, `project`), which projects only
   * an allow-listed, message-free public view.
   */
  public toLogObject(): Record<string, unknown> {
    return this.#ownLogObject();
  }

  #ownLogObject(): Record<string, unknown> {
    const context = BaseError.#newLogContext();
    const raw = this.#baseLogObject(context);
    Object.assign(raw, BaseError.#nodeOwnFields(this, context));
    return this.#policyRecord(raw, context, "root");
  }

  /**
   * The log object of `error` through `toLogObject`, which an override or an
   * own property can replace. If that call throws, for example because the
   * own property is no function, the triage record takes its place, as for a
   * custom policy that throws. A full log object would be fail-open: the
   * override can be the step that scrubs a field.
   */
  static #dispatchedLogObject(
    error: BaseError<string>,
  ): Record<string, unknown> {
    try {
      return error.toLogObject();
    } catch {
      return BaseError.#triageRecord(
        error.#ownLogObject(),
        error.#floor?.denied,
      );
    }
  }

  /**
   * The policies of this error over one of its own records. Under a floor,
   * the result is the floor output or the triage record, so always a record.
   */
  #policyRecord(
    record: Record<string, unknown>,
    context: LogBuildContext,
    region: LogRegion,
  ): Record<string, unknown> {
    return BaseError.#applyPolicies(this, record, context, region, 0) as Record<
      string,
      unknown
    >;
  }

  /**
   * The per-instance policy of `error`, then its floor. The output of a
   * custom policy is consumer data. So the copier turns it into plain log
   * data before the floor walks it, and at a cause position also before the
   * policy of an outer error walks it. At the root, the copy has a budget of
   * its own, because the raw build has spent the budget of `context`.
   * Under a floor, a copy that is no record keeps only the triage fields,
   * which the function reads before the custom policy runs. At a cause
   * position, a marker of the serializer passes as it is.
   */
  static #applyPolicies(
    error: BaseError<string>,
    node: Record<string, unknown>,
    context: LogBuildContext,
    region: LogRegion,
    spine: number,
  ): unknown {
    const floor = error.#floor;
    if (floor === undefined) {
      const own = error.#redactor ? error.#redactor(node) : node;
      return error.#customPolicy && region === "cause"
        ? serializeLogData(own, context, region, spine)
        : own;
    }
    if (!error.#customPolicy) {
      return floor.redactor(error.#redactor ? error.#redactor(node) : node);
    }
    const triage = BaseError.#triageRecord(node, floor.denied);
    const own = error.#redactor ? error.#redactor(node) : node;
    const plain = serializeLogData(
      own,
      region === "root" ? BaseError.#newLogContext() : context,
      region,
      spine,
    );
    if (BaseError.#isLogRecord(plain)) return floor.redactor(plain);
    if (region === "cause" && isCauseSpineMarker(plain)) return plain;
    triage.message = isCauseSpineMarker(plain)
      ? plain
      : LOG_REDACTION_FAILED_MARKER;
    return triage;
  }

  static #isLogRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  static #newLogContext(): LogBuildContext {
    const context = createLogBuildContext((value) =>
      BaseError.#sameRealm(value)
        ? () => value.#dataErrorEnvelope(context)
        : undefined,
    );
    return context;
  }

  // A static block is the one way for a function outside the class to reach
  // its private members. The empty walk holds no root, so the value itself
  // is the first node of the walk.
  static {
    writeLogObjectOf = (value) =>
      BaseError.#sameRealm(value)
        ? BaseError.#dispatchedLogObject(value)
        : BaseError.#serializeCause(
            value,
            { seen: new Set(), path: new Set() },
            0,
            BaseError.#newLogContext(),
          );
    buildRedactionFloor = (policy) => {
      const mask = policy.mask ?? "[REDACTED]";
      const denied = policy.mode === "deny" ? new Set(policy.keys) : undefined;
      return Object.freeze({
        redactor:
          policy.mode === "deny"
            ? BaseError.#denyListRedactor(policy.keys, mask)
            : BaseError.#allowListRedactor(policy.keys, mask),
        denied,
        messageMask: denied?.has("message") ? mask : undefined,
      });
    };
    installRedactionFloor = (error, floor) => {
      error.#floor = floor;
    };
  }

  /**
   * Nested data errors retain diagnostics without invoking hooks or links.
   * The view writes no `stack`: header masking covers the cause spine only,
   * so a stack in data would carry a denied `name` or `message`.
   */
  #dataErrorEnvelope(context: LogBuildContext): Record<string, unknown> {
    const log: Record<string, unknown> = {};
    for (const key of [...BaseError.#SAFE_TRIAGE_KEYS, "message"]) {
      // The ISO form derives from the timestamp that this envelope holds.
      const value =
        key === "timestampIso"
          ? toTimestampIso(log.timestamp)
          : readProperty(this, key);
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      )
        log[key] = value;
    }
    return this.#policyRecord(log, context, "data");
  }

  /**
   * The fields this error contributes to its own log object, beyond the
   * envelope this class writes. Override this to add fields; return a fresh
   * record and nothing else.
   * Use `OwnLogFields` as the override's return type to check data fields.
   * The base signature accepts unknown values for compatibility and runtime guards.
   * The hook must finish synchronously; its work is not bounded by the serializer.
   *
   * Fields added here survive at every depth of a cause chain. The library
   * builds the fixed envelope independently of this contribution.
   *
   * The contract, because the caller is a logging path that must not throw
   * and must stay bounded:
   *
   * - it takes no arguments, so an error describes itself the same way
   *   wherever it sits in a chain;
   * - it must not walk a cause chain and must not log another error;
   * - while the hook and its returned fields are processed, nested public
   *   log calls skip own-fields hooks on all instances from this package;
   * - every key that carries a name this library writes is dropped rather
   *   than obeyed;
   * - a node carries at most 100 of these fields, and
   *   the reader stops there;
   * - a throw, or a return that is not a record, costs these fields and never
   *   the node. A getter that throws leaves an unserializable-value marker;
   * - every value is copied as data,
   *   so the log shares no reference with the error.
   *
   * That copy follows JSON value conversions. A `Date` becomes its ISO string, a `Map`
   * becomes `{}`, and a bigint becomes its decimal string.
   *
   * Rejected keys and values are omitted. Exhausting the shared log budget
   * replaces a field with the log-size marker, which remains data under redaction.
   *
   * Everything returned here is logged wherever this error is logged. Treat it
   * as the place to put identifiers, not payloads.
   */
  protected buildOwnLogFields(): Record<string, unknown> {
    return {};
  }

  /** Private brands reject foreign instances and proxies without walking prototypes. */
  static #sameRealm(value: unknown): value is BaseError<string> {
    if (typeof value !== "object" || value === null) return false;
    // eslint-disable-next-line no-restricted-syntax -- Private brands invoke no foreign reads or Proxy traps.
    return #redactor in value;
  }

  static #ownFieldsActive = false;

  /**
   * The own fields that a node carries: the record of the hook, without the
   * library's own key names. This reader copies each value as data and cuts
   * the record at the width cap. One reader for the root and for a cause, so
   * both positions carry the same fields under the same rules.
   */
  static #nodeOwnFields(
    value: unknown,
    context: LogBuildContext,
  ): Record<string, unknown> {
    if (BaseError.#ownFieldsActive || !BaseError.#sameRealm(value)) {
      return {};
    }
    // Null-prototype target, so an own `__proto__` from a hook is copied as
    // ordinary data instead of routing through a prototype setter. Matches
    // the clone target of the redaction walker.
    const out = Object.create(null) as Record<string, unknown>;
    BaseError.#ownFieldsActive = true;
    try {
      // The record is foreign data, not only the call that produced it. A
      // getter on it, a Proxy trap on it, and a read of its keys or its
      // prototype can throw. All of that stays inside this one try, so a
      // hostile record costs these fields and never the node.
      const fields: unknown = value.buildOwnLogFields();
      if (
        typeof fields !== "object" ||
        fields === null ||
        Array.isArray(fields)
      ) {
        return {};
      }
      const record = fields as Record<string, unknown>;
      let taken = 0;
      for (const key of readOwnEnumerableKeys(
        record,
        MAX_OWN_LOG_FIELDS_READ,
        context.budget,
      )) {
        if (taken >= MAX_OWN_LOG_FIELDS) break;
        if (RESERVED_NODE_KEYS.has(key)) continue;
        const read = readPropertyResult(record, key);
        const item = read.readable ? read.value : UNSERIALIZABLE_VALUE_MARKER;
        // Own fields describe the node. Error relationships belong in cause.
        // Nested data errors use a shallow diagnostic view in serializeLogData.
        if (BaseError.#sameRealm(item) || isNativeError(item)) {
          continue;
        }
        const data = serializeLogData(item, context);
        if (data === undefined) continue;
        out[key] = data;
        taken++;
      }
    } catch {
      // A throw mid-enumeration keeps whatever was already collected.
    } finally {
      BaseError.#ownFieldsActive = false;
    }
    return out;
  }

  /**
   * Captures permitted diagnostic fields before consumer code can corrupt them.
   * Recovery stays bound to this policy if its callback installs another one.
   * A synchronous throw drops payload, stack, and links from this node.
   * Successful custom output remains consumer-controlled.
   */
  static #guardRedactor(
    redactor: (log: Record<string, unknown>) => Record<string, unknown>,
    denied?: ReadonlySet<string>,
  ): (raw: Record<string, unknown>) => Record<string, unknown> {
    return (raw) => {
      const safe = BaseError.#triageRecord(raw, denied);
      try {
        return redactor(raw);
      } catch {
        return safe;
      }
    };
  }

  /**
   * The own, correctly typed triage fields of `raw`, without the keys of a
   * deny-list, and the redaction-failure marker as the message.
   */
  static #triageRecord(
    raw: Record<string, unknown>,
    denied: ReadonlySet<string> | undefined,
  ): Record<string, unknown> {
    const safe: Record<string, unknown> = {
      message: LOG_REDACTION_FAILED_MARKER,
    };
    for (const key of BaseError.#SAFE_TRIAGE_KEYS) {
      if (denied?.has(key)) continue;
      const value = readOwnProperty(raw, key);
      const type =
        key === "retryable"
          ? "boolean"
          : key === "timestamp"
            ? "number"
            : "string";
      if (
        typeof value !== type &&
        !(key === "code" && typeof value === "number")
      )
        continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      safe[key] = value;
    }
    return safe;
  }

  /**
   * Structural fields eligible for redaction recovery unless explicitly denied.
   * Consumers must keep undenied original values free of secrets.
   */
  static readonly #SAFE_TRIAGE_KEYS = [
    "name",
    "code",
    "category",
    "retryable",
    "timestamp",
    "timestampIso",
  ] as const;

  /**
   * JSON serialization for logging-oriented consumers. Alias of
   * {@link toLogObject}. It returns the same **log** shape: technical message,
   * stack, cause chain and full `details`. If `toLogObject` throws, `toJSON`
   * returns the triage record (`name`, `code`, `category`, `retryable`, the
   * timestamps, and `[log redaction failed]` as the message), so
   * `JSON.stringify(err)` does not throw.
   *
   * ⚠️ `JSON.stringify(err)`, `res.json(err)`, `Response.json(err)` and
   * `return err` all route through `toJSON`. So an error sent down any of those
   * paths leaks the full technical payload to the client. **Never serialize an
   * error straight into a response.** Produce a client payload through the
   * `public-error` subpath (`project` / `toProblem`) instead. This shape is also
   * the input that `StructuredError.fromJSON` reconstructs, which is why it
   * intentionally retains the stack and cause chain.
   */
  public toJSON(): Record<string, unknown> {
    return BaseError.#dispatchedLogObject(this);
  }

  /**
   * Readable one-liner plus the nested cause chain. For a chain of error
   * objects, the render has exactly the same bounds as the log object. It
   * renders the same cause nodes, and past the cap the chain ends with the
   * same depth marker. A chain of plain-object causes ends at the same hop
   * with the same marker, and the log object also carries their data
   * fields. A deny-list
   * on `"message"` of an instance or of a redaction floor (see
   * {@link redact}) masks the message of its error and of every node below
   * it, in the order of the log object: the policy of the node first, the
   * outermost policy last. Other redaction shapes rewrite only the log
   * object. The render writes at most
   * 100,000 lines, and the next line is the size marker of the log object.
   */
  public override toString(): string {
    return renderCauseChain(this, (node) =>
      node instanceof BaseError
        ? {
            messageFilter: node.#messageFilter(),
            line: (renderMessage) =>
              `[${renderValue(node.name, "Error")}] ${renderMessage(node.message)}`,
          }
        : undefined,
    );
  }

  // ----------------------------------------------------------------
  // Internal helpers
  // ----------------------------------------------------------------

  /**
   * What the policies of this error do to a message in {@link toString}: the
   * deny-list of the instance, then the deny-list of the floor, each only if
   * it covers `"message"`. `undefined` without either.
   */
  #messageFilter(): MessageFilter | undefined {
    const instanceMask = this.#messageMask;
    const floorMask = this.#floor?.messageMask;
    if (instanceMask === undefined && floorMask === undefined) return undefined;
    return (message) => {
      let value = message;
      if (instanceMask !== undefined) {
        value = BaseError.#applyMask(instanceMask, value, "message");
      }
      if (floorMask !== undefined) {
        value = BaseError.#applyMask(floorMask, value, "message");
      }
      return value;
    };
  }

  /**
   * Sets the cause property as non-enumerable (like native Error.cause).
   *
   * Uses Object.defineProperty instead of native `new Error(msg, { cause })`
   * for universal compatibility. This approach works across all runtimes
   * (Node.js 14+, Deno, Cloudflare Workers, browsers) without version detection,
   * since Object.defineProperty is ES5 and universally supported.
   */
  #setCause(cause: unknown): void {
    try {
      Object.defineProperty(this, "cause", {
        value: cause,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    } catch {
      // Fallback for environments where defineProperty fails
      const ownProperties = this as unknown as Record<string, unknown>;
      ownProperties.cause = cause;
    }
  }

  /**
   * Intelligently serializes the cause for JSON output.
   * Preserves stack traces, StructuredError fields, and nested data. The
   * serializer copies every field that it takes off a native error as data
   * (see serializeLogData). So the log object shares no reference with the
   * cause. The consumer's `JSON.stringify` also never meets a bigint or a
   * cycle that the cause carried. It uses a cause walk (see {@link CauseWalk})
   * to mark cycles and shared nodes. A depth bound caps an acyclic but very
   * deep chain. `depth` is the cause hop of the node that holds `cause`: 0
   * for the cause and the members of the logged error.
   *
   * Total per node: each foreign read is guarded. A value that still defeats
   * serialization (a Proxy whose traps throw) becomes a marker. So one hostile
   * node costs its own entry in the log and nothing else.
   *
   * A node can be a BaseError of this realm with a sticky redaction policy.
   * Then that policy masks the node, subtree included, before the serializer
   * returns it, and a redaction floor masks it after that. A throwing policy
   * collapses that node to the triage envelope and nothing above it.
   */
  static #serializeCause(
    cause: unknown,
    walk: CauseWalk,
    depth: number,
    context: LogBuildContext,
  ): unknown {
    try {
      return BaseError.#serializeCauseNode(cause, walk, depth, context);
    } catch {
      return UNSERIALIZABLE_CAUSE_MARKER;
    }
  }

  static #serializeCauseNode(
    cause: unknown,
    walk: CauseWalk,
    depth: number,
    context: LogBuildContext,
  ): unknown {
    if (cause === undefined || cause === null) {
      return cause;
    }

    if (context.budget.nodes >= context.budget.limit) {
      return MAX_LOG_SIZE_MARKER;
    }

    context.budget.nodes++;

    if (depth >= MAX_CAUSE_DEPTH) {
      return MAX_CAUSE_DEPTH_MARKER;
    }

    if (isNativeError(cause)) {
      if (walk.path.has(cause)) {
        return CIRCULAR_CAUSE_CHAIN_MARKER;
      }
      if (walk.seen.has(cause)) {
        return SHARED_CAUSE_MARKER;
      }
      walk.seen.add(cause);
      walk.path.add(cause);
      try {
        return BaseError.#serializeErrorNode(cause, walk, depth, context);
      } finally {
        walk.path.delete(cause);
      }
    }

    // A cause that is not an error is data.
    return serializeLogData(cause, context, "cause", depth);
  }

  /**
   * Writes one error node that the walk reaches for the first time. The node
   * holds its envelope, its structured fields, its own fields, its members
   * and its cause. Its own sticky policy masks the node last.
   */
  static #serializeErrorNode(
    cause: Error,
    walk: CauseWalk,
    depth: number,
    context: LogBuildContext,
  ): unknown {
    // Every field is a foreign read: a cause is whatever the caller threw.
    // This code runs in a catch path, so a throwing getter reads as absent.
    // Every value is copied as data (see serializeLogData). The log object
    // must not share a reference with the cause. The consumer's
    // JSON.stringify must not meet a bigint or a cycle that the cause carried.
    const name = readProperty(cause, "name");
    const message = readProperty(cause, "message");
    const serialized: Record<string, unknown> = {
      name: BaseError.#serializeEnvelopeField(name, context),
      message: BaseError.#serializeEnvelopeField(message, context),
    };
    serialized.stack = BaseError.#serializeStack(
      readStack(cause, name, message),
      { name, message },
      serialized,
      context,
    );

    // Preserve StructuredError fields if present (duck-typing). This is the
    // only route for a foreign cause. A plain `Error` that carries these
    // fields, a cross-realm instance and a Proxy have no reachable hook to ask.
    for (const key of ["code", "category", "retryable", "details"]) {
      const value =
        key === "details"
          ? serializeLogData(readProperty(cause, key), context)
          : BaseError.#serializeEnvelopeField(
              readProperty(cause, key),
              context,
            );
      if (value !== undefined) serialized[key] = value;
    }

    // A cause of this realm says what it is, through the one hook a fixed
    // roster cannot replace. The library's own key names win, so a hook
    // cannot forge an envelope field or a bounded link. Every value is
    // copied as data, like the rest of the node.
    Object.assign(serialized, BaseError.#nodeOwnFields(cause, context));

    // An aggregate's members (`AggregateError.errors`, and any error-like
    // value with the same shape) are own but **non-enumerable** on every
    // supported runtime. So `JSON.stringify` and `Object.entries` drop them
    // exactly like `message`/`stack`. Read explicitly, by shape rather than
    // by `instanceof AggregateError`, so cross-realm and custom fan-out
    // errors serialize too. Without this the branch failures that produced
    // the error never reach the log at all.
    const aggregate = readMembers(cause, MAX_AGGREGATE_MEMBERS);
    if (aggregate !== undefined && aggregate.total > 0) {
      serialized.errors = BaseError.#serializeAggregate(
        aggregate,
        walk,
        depth + 1,
        context,
      );
    }

    // Recursively serialize nested causes
    const nested = readProperty(cause, "cause");
    if (nested !== undefined) {
      serialized.cause = BaseError.#serializeCause(
        nested,
        walk,
        depth + 1,
        context,
      );
    }

    // The cause's own sticky policies run last, over the node and the subtree
    // serialized above it. So they cover the descendants of the cause exactly
    // as they do when the cause logs itself. Bottom-up by construction: every
    // deeper node applied its own policies first. The enclosing error's
    // redactor walks the result afterwards.
    return BaseError.#sameRealm(cause)
      ? BaseError.#applyPolicies(cause, serialized, context, "cause", depth)
      : serialized;
  }

  /**
   * The stack of a node, with the header of the name and the message that the
   * node writes (see `capLogStack`). A stack that is no string is copied as
   * an envelope field.
   */
  static #serializeStack(
    stack: unknown,
    header: { readonly name: unknown; readonly message: unknown },
    node: Record<string, unknown>,
    context: LogBuildContext,
  ): unknown {
    return typeof stack === "string"
      ? capLogStack(
          stack,
          header,
          { name: node.name, message: node.message },
          context,
        )
      : BaseError.#serializeEnvelopeField(stack, context);
  }

  /** The fixed envelope must never turn a scalar decision into a size marker. */
  static #serializeEnvelopeField(
    value: unknown,
    context: LogBuildContext,
  ): unknown {
    if (context.budget.nodes >= context.budget.limit) {
      if (typeof value === "number") return normalizeLogNumber(value);
      if (typeof value === "string") return capLogString(value, context);
      if (value === null || typeof value === "boolean") return value;
      // An exhausted envelope omits other values instead of forging a scalar.
      return undefined;
    }
    return serializeLogData(value, context);
  }

  /**
   * Serializes an aggregate's members. The reader already capped them at
   * {@link MAX_AGGREGATE_MEMBERS}; the count it reports marks the
   * remainder. Members share the enclosing cause walk. So the serializer
   * writes an error that more than one branch reaches at its first
   * occurrence, and marks it as shared afterwards. A self-referencing
   * aggregate ends in the circular marker. `depth` is the cause hop of the
   * aggregate that holds the members.
   */
  static #serializeAggregate(
    aggregate: AggregateMembers,
    walk: CauseWalk,
    depth: number,
    context: LogBuildContext,
  ): unknown[] {
    const serialized: unknown[] = [];
    for (const error of aggregate.members) {
      if (context.budget.nodes >= context.budget.limit) {
        serialized.push(MAX_LOG_SIZE_MARKER);
        return serialized;
      }
      serialized.push(BaseError.#serializeCause(error, walk, depth, context));
    }

    const dropped = aggregate.total - serialized.length;
    if (dropped > 0) {
      serialized.push(moreAggregatedErrorsMarker(dropped));
    }
    return serialized;
  }

  /**
   * Captures the stack now but defers symbolization and formatting to the
   * first read. V8 formats stacks lazily (via `Error.prepareStackTrace`), only
   * when code reads `stack`. A read in the constructor would force that work
   * for every error, including errors that are caught and never logged. So
   * the raw capture lands on a side holder, and `this.stack` becomes a
   * memoizing accessor. The first get symbolizes, formats, and replaces
   * itself with a plain writable data property. A set before the first get
   * (a rehydrated or user-assigned stack) wins unformatted.
   *
   * This capture duplicates the one `super()` already performed, and that is
   * deliberate: both remedies measure or behave worse. If `super()` runs with
   * `Error.stackTraceLimit = 0` to suppress the first capture, V8 deopts its
   * capture fast path process-wide. A measurement on Node 24 showed
   * construction 4x slower, and plain `new Error` slower for the rest of the
   * process. And the frames that `super()` captured cannot replace the
   * frames of the holder. On V8 11 (for example Chromium 110 to 119), a read
   * of their descriptor materializes them eagerly. On V8 12+, they lack the
   * constructor trimming that `captureStackTrace` gives the holder. The unread
   * first capture costs ~1 microsecond. The `delete` of the own `stack` in
   * this method discards it unformatted.
   */
  #installLazyStack(stackStart: StackStart | undefined): void {
    // Cast Error to our local interface for type-safe access.
    const V8Error = Error as V8ErrorConstructor;

    // A read of the raw stack runs `Error.prepareStackTrace`, which can throw
    // or return a value that is no string.
    let readRawStack: (() => unknown) | undefined;
    let internalFrameCount = 0;
    if (typeof V8Error.captureStackTrace === "function") {
      // V8: capture onto a plain holder, not `this`, so the engine-lazy stack
      // stays unformatted until our getter reads it. The holder's own header
      // is discarded by #formatStack, which writes `name: message`.
      const holder: { stack?: string } = {};
      try {
        V8Error.captureStackTrace(
          holder,
          stackStart ?? this.#classStackStart(),
        );
        readRawStack = () => readProperty(holder, "stack");
      } catch {
        // JavaScriptCore formats in captureStackTrace and runs
        // `Error.prepareStackTrace` there, so a throwing hook would escape the
        // constructor. The capture below reads the stack through a guard.
      }
    }
    if (readRawStack === undefined) {
      // An engine without captureStackTrace, or after a capture that threw,
      // builds the stack string at throw; only the formatting is deferrable.
      let tempStack: unknown;
      try {
        throw new Error();
      } catch (e) {
        tempStack = readProperty(e, "stack");
      }
      readRawStack = () => tempStack;
      // This method and the constructor of `BaseError`.
      internalFrameCount = 2;
    }

    // A frozen or sealed error cannot take the memoized data property, so the
    // accessor keeps the value itself. A read of `stack` runs in catch paths
    // and must not throw.
    let kept: { readonly value: string | undefined } | undefined;
    const install = (value: string | undefined): void => {
      try {
        Object.defineProperty(this, "stack", {
          value,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      } catch {
        kept = { value };
      }
    };
    // The code removes the engine-managed `stack` that `super()` captured,
    // and does not redefine over it. On V8 11 (for example Chromium 110 to
    // 119), a redefinition materializes the held stack first. That calls
    // `Error.prepareStackTrace` eagerly for frames that nobody reads.
    // `delete` discards them without formatting on V8; V8 12+ (`stack` as a
    // plain accessor pair) needs neither. JavaScriptCore formats the held
    // stack on any touch of the property, so a throwing hook blocks the
    // replacement there, and the replacement runs again without the hook.
    const replaceStack = (): void => {
      const ownStack = this as { stack?: string };
      delete ownStack.stack;
      Object.defineProperty(this, "stack", {
        configurable: true,
        enumerable: false,
        get: (): string | undefined => {
          if (kept !== undefined) return kept.value;
          const formatted = this.#formatStack(
            readRawStack(),
            internalFrameCount,
          );
          install(formatted);
          return formatted;
        },
        set: install,
      });
    };
    try {
      replaceStack();
    } catch {
      runWithoutPrepareStackTrace(replaceStack);
    }
  }

  /**
   * The start of the capture for an error without a factory.
   * `Error.captureStackTrace` leaves out every frame when its start is not on
   * the stack. `Reflect.construct` can name a class whose constructor never
   * runs, and `prototype.constructor` can name any function. In these cases the
   * stack starts below the `BaseError` constructor, because a frame too many
   * costs less than no frame.
   */
  #classStackStart(): StackStart {
    const ownClass: { prototype?: unknown } | null | undefined =
      this.constructor;
    const classOnStack =
      this instanceof BaseError &&
      ownClass?.prototype === Object.getPrototypeOf(this);
    return (classOnStack
      ? this.constructor
      : BaseError) as unknown as StackStart;
  }

  /**
   * Writes the header `name: message` and removes the internal frames at the
   * top of the stack. It removes by position, because a frame of the consumer
   * can hold the same text as an internal frame, for example
   * `new BaseErrorMapper`.
   */
  #formatStack(stack: unknown, internalFrameCount: number): string | undefined {
    if (typeof stack !== "string" || !stack) {
      return undefined;
    }

    const lines = stack.split("\n");

    // A custom `Error.prepareStackTrace` can write no header, and neither does
    // the `fn@file` format. The capture has no message, so the raw header has
    // one of these forms. Any other first line stays, because a line too many
    // costs less than a lost frame.
    const firstFrame = /^(?:Error|\[object Object\]|undefined)(?::\s|:?$)/.test(
      lines[0] ?? "",
    )
      ? 1
      : 0;

    const name = renderValue(readProperty(this, "name") ?? "Error", "Error");
    const message = renderValue(readProperty(this, "message") ?? "", "");

    return [
      `${name}: ${message}`,
      ...lines
        .slice(firstFrame + internalFrameCount)
        .filter((line) => line !== ""),
    ].join("\n");
  }
}

/**
 * The log form of any value, for a logger that receives a thrown value.
 *
 * A `BaseError` of this realm returns its {@link BaseError.toLogObject},
 * with its redaction policy. If that call throws, for example because an own
 * property `toLogObject` is no function, the function returns the triage
 * record of the error, with `[log redaction failed]` as the message. Any
 * other error returns the node that the log object of a `BaseError` holds
 * for it as a cause. That node holds the name, message and stack of the
 * error, its structured fields, its members and its cause chain. A
 * `BaseError` in that chain keeps its policy. Any other value returns as a
 * copy of log data.
 *
 * Whatever a foreign value holds, the function does not throw, and its work
 * stays bounded. It writes a foreign error from its fields, so a
 * `toLogObject` or `toJSON` on that error does not run. As a result, a
 * `BaseError` from another realm (a worker, a second copy of this package)
 * or behind a Proxy carries no reachable policy. The function writes it like
 * a foreign error.
 *
 * ⚠️ This is a **log** serialization, like {@link BaseError.toLogObject}.
 * **Never return it to a client.**
 */
export function logObjectOf(value: unknown): unknown {
  return writeLogObjectOf(value);
}

/**
 * Prepares a built-in policy as a redaction floor (proposal 0021).
 * `defineErrors` calls this once per definition that declares `redaction`.
 * No entry point exports it.
 */
export function createRedactionFloor(
  policy: BuiltInRedactionPolicy,
): RedactionFloor {
  return buildRedactionFloor(policy);
}

/**
 * Installs the redaction floor of `error`. The log applies the floor after
 * every per-instance policy. `defineErrors` calls this for each error of a
 * definition that declares `redaction`. No entry point exports it.
 */
export function setRedactionFloor(
  error: BaseError<string>,
  floor: RedactionFloor,
): void {
  installRedactionFloor(error, floor);
}

/**
 * Sets the function whose caller starts the stack of the next error, or clears
 * it. Call `new` directly after this, and clear it in a `finally`. No entry
 * point exports it.
 */
/**
 * Runs `run` with `Error.prepareStackTrace` unset and sets the hook back
 * afterwards. It assigns the hook as a consumer does: Bun tracks the hook
 * through assignment, and `Object.defineProperty` cuts that link. If the hook
 * cannot be unset, or `run` fails again, the error keeps the stack of the
 * engine, because a constructor that throws replaces the original error in a
 * `catch` block.
 */
function runWithoutPrepareStackTrace(run: () => void): void {
  const errorConstructor: { prepareStackTrace?: unknown } = Error;
  let hook: unknown;
  try {
    hook = errorConstructor.prepareStackTrace;
    errorConstructor.prepareStackTrace = undefined;
  } catch {
    return;
  }
  try {
    run();
  } catch {
    // The error keeps the stack of the engine.
  } finally {
    try {
      errorConstructor.prepareStackTrace = hook;
    } catch {
      // A setter that accepted the unset and then throws is consumer code
      // that the constructor cannot repair.
    }
  }
}

export function setNextStackStart(start: StackStart | undefined): void {
  nextStackStart = start;
}

/**
 * Creates an error whose stack starts at the caller of `factory`. The
 * constructor trims only the frames of the class, so the frame of a function
 * that creates the error stays on top otherwise. On an engine without
 * `Error.captureStackTrace`, that frame stays. `factory` must stay on the
 * stack, so do not call this in tail position: see {@link setNextStackStart}.
 * No entry point exports it.
 */
export function constructAtCallerOf<Fields, E>(
  factory: StackStart,
  ErrorClass: new (fields: Fields) => E,
  fields: Fields,
): E {
  nextStackStart = factory;
  try {
    return new ErrorClass(fields);
  } finally {
    // A stack overflow can stop the constructor before it reads the start. The
    // next error would then capture below a function that is not on its stack,
    // and the engine leaves out every frame.
    nextStackStart = undefined;
  }
}
