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

import { inspect } from "node:util";
import { NoPrimaryKeyValueError } from "./errors.ts";
import type { Repo } from "./repo.ts";
import {
  type AnyEmbeddedSchema,
  type AnyField,
  type AnyRecordSchema,
  type EmbedType,
  Field,
  getMeta,
  isEmbedType,
  type Meta,
  type meta,
  putMeta,
  schemaName,
} from "./schema.ts";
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

/** Whether `T` is `any`. */
type IsAny<T> = 0 extends 1 & T ? true : false;

/** `V` if it is a record of an embedded schema, else `never`. */
type EmbeddedRecord<V> = V extends object
  ? typeof meta extends keyof V
    ? NonNullable<V[typeof meta]> extends Meta<infer S>
      ? S["source"] extends null
        ? V
        : never
      : never
    : never
  : never;

/** The record type of an embed field's value, or `never` if the field is not an embed. */
export type EmbedRecord<V> =
  IsAny<V> extends true
    ? never
    : NonNullable<V> extends readonly (infer E)[]
      ? EmbeddedRecord<E>
      : EmbeddedRecord<NonNullable<V>>;

/** The embed fields of `D`: those holding records of an embedded schema. */
export type EmbedKey<D> = {
  [K in Key<D>]: [EmbedRecord<D[K]>] extends [never] ? never : K;
}[Key<D>];

/**
 * What `changes` holds for a field of type `V`: the value itself, or for an
 * embed the changesets of its records (Ecto keeps relation changes as
 * changesets).
 */
export type ChangeValue<V> = [EmbedRecord<V>] extends [never]
  ? V
  : NonNullable<V> extends readonly unknown[]
    ? readonly Changeset<EmbedRecord<V>>[]
    : Changeset<EmbedRecord<V>> | (null extends V ? null : never);

/** The `changes` of a changeset over `D`. */
export type Changes<D> = { readonly [K in keyof D]?: ChangeValue<D[K]> };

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
  readonly repoOptions: RepoOptions;
}

/**
 * Options a changeset gives the Repo that writes it (Ecto's `repo_opts`),
 * under the options given to the Repo call. `castEmbed` sets `force`, so
 * that `repo.update` writes a changed embed.
 */
export interface RepoOptions {
  /** Update even without changes, e.g. to bump `updated_at` (see `UpdateOptions.force`). */
  readonly force?: boolean;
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
  /** Options for the Repo that writes the changeset (Ecto's `repo_opts`). */
  readonly repoOptions: RepoOptions;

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
    this.repoOptions = Object.freeze({ ...fields.repoOptions });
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

  /**
   * The change for `field` if there is one, else its value in the data
   * (Ecto's `get_field`). The change of an embed is applied: this gives its
   * records, not their changesets.
   */
  getField<K extends Key<D>>(field: K): D[K] {
    const type = ensureField(this, field);
    return Object.hasOwn(this.changes, field)
      ? (changeAsField(type, this.changes[field]) as D[K])
      : dataField(this.data, field);
  }

  /**
   * The change for `field`, or `undefined` if it is unchanged (Ecto's
   * `get_change`). For an embed, the change is its records' changesets.
   */
  getChange<K extends Key<D>>(field: K): ChangeValue<D[K]> | undefined {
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
    const type = ensureField(this, field);
    return Object.hasOwn(this.changes, field)
      ? {
          from: "changes",
          value: changeAsField(type, this.changes[field]) as D[K],
        }
      : { from: "data", value: dataField(this.data, field) };
  }

  /**
   * Whether `field` changed (Ecto's `changed?`), optionally to or from a given
   * value. An embed changed when one of its changesets is not an update
   * without changes; it takes no `to` or `from`.
   */
  changed<K extends Key<D>>(
    field: K,
    options: { readonly to?: D[K]; readonly from?: D[K] } = {},
  ): boolean {
    const type = ensureField(this, field);
    if (!Object.hasOwn(this.changes, field)) return false;
    if (isEmbedType(type)) {
      if (Object.keys(options).length > 0)
        throw new TypeError("invalid options for embed field");
      const relationChanged = (change: unknown): boolean =>
        !isChangeset(change) ||
        change.action !== "update" ||
        Object.keys(change.changes).length > 0;
      const change = this.changes[field];
      return Array.isArray(change)
        ? change.some(relationChanged)
        : relationChanged(change);
    }
    if ("to" in options && !equalValues(type, this.changes[field], options.to))
      return false;
    if ("from" in options && !equalValues(type, this.data[field], options.from))
      return false;
    return true;
  }

  /**
   * Whether `field` is `null` or empty, counting changes (Ecto's
   * `field_missing?`). A `t.embedsMany` field is never missing, as `[]` is
   * not empty: give `castEmbed` the `required` option instead.
   */
  fieldMissing(field: Key<D>): boolean {
    warnIfEmbedsMany(this, field);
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
  change(changes: ChangeInputs<D> = {}): Changeset<D> {
    return change(this, changes);
  }

  /**
   * Puts a change without casting it (Ecto's `put_change`). A value equal to
   * the one in the data removes the change instead. On an embed field it is
   * `putEmbed`.
   */
  putChange<K extends Key<D>>(
    field: K,
    value: ChangeInput<D[K]>,
  ): Changeset<D> {
    return putChangeImpl(this, field, value);
  }

  /**
   * Puts a change even when it equals the data (Ecto's `force_change`).
   * Embeds are changed with `putEmbed` instead.
   */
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
    fn: (value: ChangeValue<D[K]>) => ChangeInput<D[K]>,
  ): Changeset<D> {
    return updateChangeImpl(this, field, fn as never);
  }

  // -------------------------------------------------------------------------
  // Embeds
  // -------------------------------------------------------------------------

  /**
   * Casts the params of an embed field (Ecto's `cast_embed`): the params
   * given to `cast` under the field's name, turned into a changeset for each
   * embedded record by the `with` function, by default the embedded schema's
   * `static changeset(record, params)`. The changesets go in `changes`, and
   * the parent is valid only while they are.
   *
   * A record in the data is updated when the params give its primary key,
   * and replaced otherwise, as the embed's `onReplace` says. `t.embedsMany`
   * params are a list, or an object keyed by position (`{ "0": {…}, "1":
   * {…} }`, as HTML forms send them).
   *
   * ```ts
   * cast(User.new(), params, ["name"])
   *   .castEmbed("address", { required: true })
   *   .castEmbed("phones", { with: Phone.changeset });
   * ```
   */
  castEmbed<K extends EmbedKey<D>>(
    field: K,
    options: CastEmbedOptions<EmbedRecord<D[K]>> = {},
  ): Changeset<D> {
    return castEmbedImpl(this, field, options as CastEmbedOptions);
  }

  /**
   * Puts the records of an embed field (Ecto's `put_embed`): records,
   * changesets of them, or objects of their fields (`null` empties a
   * `t.embedsOne`). Records the field had and the value leaves out are
   * replaced as the embed's `onReplace` says.
   */
  putEmbed<K extends EmbedKey<D>>(
    field: K,
    value: EmbedInput<D[K]>,
  ): Changeset<D> {
    return putEmbedImpl(this, field, value);
  }

  /**
   * The records of an embed field, changes included (Ecto's `get_embed`):
   * as changesets (the default), unchanged records wrapped by `change`, or
   * as records, like `getField`.
   */
  getEmbed<K extends EmbedKey<D>>(
    field: K,
    as?: "changeset",
  ): ChangeValue<D[K]>;
  getEmbed<K extends EmbedKey<D>>(field: K, as: "record"): D[K];
  getEmbed(field: EmbedKey<D>, as: "changeset" | "record" = "changeset") {
    if (as === "record") {
      embedTypeOf(this, field, "getEmbed");
      return this.getField(field);
    }
    return getEmbedImpl(this, field);
  }

  // -------------------------------------------------------------------------
  // Applying
  // -------------------------------------------------------------------------

  /**
   * The data with the changes applied, whether valid or not (Ecto's
   * `apply_changes`). The changes of embeds are applied too.
   */
  applyChanges(): D {
    const changes: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(this.changes)) {
      const type = this.types[field];
      // As Ecto, a change for a field without a type is left out.
      if (type) changes[field] = changeAsField(type, value);
    }
    const applied = Object.assign(
      Object.create(Object.getPrototypeOf(this.data)),
      this.data,
      changes,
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
   *
   * The errors of embeds nest: a `t.embedsOne` gives the errors of its
   * record, and a `t.embedsMany` a list with the errors of each record
   * (`{}` for a valid one), in place of the field's own errors. An embed
   * without errors is left out.
   */
  traverseErrors<R = string>(
    fn: (
      error: ChangesetError,
      // biome-ignore lint/suspicious/noExplicitAny: the changeset of an embed too
      changeset: Changeset<any>,
    ) => R = interpolate as never,
  ): TraversedErrors<D, R> {
    return traverseErrorsImpl(this, fn) as TraversedErrors<D, R>;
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
      value: NonNullable<ChangeValue<D[K]>>,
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

/**
 * As Ecto, a record shows as `#source<>` (an embedded record by its schema's
 * name); plain data shows in full.
 */
function inspectData(data: object): unknown {
  const found = getMeta(data);
  if (found === undefined) return data;
  const name = found.source ?? schemaName(found.schema);
  return { [inspectCustom]: () => `#${name}<>` };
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
  return schemaTypes(meta.schema);
}

/** The type of each field of a schema. */
function schemaTypes(schema: AnyRecordSchema): Types {
  const types: Record<string, Type<unknown>> = {};
  for (const [name, field] of Object.entries(schema.fields)) {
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
    repoOptions: {},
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
    if (isEmbedType(type))
      throw new Error(
        `casting embeds with cast for ${field} field is not supported, use castEmbed instead`,
      );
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
  changes: ChangeInputs<D> = {},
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
  // As Ecto's put_change, an embed's change goes through put_embed.
  if (isEmbedType(type)) return putEmbedImpl(changeset, field, value);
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
  if (isEmbedType(ensureField(changeset, field)))
    throw new Error(
      "changing embeds with forceChange is not supported, use putEmbed instead",
    );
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

// ---------------------------------------------------------------------------
// Embeds (Ecto.Changeset.Relation)
// ---------------------------------------------------------------------------

/** The function `castEmbed` makes a changeset of an embedded record with. */
export type EmbedWith<E extends object> = (
  record: E,
  params: Readonly<Record<string, unknown>>,
  /** The record's position in the params of a `t.embedsMany`. */
  position: number,
) => Changeset<E>;

/** The options of `castEmbed`. */
// biome-ignore lint/suspicious/noExplicitAny: records of any embedded schema
export interface CastEmbedOptions<E extends object = any> {
  /**
   * Makes the changeset of a record from its params; by default the
   * embedded schema's `static changeset(record, params)`. The record is the
   * one in the data, or a new one. For a `t.embedsMany`, a function of three
   * parameters also gets the record's position in the params. Its `length`
   * decides, as the arity does in Ecto: a third parameter with a default
   * value, or a rest parameter, does not count.
   */
  readonly with?: EmbedWith<E>;
  /** Adds an error when the embed is empty: `null`, or no records. */
  readonly required?: boolean;
  /** Replaces `"can't be blank"`, the message of `required`. */
  readonly requiredMessage?: Message;
  /** Replaces `"is invalid"`, the message when the params are not an object (or a list). */
  readonly invalidMessage?: Message;
  /**
   * Whether `repo.update` writes the parent when the embed changed, even if
   * nothing else did (default `true`), by setting `repoOptions.force`.
   */
  readonly forceUpdateOnChange?: boolean;
  /**
   * For a `t.embedsMany`: the param that lists, in order, the keys of the
   * indexed params to put first; a key without params adds a new record
   * (Ecto's `:sort_param`).
   */
  readonly sortParam?: string;
  /** For a `t.embedsMany`: the param that lists the keys of the indexed params to drop (Ecto's `:drop_param`). */
  readonly dropParam?: string;
}

/** What `putChange` takes for a field of type `V`: for an embed, what `putEmbed` takes. */
export type ChangeInput<V> = [EmbedRecord<V>] extends [never]
  ? V
  : EmbedInput<V>;

/** What `change` takes: the fields of `D`, and what `putEmbed` takes for its embeds. */
export type ChangeInputs<D> = { readonly [K in keyof D]?: ChangeInput<D[K]> };

/** What `putEmbed` takes for an embed field of type `V`. */
export type EmbedInput<V> =
  NonNullable<V> extends readonly unknown[]
    ? readonly (Changeset<EmbedRecord<V>> | Partial<EmbedRecord<V>>)[]
    :
        | Changeset<EmbedRecord<V>>
        | Partial<EmbedRecord<V>>
        | (null extends V ? null : never);

/** The errors `traverseErrors` gives for a field of type `V`. */
export type FieldErrors<V, R> = [EmbedRecord<V>] extends [never]
  ? R[]
  : NonNullable<V> extends readonly unknown[]
    ? R[] | TraversedErrors<EmbedRecord<V>, R>[]
    : R[] | TraversedErrors<EmbedRecord<V>, R>;

/** What `traverseErrors` returns: each field's messages, nested for embeds. */
export type TraversedErrors<D, R = string> = {
  [K in Key<D>]?: FieldErrors<D[K], R>;
} & Readonly<Record<string, unknown>>;

/** The result of casting or changing an embed (Ecto's `{:ok, change, valid?}`, `:ignore` or `:error`). */
type RelationResult =
  | {
      readonly value: AnyChangeset | readonly AnyChangeset[] | null;
      readonly valid: boolean;
    }
  | typeof IGNORE
  | typeof INVALID;

const IGNORE: unique symbol = Symbol("ignore");
const INVALID: unique symbol = Symbol("invalid");

/** Makes the changeset of one record: Ecto's `do_cast` or `do_change`. */
type RelationStep = (
  value: unknown,
  current: object | null,
  allowed: readonly Action[],
  position: number | null,
) => AnyChangeset | typeof INVALID;

/** An embed field of a changeset, with what Ecto keeps in its `Ecto.Embedded`. */
interface Relation {
  readonly field: string;
  readonly type: EmbedType;
  readonly related: AnyEmbeddedSchema;
  /** The parent, for messages. */
  readonly owner: string;
}

function relationOf(
  changeset: AnyChangeset,
  field: string,
  doing: string,
): Relation {
  const type = embedTypeOf(changeset, field, doing);
  const parent = getMeta(changeset.data);
  return {
    field,
    type,
    related: type.related,
    owner: parent ? schemaName(parent.schema) : "the changeset's data",
  };
}

function embedTypeOf(
  changeset: AnyChangeset,
  field: string,
  doing: string,
): EmbedType {
  const type = ensureField(changeset, field);
  if (!isEmbedType(type))
    throw new TypeError(
      `expected ${field} to be an embed in ${doing}, got a field of type ${inspect(type.type)}`,
    );
  return type;
}

/** The type in the metadata of an embed's "is invalid" error. */
function expectedType(relation: Relation): PrimitiveType {
  return relation.type.cardinality === "one" ? "map" : ["array", "map"];
}

function castEmbedImpl(
  changeset: AnyChangeset,
  field: string,
  options: CastEmbedOptions,
): AnyChangeset {
  if (typeof options !== "object" || options === null)
    throw new TypeError("castEmbed expects options to be an object");
  for (const key of Object.keys(options)) {
    if (!castEmbedOptions.has(key))
      throw new TypeError(`unknown option ${key} for castEmbed`);
  }
  const relation = relationOf(changeset, field, "castEmbed");
  const params = changeset.params ?? {};
  let base = changeset;
  if (options.required)
    base = update(base, { required: [field, ...base.required] });
  const withFn = options.with ?? defaultWith(relation.related);
  if (typeof withFn !== "function")
    throw new TypeError(
      `the with option of castEmbed must be a function, got: ${inspect(withFn)}`,
    );
  const sort = paramOption(params, options.sortParam);
  const drop = paramOption(params, options.dropParam);

  if (
    !(
      Object.hasOwn(params, field) ||
      Array.isArray(sort) ||
      Array.isArray(drop)
    )
  )
    return missingRelation(base, relation, options);

  // As Ecto, the params are cast against the data, not earlier changes.
  const original = dataField(base.data, field);
  const value = castParams(relation, params[field] ?? null, sort, drop);
  const result = relationCast(relation, value, original, withFn);
  if (result === INVALID) {
    const [message, meta] = messageOf(
      { message: options.invalidMessage },
      "is invalid",
      { validation: "embed", type: expectedType(relation) },
    );
    return update(base, {
      errors: [{ field, message, meta }, ...base.errors],
      valid: false,
    });
  }
  if (result === IGNORE || sameAsOriginal(result.value, original))
    return missingRelation(base, relation, options);
  const changed = update(base, {
    changes: { ...base.changes, [field]: result.value },
    valid: base.valid && result.valid,
    repoOptions:
      options.forceUpdateOnChange === false
        ? base.repoOptions
        : { ...base.repoOptions, force: true },
  });
  return missingRelation(changed, relation, options);
}

const castEmbedOptions: ReadonlySet<string> = new Set([
  "with",
  "required",
  "requiredMessage",
  "invalidMessage",
  "forceUpdateOnChange",
  "sortParam",
  "dropParam",
]);

/** Ecto's `opts_key_from_params`: the value of the param an option names. */
function paramOption(
  params: Readonly<Record<string, unknown>>,
  name: string | undefined,
): unknown {
  return name === undefined ? null : (params[name] ?? null);
}

/** Ecto's `cast_params`: a list of params from an indexed object, sorted and dropped. */
function castParams(
  relation: Relation,
  value: unknown,
  sort: unknown,
  drop: unknown,
): unknown {
  if (relation.type.cardinality === "one") {
    if (sort !== null)
      throw new TypeError("sortParam is not supported for t.embedsOne");
    if (drop !== null)
      throw new TypeError("dropParam is not supported for t.embedsOne");
    return value;
  }
  const lists = Array.isArray(sort) || Array.isArray(drop);
  if (value === null && lists) value = {};
  if (!isPlainObject(value) || getMeta(value) !== undefined) return value;
  const dropped = new Set(Array.isArray(drop) ? drop.map(String) : []);
  const pending = new Map(Object.entries(value));
  const sorted: unknown[] = [];
  if (Array.isArray(sort)) {
    for (const key of sort.map(String)) {
      if (dropped.has(key)) continue;
      // As Ecto, a key without params adds a new record.
      sorted.push(pending.get(key) ?? {});
      pending.delete(key);
    }
  }
  const rest = [...pending]
    .filter(([key]) => !dropped.has(key))
    .map(([key, params]) => [indexOf(key), params] as const)
    .sort(([a], [b]) => compareKeys(a, b))
    .map(([, params]) => params);
  return [...sorted, ...rest];
}

/** A key of indexed params: its integer, or the key itself (Ecto's `key_as_int`). */
function indexOf(key: string): number | string {
  return /^[+-]?\d+$/.test(key) && key.length < 32 ? Number(key) : key;
}

/** Erlang's term order for the keys: numbers before strings. */
function compareKeys(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Ecto's `missing_relation`: the `required` error. */
function missingRelation(
  changeset: AnyChangeset,
  relation: Relation,
  options: CastEmbedOptions,
): AnyChangeset {
  if (!options.required) return changeset;
  const { field } = relation;
  const current = Object.hasOwn(changeset.changes, field)
    ? changeset.changes[field]
    : dataField(changeset.data, field);
  if (!relationEmpty(current)) return changeset;
  const [message, meta] = messageOf(
    { message: options.requiredMessage },
    "can't be blank",
    { validation: "required" },
  );
  return update(changeset, {
    errors: [{ field, message, meta }, ...changeset.errors],
    valid: false,
  });
}

/** Ecto's `Relation.empty?`: `null`, or no records that are kept. */
function relationEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      isChangeset(item) &&
      (item.action === "replace" || item.action === "delete"),
  );
}

/** Whether a change leaves the embed as it was: Ecto's `change != original`. */
function sameAsOriginal(value: unknown, original: unknown): boolean {
  if (value === null) return original === null || original === undefined;
  return (
    Array.isArray(value) &&
    value.length === 0 &&
    Array.isArray(original) &&
    original.length === 0
  );
}

/** The default `with`: the embedded schema's `static changeset` (Ecto's `on_cast_default`). */
function defaultWith(related: AnyEmbeddedSchema): EmbedWith<object> {
  return (record, params) => {
    const fn = (related as { changeset?: unknown }).changeset;
    if (typeof fn !== "function")
      throw new TypeError(
        `embedded schema ${schemaName(related)} has no static changeset(record, params), ` +
          "which castEmbed uses by default: define one, or give castEmbed a with function",
      );
    return fn.call(related, record, params);
  };
}

/** Ecto's `Relation.cast`. */
function relationCast(
  relation: Relation,
  params: unknown,
  current: unknown,
  withFn: EmbedWith<object>,
): RelationResult {
  const { cardinality } = relation.type;
  if (cardinality === "one" && params === null)
    return castOneToNull(relation, current);
  const pks = relation.related.primaryKey;
  const step: RelationStep = (value, struct, allowed, position) => {
    if (struct === null) {
      const built = applyWith(
        relation,
        withFn,
        relation.related.new(),
        value,
        position,
      );
      return checkAction(putNewAction(built, "insert"), allowed);
    }
    if (value === null) return onReplace(relation, struct);
    const changed = applyWith(relation, withFn, struct, value, position);
    return checkAction(putNewAction(changed, "update"), allowed);
  };
  return castOrChange(
    relation,
    params,
    current,
    dataPk(pks),
    paramPk(relation),
    step,
  );
}

/** Setting a `t.embedsOne` to `null`: the current record is replaced. */
function castOneToNull(relation: Relation, current: unknown): RelationResult {
  if (current !== null && current !== undefined) {
    if (onReplace(relation, current as object) === INVALID) return INVALID;
  }
  return { value: null, valid: true };
}

/** Ecto's `apply_on_cast`. */
function applyWith(
  relation: Relation,
  withFn: EmbedWith<object>,
  record: object,
  params: unknown,
  position: number | null,
): AnyChangeset {
  let result: unknown;
  if (withFn.length >= 3) {
    if (relation.type.cardinality === "one")
      throw new TypeError(
        `invalid with function for embed ${relation.field} of cardinality one: ` +
          "expected a function of two parameters",
      );
    result = withFn(
      record,
      params as Record<string, unknown>,
      position as number,
    );
  } else {
    result = (withFn as (record: object, params: unknown) => unknown)(
      record,
      params,
    );
  }
  if (!isChangeset(result))
    throw new TypeError(
      `the with function of castEmbed for ${relation.field} must return a changeset, got: ${inspect(result)}`,
    );
  return result;
}

/** Ecto's `Relation.change`: put records, changesets or fields of records. */
function relationChange(
  relation: Relation,
  value: unknown,
  current: unknown,
): RelationResult {
  if (relation.type.cardinality === "one" && value === null)
    return castOneToNull(relation, current);
  const pks = dataPk(relation.related.primaryKey);
  const step: RelationStep = (item, struct, allowed, position) =>
    doChange(relation, item, struct, allowed, position);
  return castOrChange(relation, value, current, pks, pks, step);
}

function doChange(
  relation: Relation,
  value: unknown,
  current: object | null,
  allowed: readonly Action[],
  position: number | null,
): AnyChangeset | typeof INVALID {
  const record = isChangeset(value) || isRecord(value);
  if (record && current === null) {
    // A new record. Embedded records have no state in Ecto, so this is an
    // insert unless the changeset says otherwise, whatever the record's meta.
    const changeset = assertRelated(relation, toChangeset(value as object));
    return putNewAction(changeset, "insert");
  }
  if (value === null) return onReplace(relation, current as object);
  if (record) {
    const changeset = assertRelated(relation, toChangeset(value as object));
    return checkAction(putNewAction(changeset, "update"), allowed);
  }
  // As Ecto with a struct of another kind: only a plain object gives fields.
  if (!isPlainObject(value))
    throw new TypeError(
      `expected changeset data to be a record of ${schemaName(relation.related)}, ` +
        `got: ${inspect(value)}`,
    );
  // The fields of a record: a change of the current one, or of a new one.
  const changeset = change(current ?? relation.related.new(), value as object);
  return doChange(
    relation,
    putNewAction(changeset, current === null ? "insert" : "update"),
    current,
    allowed,
    position,
  );
}

function isRecord(value: unknown): value is object {
  return (
    typeof value === "object" && value !== null && getMeta(value) !== undefined
  );
}

function toChangeset(value: object): AnyChangeset {
  return isChangeset(value) ? value : change(value);
}

function assertRelated(
  relation: Relation,
  changeset: AnyChangeset,
): AnyChangeset {
  if (getMeta(changeset.data)?.schema !== relation.related)
    throw new TypeError(
      `expected changeset data to be a record of ${schemaName(relation.related)}, ` +
        `got: ${inspect(changeset.data)}`,
    );
  return changeset;
}

function putNewAction(changeset: AnyChangeset, action: Action): AnyChangeset {
  return changeset.action === null ? update(changeset, { action }) : changeset;
}

/** Ecto's `check_action!`: a changeset cannot do what the embed does not allow. */
function checkAction(
  changeset: AnyChangeset,
  allowed: readonly Action[],
): AnyChangeset {
  const { action } = changeset;
  if (action === null || allowed.includes(action) || action === "ignore")
    return changeset;
  const data = inspect(changeset.data);
  if (action === "insert")
    throw new Error(
      `cannot insert related ${data} because it is already in the embed`,
    );
  if (action === "replace")
    throw new Error(
      `cannot replace related ${data}. This typically happens when you call putEmbed ` +
        "with the result of an earlier putEmbed or castEmbed, which is not supported: " +
        "change an embed once per changeset, so that its changes can be tracked",
    );
  throw new Error(
    `cannot ${action} related ${data} because it is not the record currently in the embed: ` +
      "a record is updated through its embed only when the params give its primary key",
  );
}

/** Ecto's `Relation.on_replace`: what happens to a record a new value replaces. */
function onReplace(
  relation: Relation,
  current: object,
): AnyChangeset | typeof INVALID {
  switch (relation.type.onReplace) {
    case "markAsInvalid":
      return INVALID;
    case "raise":
      throw new Error(
        `you are attempting to change embed ${relation.field} of ${relation.owner}, ` +
          'but the onReplace option of this embed is "raise".\n\n' +
          "By default it is not possible to replace or delete embedded records " +
          "with castEmbed or putEmbed. Therefore ekto requires the params to have " +
          `the primary keys (ids) of the records currently in ${relation.field}.\n\n` +
          "If you want to replace records, or delete the ones the params leave out, " +
          'set the onReplace option of the embed ("delete", "markAsInvalid", or ' +
          '"update" for t.embedsOne).\n\n' +
          "If you do not want records replaced or deleted, only updated, make sure that:\n\n" +
          "  * the params of a record you update include its primary key, and\n" +
          "  * all the records of a t.embedsMany are given on update.",
      );
    default:
      return putNewAction(toChangeset(current), "replace");
  }
}

/** Ecto's `raise_if_updating_with_struct!`. */
function assertNotRecord(relation: Relation, value: unknown): true {
  if (isChangeset(value) || isRecord(value))
    throw new Error(
      `the onReplace option of embed ${relation.field} of ${relation.owner} is "update", ` +
        'but it was given a record or a changeset. With "update", the record can only be ' +
        "updated, with an object of its fields, or set to null.\n\n" +
        `Got: ${inspect(value)}`,
    );
  return true;
}

type PkFn = (value: unknown) => unknown[];

/** The primary key of a record, a changeset's data, or an object of fields (Ecto's `data_pk`). */
function dataPk(pks: readonly string[]): PkFn {
  return (value) => {
    const source = (isChangeset(value) ? value.data : value) as Record<
      string,
      unknown
    >;
    return pks.map((pk) => source[pk] ?? null);
  };
}

/** The primary key in params, cast where it can be (Ecto's `param_pk`). */
function paramPk(relation: Relation): PkFn {
  const { related } = relation;
  return (params) =>
    related.primaryKey.map((pk) => {
      const original = (params as Record<string, unknown>)[pk] ?? null;
      const result = castValue((related.fields[pk] as AnyField).type, original);
      return result.ok ? result.value : original;
    });
}

/** The primary key of a changeset, counting its changes (Ecto's `change_pk`). */
function changePk(pks: readonly string[], changeset: AnyChangeset): unknown[] {
  return pks.map((pk) =>
    Object.hasOwn(changeset.changes, pk)
      ? changeset.changes[pk]
      : changeset.data[pk],
  );
}

function pkKey(values: readonly unknown[]): string {
  return JSON.stringify(values);
}

function missingPks(values: readonly unknown[]): boolean {
  return (
    values.length === 0 ||
    values.some((value) => value === null || value === undefined)
  );
}

/** Ecto's `allowed_actions`: a record with a primary key cannot be inserted again. */
function allowedActions(values: readonly unknown[]): readonly Action[] {
  return values.every((value) => value === null || value === undefined)
    ? ["insert", "update", "delete"]
    : ["update", "delete"];
}

/** Ecto's `skip?`: an update that changes nothing. */
function skip(changeset: AnyChangeset): boolean {
  return (
    changeset.valid &&
    changeset.action === "update" &&
    Object.keys(changeset.changes).length === 0
  );
}

/** Ecto's `cast_or_change`. */
function castOrChange(
  relation: Relation,
  value: unknown,
  current: unknown,
  currentPks: PkFn,
  newPks: PkFn,
  step: RelationStep,
): RelationResult {
  if (relation.type.cardinality === "one") {
    if (typeof value !== "object" || Array.isArray(value)) return INVALID;
    return singleChange(
      relation,
      value,
      current as object | null,
      currentPks,
      newPks,
      step,
    );
  }
  if (!Array.isArray(value)) return INVALID;
  const records = (current ?? []) as readonly object[];
  if (value.length === 0 && records.length === 0)
    return { value: [], valid: true };
  return manyChanges(relation, value, records, currentPks, newPks, step);
}

function singleChange(
  relation: Relation,
  value: object | null,
  current: object | null,
  currentPks: PkFn,
  newPks: PkFn,
  step: RelationStep,
): RelationResult {
  if (value === null)
    return stepOne(step, null, current, ["update", "delete"], false);
  if (current === null) return stepOne(step, value, null, ["insert"], false);
  const pkValues = newPks(value);
  if (
    (pkValues.length > 0 && deepEqual(pkValues, currentPks(current))) ||
    (relation.type.onReplace === "update" && assertNotRecord(relation, value))
  )
    return stepOne(step, value, current, allowedActions(pkValues), true);
  if (onReplace(relation, current) === INVALID) return INVALID;
  return stepOne(step, value, null, ["insert"], false);
}

function stepOne(
  step: RelationStep,
  value: object | null,
  current: object | null,
  allowed: readonly Action[],
  skippable: boolean,
): RelationResult {
  const changeset = step(value, current, allowed, null);
  if (changeset === INVALID) return INVALID;
  if (changeset.action === "ignore") return IGNORE;
  if (skippable && skip(changeset)) return IGNORE;
  return { value: changeset, valid: changeset.valid };
}

/** Ecto's `map_changes` for a `t.embedsMany`. */
function manyChanges(
  relation: Relation,
  values: readonly unknown[],
  records: readonly object[],
  currentPks: PkFn,
  newPks: PkFn,
  step: RelationStep,
): RelationResult {
  const pks = relation.related.primaryKey;
  // The current records by primary key; those without one by position.
  const current = new Map<string, object>();
  const ordered: string[] = [];
  for (const record of records) {
    const values = currentPks(record);
    ordered.push(pkKey(values));
    current.set(
      values.length === 0 ? `#${current.size}` : pkKey(values),
      record,
    );
  }
  if (current.size !== records.length)
    process.emitWarning(
      `found duplicate primary keys for embed ${relation.field} in ${relation.owner}. ` +
        "In case of duplicate ids, only the last entry with the same id will be kept. " +
        `Make sure that all entries in ${relation.field} have an id and the ids are unique between them`,
    );
  let next = 0;
  const popOrdered = (key: string) => {
    if (ordered[next] === key) next++;
  };
  const unique = new Set<string>();
  const changesets: AnyChangeset[] = [];
  let valid = true;
  let skipAll = true;
  for (const [position, value] of values.entries()) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return INVALID;
    const pkValues = newPks(value);
    const found = current.get(pkKey(pkValues)) ?? null;
    if (found !== null) current.delete(pkKey(pkValues));
    const allowed =
      found === null ? (["insert"] as const) : allowedActions(pkValues);
    let changeset = step(value, found, allowed, position);
    if (changeset === INVALID) return INVALID;
    if (changeset.action === "ignore") {
      popOrdered(pkKey(pkValues));
      continue;
    }
    const changed = changePk(pks, changeset);
    const key = pkKey(changed);
    if (!missingPks(changed) && unique.has(key)) {
      for (const pk of pks)
        changeset = addErrorImpl(changeset, pk, "has already been taken");
    }
    changesets.push(changeset);
    valid &&= changeset.valid;
    skipAll = found !== null && skipAll && skip(changeset);
    unique.add(key);
    popOrdered(key);
  }
  skipAll &&= next === ordered.length;
  // The records left out are replaced; as Ecto, their changesets come first.
  for (const record of current.values()) {
    const changeset = step(null, record, ["update", "delete"], null);
    if (changeset === INVALID) return INVALID;
    valid &&= changeset.valid;
    changesets.unshift(changeset);
    skipAll = false;
  }
  if (skipAll) return IGNORE;
  return { value: changesets, valid };
}

function putEmbedImpl(
  changeset: AnyChangeset,
  field: string,
  value: unknown,
): AnyChangeset {
  const relation = relationOf(changeset, field, "putEmbed");
  const original = dataField(changeset.data, field);
  const result = relationChange(relation, value, original);
  if (result === INVALID)
    return update(changeset, {
      errors: [
        {
          field,
          message: "is invalid",
          meta: { type: expectedType(relation) },
        },
        ...changeset.errors,
      ],
      valid: false,
    });
  const changes = { ...changeset.changes };
  if (result === IGNORE || sameAsOriginal(result.value, original)) {
    delete changes[field];
    return update(changeset, { changes });
  }
  changes[field] = result.value;
  return update(changeset, { changes, valid: changeset.valid && result.valid });
}

function getEmbedImpl(changeset: AnyChangeset, field: string): unknown {
  embedTypeOf(changeset, field, "getEmbed");
  const existing = Object.hasOwn(changeset.changes, field)
    ? changeset.changes[field]
    : dataField(changeset.data, field);
  if (existing === null || existing === undefined) return null;
  if (Array.isArray(existing))
    return existing.map((item: object) => toChangeset(item));
  return toChangeset(existing as object);
}

/** A field's change as its value: an embed's changesets applied (Ecto's `change_as_field`). */
function changeAsField(type: Type<unknown>, value: unknown): unknown {
  if (!isEmbedType(type)) return value;
  const apply = (changeset: AnyChangeset) =>
    changeset.action === "replace" || changeset.action === "delete"
      ? null
      : changeset.applyChanges();
  if (type.cardinality === "one")
    return value === null || value === undefined
      ? null
      : apply(value as AnyChangeset);
  return (value as readonly AnyChangeset[])
    .map(apply)
    .filter((record) => record !== null);
}

/** Warns, as Ecto, that `validateRequired` and `fieldMissing` mean nothing for a `t.embedsMany`. */
function warnIfEmbedsMany(changeset: AnyChangeset, field: string): void {
  const type = ensureField(changeset, field);
  if (isEmbedType(type) && type.cardinality === "many")
    process.emitWarning(
      `attempting to determine the presence of embedsMany field ${field} with ` +
        "validateRequired or fieldMissing, which has no effect. You can give " +
        "castEmbed the required option to achieve this.",
    );
}

function traverseErrorsImpl<R>(
  changeset: AnyChangeset,
  fn: (error: ChangesetError, changeset: AnyChangeset) => R,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Like Ecto, walk from the oldest error and prepend, so each field lists
  // its newest error first.
  for (const error of [...changeset.errors].reverse()) {
    const messages = (out[error.field] as R[] | undefined) ?? [];
    messages.unshift(fn(error, changeset));
    out[error.field] = messages;
  }
  // The errors of embeds, in place of the field's own.
  for (const [field, type] of Object.entries(changeset.types)) {
    if (!isEmbedType(type)) continue;
    const value = changeset.changes[field];
    if (value === null || value === undefined) continue;
    if (type.cardinality === "one") {
      const child = traverseErrorsImpl(value as AnyChangeset, fn);
      if (Object.keys(child).length > 0) out[field] = child;
    } else {
      const children = (value as readonly AnyChangeset[]).map((item) =>
        traverseErrorsImpl(item, fn),
      );
      if (children.some((child) => Object.keys(child).length > 0))
        out[field] = children;
    }
  }
  return out;
}

export type ApplyResult<D> =
  | { readonly ok: true; readonly value: D }
  | { readonly ok: false; readonly changeset: Changeset<D & object> };

/** Raised by `applyActionOrThrow` and Repo's `…OrThrow` functions (Ecto.InvalidChangesetError). */
export class InvalidChangesetError extends Error {
  readonly action: Action;
  readonly changeset: AnyChangeset;

  constructor(action: Action, changeset: AnyChangeset) {
    const errors = errorLines(changeset, "").join(", ");
    // As Ecto's message, show the changes and params, redacted fields hidden.
    const params =
      changeset.params &&
      redactParams(
        changeset.params,
        changeset.types,
        redactedFields(changeset.data),
      );
    super(
      `could not perform ${action} because changeset is invalid: ${errors}\n\n` +
        `Applied changes\n\n    ${showValue(redactChanges(changeset))}\n\n` +
        `Params\n\n    ${showValue(params ?? {})}`,
    );
    this.name = "InvalidChangesetError";
    this.action = action;
    this.changeset = changeset;
  }
}

/** The errors of a changeset and its embeds, as `field: message`, `embed.field: message`. */
function errorLines(changeset: AnyChangeset, prefix: string): string[] {
  const lines = changeset.errors.map(
    (error) => `${prefix}${error.field}: ${error.message}`,
  );
  for (const [field, value] of Object.entries(changeset.changes)) {
    if (!isEmbedType(changeset.types[field] as Type<unknown>)) continue;
    if (isChangeset(value))
      lines.push(...errorLines(value, `${prefix}${field}.`));
    else if (Array.isArray(value))
      for (const [index, item] of value.entries())
        lines.push(...errorLines(item, `${prefix}${field}[${index}].`));
  }
  return lines;
}

const REDACTED = "**redacted**";

/** A changeset's changes with redacted fields hidden, and those of its embeds. */
function redactChanges(changeset: AnyChangeset): Record<string, unknown> {
  const redact = new Set(redactedFields(changeset.data));
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(changeset.changes)) {
    out[field] = redact.has(field)
      ? REDACTED
      : isChangeset(value)
        ? redactChanges(value)
        : Array.isArray(value) && value.every(isChangeset)
          ? value.map(redactChanges)
          : value;
  }
  return out;
}

/**
 * Params with the redacted fields hidden, through embeds too (Ecto's
 * `redact_params`): the params of a `t.embedsMany` may be a list or an
 * object keyed by position.
 */
function redactParams(
  params: Readonly<Record<string, unknown>>,
  types: Types,
  redact: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params };
  for (const field of redact)
    if (Object.hasOwn(out, field)) out[field] = REDACTED;
  for (const [field, type] of Object.entries(types)) {
    if (
      !isEmbedType(type) ||
      !Object.hasOwn(out, field) ||
      redact.includes(field)
    )
      continue;
    const related = type.related;
    const relatedTypes = schemaTypes(related);
    const one = (value: unknown) =>
      isPlainObject(value)
        ? redactParams(value, relatedTypes, related.redactFields)
        : value;
    const value = out[field];
    out[field] =
      type.cardinality === "one"
        ? one(value)
        : Array.isArray(value)
          ? value.map(one)
          : isPlainObject(value)
            ? Object.fromEntries(
                Object.entries(value).map(([key, item]) => [key, one(item)]),
              )
            : value;
  }
  return out;
}

/** A value of the message of `InvalidChangesetError`. */
function showValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(showValue).join(", ")}]`;
  if (isPlainObject(value) && getMeta(value) === undefined) {
    const entries = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${key}: ${showValue(item)}`);
    return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
  }
  return typeof value === "object" && value !== null
    ? inspect(value, { breakLength: Number.POSITIVE_INFINITY })
    : String(value);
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
      // Ecto's list_length: the records an embed's changes drop do not count.
      const measured =
        Array.isArray(value) && isEmbedType(changeset.types[field] as never)
          ? value.filter(
              (item) =>
                !isChangeset(item) ||
                (item.action !== "replace" && item.action !== "delete"),
            )
          : value;
      const [type, length] = measure(measured, options.count);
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

// ---------------------------------------------------------------------------
// Embeds in the Repo (Ecto.Embedded's prepare, Relation.surface_changes)
// ---------------------------------------------------------------------------

/**
 * On insert, a record's non-null fields count as changes, and its embeds as
 * changesets inserting them (Ecto's `Relation.surface_changes`).
 *
 * @internal
 */
export function surfaceChanges(
  changeset: AnyChangeset,
  fields: readonly string[],
): AnyChangeset {
  const changes: Record<string, unknown> = { ...changeset.changes };
  const errors: ChangesetError[] = [];
  const data = changeset.data as Record<string, unknown>;
  for (const field of fields) {
    if (Object.hasOwn(changes, field)) continue;
    const type = changeset.types[field];
    const value = data[field];
    if (type !== undefined && isEmbedType(type)) {
      const relation = relationOf(changeset, field, "insert");
      assertNoChangesetInData(relation, value);
      const empty = type.cardinality === "one" ? null : [];
      const result = relationChange(relation, value ?? empty, empty);
      if (result === INVALID)
        errors.push({
          field,
          message: "is invalid",
          meta: { type: expectedType(relation) },
        });
      // As Ecto, the validity of a surfaced embed is not the parent's: an
      // invalid one (e.g. duplicate ids) throws when its record is built.
      else if (result !== IGNORE && !sameAsOriginal(result.value, empty))
        changes[field] = result.value;
    } else if (value !== null && value !== undefined) changes[field] = value;
  }
  if (errors.length === 0) return update(changeset, { changes });
  return update(changeset, {
    changes,
    errors: [...errors, ...changeset.errors],
    valid: false,
  });
}

/** Ecto's `assert_no_changeset_in_data!`: changesets of embeds go in the changes. */
function assertNoChangesetInData(relation: Relation, value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoChangesetInData(relation, item);
  } else if (isChangeset(value)) {
    throw new TypeError(
      `expected ${relation.field} in ${relation.owner} to contain records, got a changeset. ` +
        "Changesets of embeds must be given as changes, for example with putEmbed",
    );
  } else if (isPlainObject(value) && !isRecord(value)) {
    // Records are checked when they are surfaced in turn.
    for (const item of Object.values(value))
      assertNoChangesetInData(relation, item);
  }
}

/** The names of a changeset's embed fields. */
function embedFields(changeset: AnyChangeset): string[] {
  return Object.keys(changeset.types).filter((field) =>
    isEmbedType(changeset.types[field] as Type<unknown>),
  );
}

/**
 * Whether a changed embed, at any depth, has prepare functions, so the write
 * runs in a transaction (Ecto's `Ecto.Embedded.prepare?`).
 *
 * @internal
 */
export function embedsPrepare(changeset: AnyChangeset): boolean {
  return embedFields(changeset).some((field) => {
    if (!Object.hasOwn(changeset.changes, field)) return false;
    const value = changeset.changes[field];
    const items = Array.isArray(value) ? value : [value];
    return items.some(
      (item) =>
        isChangeset(item) && (item.prepare.length > 0 || embedsPrepare(item)),
    );
  });
}

/**
 * The records that the changed embeds of a changeset write: changesets
 * applied, with their ids and timestamps generated, and the records replaced
 * or deleted left out (Ecto's `Ecto.Embedded.prepare`). `runPrepare` runs the
 * prepare functions of a changeset.
 *
 * @internal
 */
export async function prepareEmbeds(
  changeset: AnyChangeset,
  repoAction: "insert" | "update",
  runPrepare: (changeset: AnyChangeset) => Promise<AnyChangeset>,
): Promise<Record<string, unknown>> {
  const prepared: Record<string, unknown> = {};
  for (const field of embedFields(changeset)) {
    if (!Object.hasOwn(changeset.changes, field)) continue;
    const type = changeset.types[field] as EmbedType;
    const value = changeset.changes[field];
    const each = async (child: AnyChangeset): Promise<object | null> => {
      const action = normalizeAction(child.action, repoAction, type);
      const ran = await runPrepare(update(child, { repo: changeset.repo }));
      return toRecord(ran, action, type.related, runPrepare);
    };
    if (type.cardinality === "one") {
      prepared[field] =
        value === null || value === undefined
          ? null
          : await each(value as AnyChangeset);
    } else {
      const records: object[] = [];
      for (const child of value as readonly AnyChangeset[]) {
        const record = await each(child);
        if (record !== null) records.push(record);
      }
      prepared[field] = records;
    }
  }
  return prepared;
}

function normalizeAction(
  action: Action | null,
  repoAction: "insert" | "update",
  type: EmbedType,
): Action | null {
  if (action === "replace" && type.onReplace === "delete") return "delete";
  if (action === "update" && repoAction === "insert") return "insert";
  return action;
}

/** Ecto's `Ecto.Embedded.to_struct`. */
async function toRecord(
  changeset: AnyChangeset,
  action: Action | null,
  related: AnyEmbeddedSchema,
  runPrepare: (changeset: AnyChangeset) => Promise<AnyChangeset>,
): Promise<object | null> {
  if (!changeset.valid)
    throw new TypeError(
      `changeset for embedded ${schemaName(related)} is invalid, ` +
        "but the parent changeset was not marked as invalid",
    );
  if (getMeta(changeset.data)?.schema !== related)
    throw new TypeError(
      `expected changeset for embedded schema ${schemaName(related)}, ` +
        `got: ${inspect(changeset.data)}`,
    );
  if (action === "update" && Object.keys(changeset.changes).length === 0)
    return changeset.data;
  if (action === "delete" || action === "replace") return null;

  const surfaced =
    action === "insert"
      ? surfaceChanges(changeset, related.persistedFields)
      : changeset;
  const embeds = await prepareEmbeds(
    surfaced,
    action === "insert" ? "insert" : "update",
    runPrepare,
  );
  const changes = { ...surfaced.changes, ...embeds };
  if (action === "update") {
    const data = surfaced.data as Record<string, unknown>;
    if (
      related.primaryKey.some(
        (pk) => data[pk] === null || data[pk] === undefined,
      )
    )
      throw new NoPrimaryKeyValueError(surfaced.data);
  }
  Object.assign(
    changes,
    autogenerateChanges(
      related,
      action === "insert" ? "insert" : "update",
      changes,
    ),
  );
  return Object.assign(putMeta(surfaced.data, { state: "loaded" }), changes);
}

/**
 * Values generated by ekto for fields without a change, one value per
 * generator, so `inserted_at` and `updated_at` match (Ecto's
 * `autogenerate_changes`).
 *
 * @internal
 */
export function autogenerateChanges(
  schema: AnyRecordSchema,
  action: "insert" | "update",
  changes: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const groups = new Map<() => unknown, string[]>();
  const fields =
    action === "insert" ? schema.autogenerateFields : schema.autoupdateFields;
  for (const field of fields) {
    if (Object.hasOwn(changes, field)) continue;
    const { options } = schema.fields[field] as AnyField;
    const generate = (
      action === "insert" ? options.autogenerate : options.autoupdate
    ) as () => unknown;
    groups.set(generate, [...(groups.get(generate) ?? []), field]);
  }
  const generated: Record<string, unknown> = {};
  for (const [generate, group] of groups) {
    const value = generate();
    for (const field of group) generated[field] = value;
  }
  return generated;
}
