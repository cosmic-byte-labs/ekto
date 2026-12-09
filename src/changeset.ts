/**
 * Changesets: filter, cast, validate and track changes to a record before it
 * is written. Modelled on `Ecto.Changeset`.
 *
 * `cast`, `change` and `schemaless` start a changeset; everything after that
 * is a method on it. A method that changes the changeset returns a new one
 * (nothing is mutated), so the steps chain:
 *
 * ```ts
 * const cs = cast(User.new(), params, ["email", "age"])
 *   .validateRequired(["email"])
 *   .validateNumber("age", { greaterThanOrEqualTo: 0 })
 *   .uniqueConstraint("email");
 *
 * cs.valid; // false
 * cs.traverseErrors(); // { email: ["can't be blank"] }
 * ```
 *
 * A step of your own is a function from a changeset to a changeset. `pipe`
 * calls it in the chain, where it reads top to bottom with the others:
 *
 * ```ts
 * function requireContact<D extends { email: unknown; phone: unknown }>(
 *   cs: Changeset<D>,
 * ): Changeset<D> {
 *   if (!cs.fieldMissing("email") || !cs.fieldMissing("phone")) return cs;
 *   return cs.addError("email", "or phone is required");
 * }
 *
 * cast(Contact.new(), params, ["email", "phone"])
 *   .pipe(requireContact)
 *   .uniqueConstraint("email");
 * ```
 *
 * Errors keep Ecto's shape: an un-interpolated message plus metadata
 * (`{ field: "age", message: "must be greater than or equal to %{number}",
 * meta: { validation: "number", kind: "greaterThanOrEqualTo", number: 0 } }`);
 * `traverseErrors` interpolates them. Like Ecto's keyword list, the newest
 * errors come first.
 */

import type { Repo } from "./repo.ts";
import { type AnyField, Field, getMeta } from "./schema.ts";
import {
  type ArrayType,
  boolean as booleanType,
  CastError,
  castValue,
  compareDecimal,
  decimal as decimalType,
  deepEqual,
  equalValues,
  isPlainObject,
  type PrimitiveType,
  type Type,
} from "./type.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Metadata of an error, e.g. `{ validation: "length", kind: "min", count: 3 }`. */
export type ErrorMeta = Readonly<Record<string, unknown>>;

export interface ChangesetError {
  readonly field: string;
  /** The message, with `%{key}` placeholders for values in `meta`. */
  readonly message: string;
  readonly meta: ErrorMeta;
}

/** What Repo was asked to do with the changeset. */
export type Action =
  | "insert"
  | "update"
  | "delete"
  | "replace"
  | "ignore"
  | "validate";

export type ConstraintType = "unique" | "foreignKey" | "check" | "exclusion";

/** How a declared constraint name matches the name the database reports. */
export type ConstraintMatch = "exact" | "suffix" | "prefix";

/** A constraint declared on the changeset (Ecto's `changeset.constraints`). */
export interface Constraint {
  readonly type: ConstraintType;
  readonly constraint: string | RegExp;
  readonly match: ConstraintMatch;
  readonly field: string;
  readonly errorMessage: string;
  /** The `constraint` metadata of the error added on violation. */
  readonly errorType: string;
}

/** A validation that ran, kept for reflection (Ecto's `changeset.validations`). */
export interface Validation {
  readonly field: string;
  readonly validation: string;
  readonly options: unknown;
}

/** The fields of a changeset's data. */
export type Key<D> = keyof D & string;

type Changes<D> = { readonly [K in keyof D]?: D[K] };

type Types = Readonly<Record<string, Type<unknown>>>;

/**
 * A function Repo runs before writing (see `prepareChanges`). It may be
 * async; `changeset.repo` is the Repo doing the write.
 */
export type PrepareFn<D extends object> = (
  changeset: Changeset<D>,
) => Changeset<D> | Promise<Changeset<D>>;

interface ChangesetFields<D extends object> {
  readonly data: D;
  readonly types: Types;
  readonly params: Readonly<Record<string, unknown>> | null;
  readonly changes: Changes<D>;
  readonly errors: readonly ChangesetError[];
  readonly valid: boolean;
  readonly required: readonly string[];
  readonly validations: readonly Validation[];
  readonly constraints: readonly Constraint[];
  readonly filters: Readonly<Record<string, unknown>>;
  readonly action: Action | null;
  readonly repo: Repo | null;
  readonly prepare: readonly PrepareFn<D>[];
  readonly emptyValues: readonly unknown[];
}

const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

/**
 * A changeset over data of type `D`: a schema record, or plain data with
 * explicit types for schemaless changesets.
 */
export class Changeset<D extends object> implements ChangesetFields<D> {
  /** The original data. */
  readonly data: D;
  /** The type of every field, virtual ones included. */
  readonly types: Types;
  /** The params given to `cast`, or `null`. */
  readonly params: Readonly<Record<string, unknown>> | null;
  /** Changed fields and their new values. */
  readonly changes: Changes<D>;
  readonly errors: readonly ChangesetError[];
  /** `true` while there are no errors (Ecto's `valid?`). */
  readonly valid: boolean;
  /** Fields passed to `validateRequired`. */
  readonly required: readonly string[];
  readonly validations: readonly Validation[];
  readonly constraints: readonly Constraint[];
  /** Extra conditions Repo adds to update and delete queries. */
  readonly filters: Readonly<Record<string, unknown>>;
  readonly action: Action | null;
  /** The Repo the changeset was given to, set by Repo (Ecto's `repo`). */
  readonly repo: Repo | null;
  /** Functions Repo runs before writing (see `prepareChanges`). */
  readonly prepare: readonly PrepareFn<D>[];
  readonly emptyValues: readonly unknown[];

  constructor(fields: ChangesetFields<D>) {
    this.data = fields.data;
    this.types = fields.types;
    this.params = fields.params;
    this.changes = Object.freeze({ ...fields.changes });
    this.errors = Object.freeze([...fields.errors]);
    this.valid = fields.valid;
    this.required = Object.freeze([...fields.required]);
    this.validations = Object.freeze([...fields.validations]);
    this.constraints = Object.freeze([...fields.constraints]);
    this.filters = Object.freeze({ ...fields.filters });
    this.action = fields.action;
    this.repo = fields.repo;
    this.prepare = Object.freeze([...fields.prepare]);
    this.emptyValues = fields.emptyValues;
    Object.freeze(this);
  }

  /** Like Ecto's Inspect implementation: hides params and redacted changes. */
  [inspectCustom](): object {
    const redact = new Set(redactedFields(this.data));
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this.changes)) {
      changes[key] = redact.has(key) ? "**redacted**" : value;
    }
    return {
      action: this.action,
      changes,
      errors: this.errors,
      data: inspectData(this.data),
      valid: this.valid,
    };
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  /** The change for `field` if there is one, else its value in the data (Ecto's `get_field`). */
  getField<K extends Key<D>>(field: K): D[K] {
    ensureField(this, field);
    return Object.hasOwn(this.changes, field)
      ? (this.changes[field] as D[K])
      : dataField(this.data, field);
  }

  /** The change for `field`, or `undefined` if it is unchanged (Ecto's `get_change`). */
  getChange<K extends Key<D>>(field: K): D[K] | undefined {
    ensureField(this, field);
    return this.changes[field];
  }

  /**
   * Where `field`'s value comes from and what it is (Ecto's `fetch_field`):
   * the changes, or the data.
   */
  fetchField<K extends Key<D>>(
    field: K,
  ): { readonly from: "changes" | "data"; readonly value: D[K] } {
    ensureField(this, field);
    return Object.hasOwn(this.changes, field)
      ? { from: "changes", value: this.changes[field] as D[K] }
      : { from: "data", value: dataField(this.data, field) };
  }

  /**
   * Whether `field` changed (Ecto's `changed?`), optionally to or from a given
   * value.
   */
  changed<K extends Key<D>>(
    field: K,
    options: { readonly to?: D[K]; readonly from?: D[K] } = {},
  ): boolean {
    const type = ensureField(this, field);
    if (!Object.hasOwn(this.changes, field)) return false;
    if ("to" in options && !equalValues(type, this.changes[field], options.to))
      return false;
    if ("from" in options && !equalValues(type, this.data[field], options.from))
      return false;
    return true;
  }

  /** Whether `field` is `null` or empty, counting changes (Ecto's `field_missing?`). */
  fieldMissing(field: Key<D>): boolean {
    const value = this.getField(field);
    return (
      value === null ||
      value === undefined ||
      this.emptyValues.some((empty) => deepEqual(empty, value))
    );
  }

  // -------------------------------------------------------------------------
  // Changing
  // -------------------------------------------------------------------------

  /**
   * Casts `params` onto this changeset, keeping its changes: `cast` with
   * this changeset as its data (Ecto's `cast/4` given a changeset).
   *
   * ```ts
   * schemaless({ query: types.string, page: types.integer })
   *   .cast(params, ["query", "page"])
   *   .validateRequired(["query"]);
   * ```
   */
  cast(
    params: unknown,
    permitted: readonly Key<D>[],
    options: CastOptions = {},
  ): Changeset<D> {
    return cast(this, params, permitted, options);
  }

  /**
   * Puts the given changes without casting or validating them: `change` with
   * this changeset as its data (Ecto's `change/2` given a changeset).
   */
  change(changes: Partial<D> = {}): Changeset<D> {
    return change(this, changes);
  }

  /**
   * Puts a change without casting it (Ecto's `put_change`). A value equal to
   * the one in the data removes the change instead.
   */
  putChange<K extends Key<D>>(field: K, value: D[K]): Changeset<D> {
    return putChangeImpl(this, field, value);
  }

  /** Puts a change even when it equals the data (Ecto's `force_change`). */
  forceChange<K extends Key<D>>(field: K, value: D[K]): Changeset<D> {
    return forceChangeImpl(this, field, value);
  }

  /** Removes the change for `field` (Ecto's `delete_change`). */
  deleteChange(field: Key<D>): Changeset<D> {
    return deleteChangeImpl(this, field);
  }

  /** Replaces the change for `field` with `fn(change)`, if there is one (Ecto's `update_change`). */
  updateChange<K extends Key<D>>(
    field: K,
    fn: (value: D[K]) => D[K],
  ): Changeset<D> {
    return updateChangeImpl(this, field, fn as never);
  }

  // -------------------------------------------------------------------------
  // Applying
  // -------------------------------------------------------------------------

  /** The data with the changes applied, whether valid or not (Ecto's `apply_changes`). */
  applyChanges(): D {
    const applied = Object.assign(
      Object.create(Object.getPrototypeOf(this.data)),
      this.data,
      this.changes,
    ) as D;
    // Keep the record's metadata (and its redacting inspect), which spreading drops.
    for (const key of Object.getOwnPropertySymbols(this.data)) {
      const descriptor = Object.getOwnPropertyDescriptor(this.data, key);
      if (descriptor && !descriptor.enumerable)
        Object.defineProperty(applied, key, descriptor);
    }
    return applied;
  }

  /**
   * Applies the changes if the changeset is valid, else returns it with the
   * action set (Ecto's `apply_action`). Useful for changesets that are never
   * written, such as search forms.
   */
  applyAction(action: Action): ApplyResult<D> {
    if (typeof action !== "string")
      throw new TypeError(
        `expected action to be a string, got: ${String(action)}`,
      );
    if (this.valid) return { ok: true, value: this.applyChanges() };
    return { ok: false, changeset: update(this, { action }) };
  }

  /** Like `applyAction`, but throws `InvalidChangesetError` when invalid (Ecto's `apply_action!`). */
  applyActionOrThrow(action: Action): D {
    const result = this.applyAction(action);
    if (!result.ok) throw new InvalidChangesetError(action, result.changeset);
    return result.value;
  }

  // -------------------------------------------------------------------------
  // Errors
  // -------------------------------------------------------------------------

  /** Adds an error and marks the changeset invalid (Ecto's `add_error`). */
  addError(field: Key<D>, message: string, meta?: ErrorMeta): Changeset<D> {
    return addErrorImpl(this, field, message, meta);
  }

  /**
   * Groups errors by field, turning each into a message (Ecto's
   * `traverse_errors`). By default, messages are interpolated with their
   * metadata.
   *
   * ```ts
   * cs.traverseErrors(); // { password: ["should be at least 12 character(s)"] }
   * ```
   */
  traverseErrors<R = string>(
    fn: (
      error: ChangesetError,
      changeset: Changeset<D>,
    ) => R = interpolate as never,
  ): Partial<Record<Key<D>, R[]>> & Record<string, R[]> {
    const out: Record<string, R[]> = {};
    // Like Ecto, walk from the oldest error and prepend, so each field lists
    // its newest error first.
    for (const error of [...this.errors].reverse()) {
      const messages = out[error.field] ?? [];
      messages.unshift(fn(error, this));
      out[error.field] = messages;
    }
    return out as Partial<Record<Key<D>, R[]>> & Record<string, R[]>;
  }

  // -------------------------------------------------------------------------
  // Validations
  // -------------------------------------------------------------------------

  /**
   * Runs `validator` on the change for `field`, if there is one and it is not
   * `null` (Ecto's `validate_change`). The validator returns the errors to add.
   *
   * ```ts
   * cs.validateChange("email", (field, value) =>
   *   value.endsWith("@example.com") ? [[field, "is not allowed"]] : [],
   * );
   * ```
   */
  validateChange<K extends Key<D>>(
    field: K,
    validator: (
      field: K,
      value: NonNullable<D[K]>,
    ) => readonly ValidatorError[],
  ): Changeset<D> {
    return validateChangeImpl(this, field, null, validator as never);
  }

  /**
   * Checks that the fields are present: not `null` and not an empty value,
   * counting changes and data (Ecto's `validate_required`). Missing fields get
   * `"can't be blank"` with `{ validation: "required" }`, unless they already
   * have an error, and their changes are dropped.
   */
  validateRequired(
    fields: Key<D> | readonly Key<D>[],
    options?: MessageOptions,
  ): Changeset<D> {
    return validateRequiredImpl(this, fields, options);
  }

  /** Checks the change matches `format` (Ecto's `validate_format`): "has invalid format". */
  validateFormat(
    field: Key<D>,
    format: RegExp,
    options?: MessageOptions,
  ): Changeset<D> {
    return validateFormatImpl(this, field, format, options);
  }

  /** Checks the change is one of `values` (Ecto's `validate_inclusion`): "is invalid". */
  validateInclusion<K extends Key<D>>(
    field: K,
    values: readonly NonNullable<D[K]>[],
    options?: MessageOptions,
  ): Changeset<D> {
    return validateInclusionImpl(this, field, values, options);
  }

  /** Checks the change is none of `values` (Ecto's `validate_exclusion`): "is reserved". */
  validateExclusion<K extends Key<D>>(
    field: K,
    values: readonly NonNullable<D[K]>[],
    options?: MessageOptions,
  ): Changeset<D> {
    return validateExclusionImpl(this, field, values, options);
  }

  /**
   * Checks every element of an array change is one of `values` (Ecto's
   * `validate_subset`): "has an invalid entry".
   */
  validateSubset<K extends Key<D>>(
    field: K,
    values: readonly (NonNullable<D[K]> extends readonly (infer E)[]
      ? E
      : never)[],
    options?: MessageOptions,
  ): Changeset<D> {
    return validateSubsetImpl(this, field, values, options);
  }

  /**
   * Checks the length of a string, byte array, array or map change (Ecto's
   * `validate_length`). Errors carry `{ validation: "length", kind, count, type }`.
   */
  validateLength(field: Key<D>, options: LengthOptions): Changeset<D> {
    return validateLengthImpl(this, field, options);
  }

  /**
   * Checks a number (or decimal string) change against bounds (Ecto's
   * `validate_number`). Only the first failing bound is reported, with
   * `{ validation: "number", kind, number }`.
   */
  validateNumber(field: Key<D>, options: NumberOptions): Changeset<D> {
    return validateNumberImpl(this, field, options);
  }

  /**
   * Checks that `params[field + "_confirmation"]` equals `params[field]`
   * (Ecto's `validate_confirmation`). The error goes on the confirmation field:
   * "does not match confirmation". With `required: true`, a missing
   * confirmation is "can't be blank".
   */
  validateConfirmation(
    field: Key<D>,
    options?: MessageOptions & { readonly required?: boolean },
  ): Changeset<D> {
    return validateConfirmationImpl(this, field, options);
  }

  /**
   * Checks that `params[field]` casts to `true`, e.g. a terms-of-service box
   * (Ecto's `validate_acceptance`): "must be accepted". The field is usually
   * virtual.
   */
  validateAcceptance(field: Key<D>, options?: MessageOptions): Changeset<D> {
    return validateAcceptanceImpl(this, field, options);
  }

  /**
   * Validates the change for `field` with a Standard Schema validator (Zod,
   * Valibot, ArkType…). Each issue becomes an error with
   * `{ validation: "schema", vendor, path }`. Only synchronous validators are
   * supported, since changesets are synchronous.
   */
  validateWith<K extends Key<D>>(
    field: K,
    validator: StandardSchemaV1,
  ): Changeset<D> {
    return validateWithImpl(this, field, validator);
  }

  // -------------------------------------------------------------------------
  // Constraints
  // -------------------------------------------------------------------------

  /**
   * Turns a unique constraint violation into an error on the first field
   * (Ecto's `unique_constraint`): "has already been taken". The default name is
   * `<table>_<fields>_index`, as Ecto's migrations name unique indexes.
   */
  uniqueConstraint(
    fields: Key<D> | readonly Key<D>[],
    options?: ConstraintOptions & { readonly errorKey?: Key<D> },
  ): Changeset<D> {
    return uniqueConstraintImpl(this, fields, options);
  }

  /**
   * Turns a foreign key violation into an error (Ecto's
   * `foreign_key_constraint`): "does not exist". The default name is
   * `<table>_<field>_fkey`, as PostgreSQL names them.
   */
  foreignKeyConstraint(
    field: Key<D>,
    options?: ConstraintOptions,
  ): Changeset<D> {
    return foreignKeyConstraintImpl(this, field, options);
  }

  /**
   * Turns a check constraint violation into an error (Ecto's
   * `check_constraint`): "is invalid". The name is required.
   */
  checkConstraint(
    field: Key<D>,
    options: ConstraintOptions & { readonly name: string | RegExp },
  ): Changeset<D> {
    return checkConstraintImpl(this, field, options);
  }

  /**
   * Turns an exclusion constraint violation into an error (Ecto's
   * `exclusion_constraint`, PostgreSQL only): "violates an exclusion constraint".
   * The default name is `<table>_<field>_exclusion`.
   */
  exclusionConstraint(
    field: Key<D>,
    options?: ConstraintOptions,
  ): Changeset<D> {
    return exclusionConstraintImpl(this, field, options);
  }

  // -------------------------------------------------------------------------
  // Repo hooks
  // -------------------------------------------------------------------------

  /**
   * Registers a function Repo runs on the changeset just before writing, inside
   * the transaction (Ecto's `prepare_changes`); for example to update a counter
   * cache through `changeset.repo`. Functions run in the order they were added
   * and may be async.
   */
  prepareChanges(fn: PrepareFn<D>): Changeset<D> {
    return prepareChangesImpl(this, fn as never);
  }

  /**
   * Optimistic locking on a version field (Ecto's `optimistic_lock`): Repo
   * updates and deletes only match the row if `field` still has the value it
   * had when loaded, and updates increment it. A stale record makes Repo throw
   * `StaleEntryError`. For a record with no other changes, start from
   * `change`: `change(post).optimisticLock("lock_version")`.
   */
  optimisticLock(
    field: Key<D>,
    incrementer?: (value: number) => number,
  ): Changeset<D> {
    return optimisticLockImpl(this, field, incrementer);
  }

  // -------------------------------------------------------------------------
  // Steps of your own
  // -------------------------------------------------------------------------

  /**
   * Calls `fn` with the changeset and returns what it returns, so that a step
   * of your own sits in the chain beside the built-in ones. A step is any
   * function from a changeset to a changeset; without `pipe` it would have to
   * wrap the chain (`requireContact(cast(…).validateLength(…))`).
   *
   * ```ts
   * function requireContact<D extends { email: unknown; phone: unknown }>(
   *   cs: Changeset<D>,
   * ): Changeset<D> {
   *   if (!cs.fieldMissing("email") || !cs.fieldMissing("phone")) return cs;
   *   return cs.addError("email", "or phone is required");
   * }
   *
   * cast(contact, params, ["email", "phone"])
   *   .validateLength("email", { max: 160 })
   *   .pipe(requireContact)
   *   .uniqueConstraint("email");
   * ```
   *
   * For a step that takes options, write a function that returns the step:
   * `.pipe(maxWords("title", 12))`.
   */
  pipe<R>(fn: (changeset: Changeset<D>) => R): R {
    return fn(this);
  }
}

/** A changeset over any data. */
// biome-ignore lint/suspicious/noExplicitAny: any data
export type AnyChangeset = Changeset<any>;

function update<D extends object>(
  changeset: Changeset<D>,
  patch: Partial<ChangesetFields<D>>,
): Changeset<D> {
  return new Changeset<D>({ ...changeset, ...patch });
}

/** As Ecto, a record shows as `#source<>`; plain data shows in full. */
function inspectData(data: object): unknown {
  const source = getMeta(data)?.source;
  return source === undefined
    ? data
    : { [inspectCustom]: () => `#${source}<>` };
}

function redactedFields(data: object): readonly string[] {
  return getMeta(data)?.schema.redactFields ?? [];
}

export function isChangeset(value: unknown): value is AnyChangeset {
  return value instanceof Changeset;
}

/** Ecto's default `empty_values`: `""` (after trimming leading whitespace). */
const defaultEmptyValues: readonly unknown[] = Object.freeze([""]);

function typesOf(data: object): Types {
  const meta = getMeta(data);
  if (!meta) {
    throw new TypeError(
      "expected a record created by a schema or a changeset; " +
        "use schemaless(types, data) for plain data",
    );
  }
  const types: Record<string, Type<unknown>> = {};
  for (const [name, field] of Object.entries(meta.schema.fields)) {
    types[name] = (field as AnyField).type;
  }
  return types;
}

function emptyChangeset<D extends object>(data: D, types: Types): Changeset<D> {
  return new Changeset<D>({
    data,
    types,
    params: null,
    changes: {},
    errors: [],
    valid: true,
    required: [],
    validations: [],
    constraints: [],
    filters: {},
    action: null,
    repo: null,
    prepare: [],
    emptyValues: defaultEmptyValues,
  });
}

function dataField<D extends object, K extends Key<D>>(
  data: D,
  field: K,
): D[K] {
  // As Ecto's Map.get, a field the data lacks reads as null.
  return (field in data ? data[field] : null) as D[K];
}

function ensureField(changeset: AnyChangeset, field: string): Type<unknown> {
  const type = changeset.types[field];
  if (!type) {
    throw new TypeError(
      `unknown field ${field}; the known fields are: ${Object.keys(changeset.types).join(", ")}`,
    );
  }
  return type;
}

// ---------------------------------------------------------------------------
// Schemaless changesets
// ---------------------------------------------------------------------------

/** The data type of a schemaless changeset over the given types. */
export type SchemalessData<
  T extends Readonly<Record<string, Type<unknown> | AnyField>>,
> = {
  -readonly [K in keyof T]: (
    T[K] extends AnyField
      ? T[K]["type"]
      : T[K]
  ) extends Type<infer V>
    ? V | null
    : never;
};

/**
 * An empty changeset over plain data with explicit types (Ecto's
 * `{data, types}`), for validating input that is not a schema record, such
 * as a search form. Types may be `Type`s or `t.*` fields.
 */
export function schemaless<
  const T extends Readonly<Record<string, Type<unknown> | AnyField>>,
>(
  types: T,
  data: Partial<SchemalessData<T>> = {},
): Changeset<SchemalessData<T>> {
  const resolved: Record<string, Type<unknown>> = {};
  for (const [name, type] of Object.entries(types)) {
    resolved[name] =
      type instanceof Field ? type.type : (type as Type<unknown>);
  }
  // As Ecto's {data, types}, the data is kept as given.
  return emptyChangeset(data as SchemalessData<T>, Object.freeze(resolved));
}

// ---------------------------------------------------------------------------
// cast and change
// ---------------------------------------------------------------------------

export interface CastOptions {
  /** Values treated as empty, so the field gets its default (default `[""]`). */
  readonly emptyValues?: readonly unknown[];
  /** Record changes even when the value equals the current one. */
  readonly force?: boolean;
  /** Replaces the "is invalid" message: return a message, or `undefined` for the default. */
  readonly message?: (field: string, meta: ErrorMeta) => string | undefined;
}

/**
 * Applies `params` to `data` as changes, keeping only the `permitted` fields
 * and casting each value to the field's type (Ecto's `cast/4`).
 *
 * - Params missing a field leave it unchanged; values equal to the current
 *   one are not recorded as changes.
 * - Empty values (`""`, after trimming leading whitespace) become the field's
 *   default, usually `null`.
 * - Values that cannot be cast add an `"is invalid"` error with
 *   `{ validation: "cast", type }`, or with what the type adds: an enum gives
 *   `{ validation: "inclusion", enum, type }`.
 *
 * `data` is a schema record or an existing changeset, whose changes are kept.
 */
export function cast<D extends object>(
  data: D | Changeset<D>,
  params: unknown,
  permitted: readonly Key<D>[],
  options: CastOptions = {},
): Changeset<D> {
  if (!isPlainObject(params) || getMeta(params)) {
    throw new CastError("map", params, "expected params to be a plain object");
  }
  const base = isChangeset(data) ? data : emptyChangeset(data, typesOf(data));
  const emptyValues = options.emptyValues ?? base.emptyValues;
  const defaults = defaultsOf(base.data);
  const changes: Record<string, unknown> = { ...base.changes };
  const errors: ChangesetError[] = [];

  for (const field of permitted) {
    const type = ensureField(base, field);
    if (!Object.hasOwn(params, field)) continue;
    const current = Object.hasOwn(changes, field)
      ? changes[field]
      : (base.data as Record<string, unknown>)[field];
    const value = filterEmpty(
      type.type,
      params[field],
      emptyValues,
      defaults[field] ?? null,
    );
    const result = castValue(type, value);
    if (result.ok) {
      if (options.force || !equalValues(type, current, result.value)) {
        changes[field] = result.value;
      }
    } else {
      const meta: ErrorMeta = {
        validation: "cast",
        ...result.meta,
        type: type.type,
      };
      const message =
        options.message?.(field, meta) ?? result.message ?? "is invalid";
      errors.push({ field, message, meta });
    }
  }

  return update(base, {
    params: { ...base.params, ...params },
    changes: changes as Changes<D>,
    errors: [...errors, ...base.errors],
    valid: base.valid && errors.length === 0,
    emptyValues,
  });
}

function defaultsOf(data: object): Readonly<Record<string, unknown>> {
  const schema = getMeta(data)?.schema;
  return schema ? schema.new() : {};
}

function isEmpty(
  type: PrimitiveType,
  value: unknown,
  emptyValues: readonly unknown[],
): boolean {
  // Ecto.Type.trim/2: strings are compared without leading whitespace.
  const trimmed =
    typeof value === "string" && type !== "binary" ? value.trimStart() : value;
  // An empty binary is Elixir's "".
  if (trimmed instanceof Uint8Array && trimmed.length === 0)
    return emptyValues.includes("");
  return emptyValues.some((empty) => deepEqual(empty, trimmed));
}

function filterEmpty(
  type: PrimitiveType,
  value: unknown,
  emptyValues: readonly unknown[],
  fallback: unknown,
): unknown {
  if (typeof type !== "string" && Array.isArray(value)) {
    // Like Ecto, empty elements are dropped from arrays.
    const filtered = value.filter(
      (item) => !isEmpty(type[1], item, emptyValues),
    );
    return isEmpty(type, filtered, emptyValues) ? fallback : filtered;
  }
  return isEmpty(type, value, emptyValues) ? fallback : value;
}

/**
 * A changeset with the given changes, without casting or validating them
 * (Ecto's `change/2`). Use it for internal data; use `cast` for external
 * input.
 */
export function change<D extends object>(
  data: D | Changeset<D>,
  changes: Partial<D> = {},
): Changeset<D> {
  let changeset: AnyChangeset = isChangeset(data)
    ? data
    : emptyChangeset(data, typesOf(data));
  for (const [field, value] of Object.entries(changes)) {
    changeset = putChangeImpl(changeset, field, value);
  }
  return changeset as Changeset<D>;
}

// ---------------------------------------------------------------------------
// Changing
// ---------------------------------------------------------------------------

function putChangeImpl(
  changeset: AnyChangeset,
  field: string,
  value: unknown,
): AnyChangeset {
  const type = ensureField(changeset, field);
  const changes = { ...changeset.changes };
  // As in Ecto, a value equal to the data's removes the change.
  if (equalValues(type, changeset.data[field], value)) delete changes[field];
  else changes[field] = value;
  return update(changeset, { changes });
}

function forceChangeImpl(
  changeset: AnyChangeset,
  field: string,
  value: unknown,
): AnyChangeset {
  ensureField(changeset, field);
  return update(changeset, {
    changes: { ...changeset.changes, [field]: value },
  });
}

function deleteChangeImpl(
  changeset: AnyChangeset,
  field: string,
): AnyChangeset {
  ensureField(changeset, field);
  const changes = { ...changeset.changes };
  delete changes[field];
  return update(changeset, { changes });
}

function updateChangeImpl(
  changeset: AnyChangeset,
  field: string,
  fn: (value: unknown) => unknown,
): AnyChangeset {
  ensureField(changeset, field);
  if (!Object.hasOwn(changeset.changes, field)) return changeset;
  return putChangeImpl(changeset, field, fn(changeset.changes[field]));
}

export type ApplyResult<D> =
  | { readonly ok: true; readonly value: D }
  | { readonly ok: false; readonly changeset: Changeset<D & object> };

/** Raised by `applyActionOrThrow` and Repo's `…OrThrow` functions (Ecto.InvalidChangesetError). */
export class InvalidChangesetError extends Error {
  readonly action: Action;
  readonly changeset: AnyChangeset;

  constructor(action: Action, changeset: AnyChangeset) {
    const errors = changeset.errors
      .map((e) => `${e.field}: ${e.message}`)
      .join(", ");
    const redact = new Set(redactedFields(changeset.data));
    // As Ecto's message, show the changes and params, redacted fields hidden.
    const show = (values: object | null) =>
      `{ ${Object.entries(values ?? {})
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => {
          const shown = redact.has(key) ? "**redacted**" : value;
          return `${key}: ${typeof shown === "string" ? JSON.stringify(shown) : String(shown)}`;
        })
        .join(", ")} }`;
    super(
      `could not perform ${action} because changeset is invalid: ${errors}\n\n` +
        `Applied changes\n\n    ${show(changeset.changes)}\n\n` +
        `Params\n\n    ${show(changeset.params)}`,
    );
    this.name = "InvalidChangesetError";
    this.action = action;
    this.changeset = changeset;
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function addErrorImpl(
  changeset: AnyChangeset,
  field: string,
  message: string,
  meta: ErrorMeta = {},
): AnyChangeset {
  return update(changeset, {
    errors: [{ field, message, meta }, ...changeset.errors],
    valid: false,
  });
}

/** Replaces `%{key}` placeholders in a message with values from its metadata. */
export function interpolate(
  error: Pick<ChangesetError, "message" | "meta">,
): string {
  return error.message.replace(/%\{(\w+)\}/g, (placeholder, key: string) =>
    Object.hasOwn(error.meta, key) ? String(error.meta[key]) : placeholder,
  );
}

// ---------------------------------------------------------------------------
// Validations
// ---------------------------------------------------------------------------

/** An error message, or a message and metadata to add to the error (Ecto's `{message, keys}`). */
export type Message = string | readonly [message: string, meta: ErrorMeta];

export interface MessageOptions {
  /** Replaces the default error message. */
  readonly message?: Message;
}

function messageOf(
  options: MessageOptions,
  fallback: string,
  meta: ErrorMeta,
): [string, ErrorMeta] {
  const { message = fallback } = options;
  return typeof message === "string"
    ? [message, meta]
    : [message[0], { ...meta, ...message[1] }];
}

/** An error returned by a `validateChange` validator: `[field, message]` or `[field, message, meta]`. */
export type ValidatorError = readonly [
  field: string,
  message: string,
  meta?: ErrorMeta,
];

function validateChangeImpl(
  changeset: AnyChangeset,
  field: string,
  validation: Validation | null,
  validator: (field: string, value: unknown) => readonly ValidatorError[],
): AnyChangeset {
  ensureField(changeset, field);
  const validations = validation
    ? [validation, ...changeset.validations]
    : changeset.validations;
  const value = changeset.changes[field];
  // As in Ecto, validators only run on changes, and never on null.
  const found =
    value === null || value === undefined ? [] : validator(field, value);
  if (found.length === 0) return update(changeset, { validations });
  return update(changeset, {
    validations,
    errors: [
      ...found.map(([errorField, message, meta = {}]) => ({
        field: errorField,
        message,
        meta,
      })),
      ...changeset.errors,
    ],
    valid: false,
  });
}

function errorFor(
  field: string,
  options: MessageOptions,
  message: string,
  meta: ErrorMeta,
): ValidatorError {
  return [field, ...messageOf(options, message, meta)];
}

function validateRequiredImpl(
  changeset: AnyChangeset,
  fieldOrFields: string | readonly string[],
  options: MessageOptions = {},
): AnyChangeset {
  const fields =
    typeof fieldOrFields === "string" ? [fieldOrFields] : [...fieldOrFields];
  const missing = fields.filter((field) => {
    ensureField(changeset, field);
    return (
      changeset.fieldMissing(field) &&
      !changeset.errors.some((error) => error.field === field)
    );
  });
  const required = [...fields, ...changeset.required];
  if (missing.length === 0) return update(changeset, { required });
  const changes = { ...changeset.changes };
  for (const field of missing) delete changes[field];
  return update(changeset, {
    changes,
    required,
    errors: [
      ...missing.map((field) => {
        const [message, meta] = messageOf(options, "can't be blank", {
          validation: "required",
        });
        return { field, message, meta };
      }),
      ...changeset.errors,
    ],
    valid: false,
  });
}

function validateFormatImpl(
  changeset: AnyChangeset,
  field: string,
  format: RegExp,
  options: MessageOptions = {},
): AnyChangeset {
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "format", options: format },
    (_, value) => {
      if (typeof value !== "string") {
        throw new TypeError(
          `validateFormat expects changes to be strings, received: ${String(value)} for field ${field}`,
        );
      }
      // `search` ignores `lastIndex`, so global and sticky regexps are safe.
      return value.search(format) !== -1
        ? []
        : [
            errorFor(field, options, "has invalid format", {
              validation: "format",
            }),
          ];
    },
  );
}

function includes(
  type: Type<unknown>,
  values: readonly unknown[],
  value: unknown,
): boolean {
  return values.some((candidate) => equalValues(type, candidate, value));
}

function validateInclusionImpl(
  changeset: AnyChangeset,
  field: string,
  values: readonly unknown[],
  options: MessageOptions = {},
): AnyChangeset {
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "inclusion", options: values },
    (_, value) =>
      includes(ensureField(changeset, field), values, value)
        ? []
        : [
            errorFor(field, options, "is invalid", {
              validation: "inclusion",
              enum: values,
            }),
          ],
  );
}

function validateExclusionImpl(
  changeset: AnyChangeset,
  field: string,
  values: readonly unknown[],
  options: MessageOptions = {},
): AnyChangeset {
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "exclusion", options: values },
    (_, value) =>
      includes(ensureField(changeset, field), values, value)
        ? [
            errorFor(field, options, "is reserved", {
              validation: "exclusion",
              enum: values,
            }),
          ]
        : [],
  );
}

function validateSubsetImpl(
  changeset: AnyChangeset,
  field: string,
  values: readonly unknown[],
  options: MessageOptions = {},
): AnyChangeset {
  const type = ensureField(changeset, field);
  // As Ecto, a custom type stored as an array is checked by its elements.
  const element: Type<unknown> | undefined =
    (type as Partial<ArrayType<unknown>>).of ??
    (Array.isArray(type.type) && type.type[0] === "array"
      ? { ...type, equal: undefined }
      : undefined);
  if (!element)
    throw new TypeError(`validateSubset expects ${field} to be an array field`);
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "subset", options: values },
    (_, value) =>
      (value as readonly unknown[]).every((item) =>
        includes(element, values, item),
      )
        ? []
        : [
            errorFor(field, options, "has an invalid entry", {
              validation: "subset",
              enum: values,
            }),
          ],
  );
}

export interface LengthOptions extends MessageOptions {
  readonly is?: number;
  readonly min?: number;
  readonly max?: number;
  /**
   * How strings are counted: Unicode code points (default), grapheme clusters,
   * or UTF-8 bytes.
   */
  readonly count?: "codepoints" | "graphemes" | "bytes";
}

type LengthKind = "string" | "binary" | "list" | "map";

const LENGTH_MESSAGES: Record<
  LengthKind,
  Record<"is" | "min" | "max", string>
> = {
  string: {
    is: "should be %{count} character(s)",
    min: "should be at least %{count} character(s)",
    max: "should be at most %{count} character(s)",
  },
  binary: {
    is: "should be %{count} byte(s)",
    min: "should be at least %{count} byte(s)",
    max: "should be at most %{count} byte(s)",
  },
  list: {
    is: "should have %{count} item(s)",
    min: "should have at least %{count} item(s)",
    max: "should have at most %{count} item(s)",
  },
  map: {
    is: "should have %{count} item(s)",
    min: "should have at least %{count} item(s)",
    max: "should have at most %{count} item(s)",
  },
};

function measure(
  value: unknown,
  count: LengthOptions["count"],
): [LengthKind, number] {
  if (typeof value === "string") {
    if (count === "bytes")
      return ["binary", new TextEncoder().encode(value).length];
    if (count === "graphemes") {
      return ["string", [...new Intl.Segmenter().segment(value)].length];
    }
    return ["string", [...value].length];
  }
  if (value instanceof Uint8Array) return ["binary", value.length];
  if (Array.isArray(value)) return ["list", value.length];
  if (isPlainObject(value)) return ["map", Object.keys(value).length];
  throw new TypeError(`validateLength cannot measure ${String(value)}`);
}

function validateLengthImpl(
  changeset: AnyChangeset,
  field: string,
  options: LengthOptions,
): AnyChangeset {
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "length", options },
    (_, value) => {
      const [type, length] = measure(value, options.count);
      const checks = [
        ["is", options.is, (n: number) => length === n],
        ["min", options.min, (n: number) => length >= n],
        ["max", options.max, (n: number) => length <= n],
      ] as const;
      // Like Ecto, only the first failing check is reported.
      for (const [kind, expected, passes] of checks) {
        if (expected !== undefined && !passes(expected)) {
          return [
            errorFor(field, options, LENGTH_MESSAGES[type][kind], {
              count: expected,
              validation: "length",
              kind,
              type,
            }),
          ];
        }
      }
      return [];
    },
  );
}

export interface NumberOptions extends MessageOptions {
  readonly lessThan?: number | string;
  readonly greaterThan?: number | string;
  readonly lessThanOrEqualTo?: number | string;
  readonly greaterThanOrEqualTo?: number | string;
  readonly equalTo?: number | string;
  readonly notEqualTo?: number | string;
}

const NUMBER_VALIDATORS = {
  lessThan: [(c: number) => c < 0, "must be less than %{number}"],
  greaterThan: [(c: number) => c > 0, "must be greater than %{number}"],
  lessThanOrEqualTo: [
    (c: number) => c <= 0,
    "must be less than or equal to %{number}",
  ],
  greaterThanOrEqualTo: [
    (c: number) => c >= 0,
    "must be greater than or equal to %{number}",
  ],
  equalTo: [(c: number) => c === 0, "must be equal to %{number}"],
  notEqualTo: [(c: number) => c !== 0, "must be not equal to %{number}"],
} as const satisfies Record<
  string,
  readonly [(comparison: number) => boolean, string]
>;

function compareNumbers(
  value: number | string,
  target: number | string,
): number {
  if (typeof value === "number" && typeof target === "number") {
    return value < target ? -1 : value > target ? 1 : 0;
  }
  // Decimals are strings; compare them exactly.
  return compareDecimal(String(value), String(target));
}

function isNumeric(value: unknown): value is number | string {
  return (
    typeof value === "number" ||
    (typeof value === "string" && castValue(decimalType, value).ok)
  );
}

function validateNumberImpl(
  changeset: AnyChangeset,
  field: string,
  options: NumberOptions,
): AnyChangeset {
  for (const key of Object.keys(options)) {
    if (key !== "message" && !Object.hasOwn(NUMBER_VALIDATORS, key)) {
      throw new TypeError(
        `unknown option ${key} given to validateNumber; the supported options are: ${Object.keys(NUMBER_VALIDATORS).join(", ")}`,
      );
    }
  }
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "number", options },
    (_, value) => {
      if (!isNumeric(value)) {
        throw new TypeError(
          `expected field ${field} to be a decimal, integer, or float, got: ${String(value)}`,
        );
      }
      for (const [kind, target] of Object.entries(options)) {
        if (kind === "message" || target === undefined) continue;
        if (!isNumeric(target)) {
          throw new TypeError(
            `expected option ${kind} to be a decimal, integer, or float, got: ${String(target)}`,
          );
        }
        const [passes, message] =
          NUMBER_VALIDATORS[kind as keyof typeof NUMBER_VALIDATORS];
        if (!passes(compareNumbers(value, target as number | string))) {
          return [
            errorFor(field, options, message, {
              validation: "number",
              kind,
              number: target,
            }),
          ];
        }
      }
      return [];
    },
  );
}

function validateConfirmationImpl(
  changeset: AnyChangeset,
  field: string,
  options: MessageOptions & { required?: boolean } = {},
): AnyChangeset {
  const { params } = changeset;
  if (params === null) return changeset;
  const confirmation = `${field}_confirmation`;
  let errors: ChangesetError[] = [];
  if (Object.hasOwn(params, confirmation)) {
    if (params[confirmation] !== params[field]) {
      const [message, meta] = messageOf(
        options,
        "does not match confirmation",
        { validation: "confirmation" },
      );
      errors = [{ field: confirmation, message, meta }];
    }
  } else if (options.required) {
    const [message, meta] = messageOf(options, "can't be blank", {
      validation: "required",
    });
    errors = [{ field: confirmation, message, meta }];
  }
  return update(changeset, {
    validations: [
      { field, validation: "confirmation", options },
      ...changeset.validations,
    ],
    errors: [...errors, ...changeset.errors],
    valid: changeset.valid && errors.length === 0,
  });
}

function validateAcceptanceImpl(
  changeset: AnyChangeset,
  field: string,
  options: MessageOptions = {},
): AnyChangeset {
  const { params } = changeset;
  // Like Ecto, nothing to check without params.
  const cast = params === null ? null : castValue(booleanType, params[field]);
  const accepted = cast === null || (cast.ok && cast.value === true);
  const [message, meta] = messageOf(options, "must be accepted", {
    validation: "acceptance",
  });
  const errors: ChangesetError[] = accepted ? [] : [{ field, message, meta }];
  return update(changeset, {
    validations: [
      { field, validation: "acceptance", options },
      ...changeset.validations,
    ],
    errors: [...errors, ...changeset.errors],
    valid: changeset.valid && errors.length === 0,
  });
}

// Standard Schema (https://standardschema.dev): the interface is copied here,
// as the spec recommends, so no dependency is needed.

/** A validator implementing Standard Schema v1, such as a Zod, Valibot or ArkType schema. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?:
      | { readonly input: Input; readonly output: Output }
      | undefined;
  };
}

/** The result of a Standard Schema validation. */
export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

/** A Standard Schema validation issue. */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?:
    | readonly (PropertyKey | { readonly key: PropertyKey })[]
    | undefined;
}

function validateWithImpl(
  changeset: AnyChangeset,
  field: string,
  validator: StandardSchemaV1,
): AnyChangeset {
  const standard = validator["~standard"];
  return validateChangeImpl(
    changeset,
    field,
    { field, validation: "schema", options: validator },
    (_, value) => {
      const result = standard.validate(value);
      if (result instanceof Promise) {
        throw new TypeError(
          `validateWith needs a synchronous validator; the ${standard.vendor} schema for ${field} is asynchronous`,
        );
      }
      return (result.issues ?? []).map((issue) => [
        field,
        issue.message,
        {
          validation: "schema",
          vendor: standard.vendor,
          path: (issue.path ?? []).map((segment) =>
            typeof segment === "object" ? segment.key : segment,
          ),
        },
      ]);
    },
  );
}

// ---------------------------------------------------------------------------
// Constraints
// ---------------------------------------------------------------------------

export interface ConstraintOptions {
  /** Replaces the default error message. */
  readonly message?: string;
  /** The constraint name, when it differs from the conventional one. */
  readonly name?: string | RegExp;
  /** How `name` is matched against the database's constraint name (default `"exact"`). */
  readonly match?: ConstraintMatch;
}

function sourceOf(changeset: AnyChangeset): string {
  const source = getMeta(changeset.data)?.source;
  if (!source) {
    throw new TypeError(
      "cannot add a constraint to a changeset whose data has no schema source",
    );
  }
  return source;
}

function addConstraint(
  changeset: AnyChangeset,
  type: ConstraintType,
  name: string | RegExp,
  match: ConstraintMatch,
  field: string,
  errorMessage: string,
  errorType: string,
): AnyChangeset {
  if (!["exact", "suffix", "prefix"].includes(match)) {
    throw new TypeError(
      `invalid match type: ${match}. Allowed match types: exact, suffix, prefix`,
    );
  }
  if (name instanceof RegExp && match !== "exact") {
    throw new TypeError(
      `a RegExp constraint only allows match "exact", got: ${match}`,
    );
  }
  return update(changeset, {
    constraints: [
      { type, constraint: name, match, field, errorMessage, errorType },
      ...changeset.constraints,
    ],
  });
}

function uniqueConstraintImpl(
  changeset: AnyChangeset,
  fieldOrFields: string | readonly string[],
  options: ConstraintOptions & { errorKey?: string } = {},
): AnyChangeset {
  const fields =
    typeof fieldOrFields === "string" ? [fieldOrFields] : [...fieldOrFields];
  const [first] = fields;
  if (first === undefined)
    throw new TypeError("uniqueConstraint needs at least one field");
  const name =
    options.name ?? [sourceOf(changeset), ...fields, "index"].join("_");
  return addConstraint(
    changeset,
    "unique",
    name,
    options.match ?? "exact",
    options.errorKey ?? first,
    options.message ?? "has already been taken",
    "unique",
  );
}

function foreignKeyConstraintImpl(
  changeset: AnyChangeset,
  field: string,
  options: ConstraintOptions = {},
): AnyChangeset {
  return addConstraint(
    changeset,
    "foreignKey",
    options.name ?? `${sourceOf(changeset)}_${field}_fkey`,
    options.match ?? "exact",
    field,
    options.message ?? "does not exist",
    "foreign",
  );
}

function checkConstraintImpl(
  changeset: AnyChangeset,
  field: string,
  options: ConstraintOptions = {},
): AnyChangeset {
  if (options.name === undefined)
    throw new TypeError("checkConstraint needs the constraint name");
  return addConstraint(
    changeset,
    "check",
    options.name,
    options.match ?? "exact",
    field,
    options.message ?? "is invalid",
    "check",
  );
}

function exclusionConstraintImpl(
  changeset: AnyChangeset,
  field: string,
  options: ConstraintOptions = {},
): AnyChangeset {
  return addConstraint(
    changeset,
    "exclusion",
    options.name ?? `${sourceOf(changeset)}_${field}_exclusion`,
    options.match ?? "exact",
    field,
    options.message ?? "violates an exclusion constraint",
    "exclusion",
  );
}

// ---------------------------------------------------------------------------
// Repo hooks
// ---------------------------------------------------------------------------

function prepareChangesImpl(
  changeset: AnyChangeset,
  fn: PrepareFn<object>,
): AnyChangeset {
  return update(changeset, { prepare: [...changeset.prepare, fn] });
}

/** Ecto's default lock incrementer: wraps to 1 past the largest 32-bit signed integer. */
function incrementWithRollover(value: number): number {
  return value >= 2_147_483_647 ? 1 : value + 1;
}

function optimisticLockImpl(
  changeset: AnyChangeset,
  field: string,
  incrementer: (value: number) => number = incrementWithRollover,
): AnyChangeset {
  const current = changeset.getField(field);
  // Apply the increment only inside Repo, so the lock change is not tracked
  // permanently.
  const prepared = update(changeset, {
    prepare: [
      ...changeset.prepare,
      (cs: AnyChangeset) =>
        update(cs, {
          changes: { ...cs.changes, [field]: incrementer(current) },
        }),
    ],
  });
  if (current === null || current === undefined) return prepared;
  return update(prepared, {
    filters: { ...prepared.filters, [field]: current },
  });
}
