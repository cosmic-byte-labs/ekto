/**
 * Associations between schemas (Ecto.Association): `belongsTo`, `hasMany`,
 * `hasOne` and `manyToMany`, declared as a static `associations` object on
 * a class extending the schema.
 *
 * ```ts
 * class User extends schema("users", { id: t.id(), email: t.string() }) {
 *   static associations = {
 *     posts: hasMany(() => Post, { foreignKey: "author_id" }),
 *   };
 * }
 * class Post extends schema("posts", {
 *   id: t.id(),
 *   title: t.string(),
 *   author_id: t.integer({ nullable: true }),
 * }) {
 *   static associations = {
 *     author: belongsTo(() => User),
 *     tags: manyToMany(() => Tag, {
 *       joinThrough: "posts_tags",
 *       joinKeys: { post_id: "id", tag_id: "id" },
 *     }),
 *   };
 * }
 * ```
 *
 * The related schema is given as a function so that schemas can refer to
 * each other. As in Ecto, there is no lazy loading: an association is a
 * property of the record only once preloaded (`Repo.preload`), and its type
 * says so (`Preloaded<typeof Post, "author">`).
 *
 * Associations are checked the first time they are used (Ecto checks them
 * at compile time), since the related schema is only known then.
 */

import { inspect } from "node:util";
import type { Selectable, SelectQueryBuilder } from "kysely";
import {
  type AnyField,
  type AnySchema,
  getMeta,
  type Infer,
  isSchema,
  type New,
  type SchemaOf,
  tableSchema,
} from "./schema.ts";

/** Whether an association holds one record or a list. */
export type Cardinality = "one" | "many";

/**
 * Conditions on the related records of an association (Ecto's `:where`),
 * by field of the related schema. A value is compared with `=`, `null`
 * with `IS NULL`, `{ in: [...] }` with a list of values and
 * `{ not: null }` with `IS NOT NULL`:
 *
 * ```ts
 * hasMany(() => Comment, {
 *   foreignKey: "post_id",
 *   where: { status: { in: ["public", "pinned"] }, deleted_at: null },
 * });
 * ```
 */
export type AssociationWhere = Readonly<Record<string, unknown>>;

/**
 * The order in which an association is preloaded (Ecto's
 * `:preload_order`): the direction by field of the related schema, in the
 * order of the keys, e.g. `{ position: "asc", inserted_at: "desc" }`.
 */
export type PreloadOrder = Readonly<Record<string, "asc" | "desc">>;

interface AssociationBase<C extends Cardinality, R> {
  readonly cardinality: C;
  /** A function returning the related schema. */
  readonly related: () => R;
  readonly where: AssociationWhere | undefined;
}

/** See `belongsTo()`. */
export interface BelongsTo<R = AnySchema> extends AssociationBase<"one", R> {
  readonly kind: "belongsTo";
  readonly foreignKey: string | undefined;
  readonly references: string;
}

/** See `hasMany()`. */
export interface HasMany<R = AnySchema> extends AssociationBase<"many", R> {
  readonly kind: "hasMany";
  /** Undefined for a `through` association. */
  readonly foreignKey: string | undefined;
  readonly references: string | undefined;
  readonly preloadOrder: PreloadOrder | undefined;
  /** The associations a `through` association goes through. */
  readonly through: readonly string[] | undefined;
}

/** See `hasOne()`. */
export interface HasOne<R = AnySchema> extends AssociationBase<"one", R> {
  readonly kind: "hasOne";
  /** Undefined for a `through` association. */
  readonly foreignKey: string | undefined;
  readonly references: string | undefined;
  /** The associations a `through` association goes through. */
  readonly through: readonly string[] | undefined;
}

/**
 * The options of a `hasMany` or `hasOne` association through other
 * associations: the names of two or more associations, the first of this
 * schema and each next one of the schema the one before it leads to.
 */
export interface ThroughOptions {
  readonly through: readonly [string, string, ...string[]];
}

/** See `manyToMany()`. */
export interface ManyToMany<R = AnySchema> extends AssociationBase<"many", R> {
  readonly kind: "manyToMany";
  readonly joinThrough: string;
  readonly joinKeys: Readonly<Record<string, string>>;
  readonly preloadOrder: PreloadOrder | undefined;
}

/** An association definition, as declared in a schema's `associations`. */
export type Association<R = AnySchema> =
  | BelongsTo<R>
  | HasMany<R>
  | HasOne<R>
  | ManyToMany<R>;

const definitions = new WeakSet<object>();

function define<A extends Association<unknown>>(association: A): A {
  definitions.add(association);
  return Object.freeze(association);
}

/**
 * The record holds the foreign key of one related record (Ecto's
 * `belongs_to/3`). Unlike Ecto, the foreign key field is not defined by the
 * association: declare it in the schema's fields.
 *
 * @param options.foreignKey the field holding the key; defaults to the
 *   association name followed by `_id`
 * @param options.references the related schema's field it refers to;
 *   defaults to `id`
 * @param options.where conditions the related record must meet too; see
 *   {@link AssociationWhere}
 */
export function belongsTo<R>(
  related: () => R,
  options: {
    readonly foreignKey?: string;
    readonly references?: string;
    readonly where?: AssociationWhere;
  } = {},
): BelongsTo<R> {
  return define({
    kind: "belongsTo",
    cardinality: "one",
    related,
    foreignKey: options.foreignKey,
    references: options.references ?? "id",
    where: options.where,
  });
}

/**
 * Related records hold this record's key (Ecto's `has_many/3`).
 *
 * @param options.foreignKey the related schema's field holding the key.
 *   Required: Ecto derives it from the module name, which ekto does not have.
 * @param options.references the field of this schema it refers to; defaults
 *   to the primary key
 * @param options.where conditions the related records must meet too
 *   (Ecto's `:where`), applied by `Repo.preload` and `Repo.assoc`; see
 *   {@link AssociationWhere}. `buildAssoc` does not set them.
 * @param options.preloadOrder the order of the records when preloaded
 *   (Ecto's `:preload_order`), unless the preload's own query orders them;
 *   see {@link PreloadOrder}
 * @param options.through instead of the options above: the associations
 *   that lead to the related records (Ecto's `has_many :through`), which
 *   are then not related by a key of their own:
 *
 *   ```ts
 *   class User extends schema("users", { id: t.id() }) {
 *     static associations = {
 *       posts: hasMany(() => Post, { foreignKey: "author_id" }),
 *       // The comments of the user's posts.
 *       comments: hasMany(() => Comment, { through: ["posts", "comments"] }),
 *     };
 *   }
 *   ```
 *
 *   The first name is an association of this schema, and each next one of
 *   the schema the one before it leads to; the last leads to `related`.
 *   Any of them may be a `through` association itself. Preloading it
 *   preloads those associations, each with its own query, `where` and
 *   `preloadOrder`, and sets it to the records at their end, each once, in
 *   the order they are reached. So the associations on the way are loaded
 *   on the records too, and every schema on the way after the first needs
 *   a primary key. A `through` association is read only, and only
 *   preloaded: `Repo.assoc`, `joinAssoc`, join preloads, `customPreload`
 *   and `buildAssoc` take the associations it goes through instead.
 */
export function hasMany<R>(
  related: () => R,
  options:
    | {
        readonly foreignKey: string;
        readonly references?: string;
        readonly where?: AssociationWhere;
        readonly preloadOrder?: PreloadOrder;
      }
    | ThroughOptions,
): HasMany<R> {
  if ("through" in options) {
    return define({
      kind: "hasMany",
      cardinality: "many",
      related,
      foreignKey: undefined,
      references: undefined,
      where: undefined,
      preloadOrder: undefined,
      through: throughOption("hasMany", options),
    });
  }
  return define({
    kind: "hasMany",
    cardinality: "many",
    related,
    foreignKey: options.foreignKey,
    references: options.references,
    where: options.where,
    preloadOrder: options.preloadOrder,
    through: undefined,
  });
}

/** The `through` of a through association's options, checked. */
function throughOption(kind: string, options: object): readonly string[] {
  const { through, ...rest } = options as { through: unknown };
  const other = Object.keys(rest)[0];
  if (other !== undefined) {
    throw new TypeError(
      `${kind} with the through option takes no other option, got: ${other}; ` +
        "set it on the associations it goes through",
    );
  }
  if (
    !Array.isArray(through) ||
    through.length < 2 ||
    through.some((name) => typeof name !== "string" || name === "")
  ) {
    throw new TypeError(
      `${kind} expects through to be the names of two or more associations, ` +
        `for example: ["posts", "comments"], got: ${inspect(through)}`,
    );
  }
  return Object.freeze([...through]);
}

/**
 * Like `hasMany`, for at most one related record (Ecto's `has_one/3`). It
 * takes `where` too, and no `preloadOrder`. With `through`, as for
 * `hasMany`, it is the first of the records the associations lead to, or
 * null (Ecto's `has_one :through`).
 */
export function hasOne<R>(
  related: () => R,
  options:
    | {
        readonly foreignKey: string;
        readonly references?: string;
        readonly where?: AssociationWhere;
      }
    | ThroughOptions,
): HasOne<R> {
  if ("through" in options) {
    return define({
      kind: "hasOne",
      cardinality: "one",
      related,
      foreignKey: undefined,
      references: undefined,
      where: undefined,
      through: throughOption("hasOne", options),
    });
  }
  return define({
    kind: "hasOne",
    cardinality: "one",
    related,
    foreignKey: options.foreignKey,
    references: options.references,
    where: options.where,
    through: undefined,
  });
}

/**
 * Records related through a join table (Ecto's `many_to_many/3`).
 *
 * @param options.joinThrough the join table, or a schema for it
 * @param options.joinKeys two entries: the join table's column referring to
 *   this schema and the field it refers to, then the column referring to the
 *   related schema and its field, e.g. `{ post_id: "id", tag_id: "id" }`.
 *   Required, as Ecto derives them from module names.
 * @param options.where conditions the related records must meet too, as
 *   for `hasMany`
 * @param options.preloadOrder the order of the records when preloaded, as
 *   for `hasMany`
 */
export function manyToMany<R>(
  related: () => R,
  options: {
    readonly joinThrough: string | AnySchema;
    readonly joinKeys: Readonly<Record<string, string>>;
    readonly where?: AssociationWhere;
    readonly preloadOrder?: PreloadOrder;
  },
): ManyToMany<R> {
  const { joinThrough } = options;
  return define({
    kind: "manyToMany",
    cardinality: "many",
    related,
    joinThrough:
      typeof joinThrough === "string" ? joinThrough : joinThrough.source,
    joinKeys: Object.freeze({ ...options.joinKeys }),
    where: options.where,
    preloadOrder: options.preloadOrder,
  });
}

// ---------------------------------------------------------------------------
// Reflection
// ---------------------------------------------------------------------------

/**
 * A checked association with its keys resolved (Ecto's association
 * struct). `ownerKey` is the field of the owner, `relatedKey` the field of
 * the related schema it is compared with; for `manyToMany` they are compared
 * through the join table's columns. A `through` association has no keys of
 * its own: its keys are those of the first association it goes through.
 */
export interface Reflection {
  readonly name: string;
  readonly kind: Association["kind"];
  readonly cardinality: Cardinality;
  readonly owner: AnySchema;
  readonly related: AnySchema;
  readonly ownerKey: string;
  readonly relatedKey: string;
  readonly join:
    | {
        readonly source: string;
        /** The join table's column holding the owner key. */
        readonly ownerKey: string;
        /** The join table's column holding the related key. */
        readonly relatedKey: string;
      }
    | undefined;
  /**
   * For a `through` association, the names of the associations it goes
   * through: the first of `owner`, each next one of the schema before it.
   */
  readonly through: readonly string[] | undefined;
  /** The conditions of the association's `where`, on the related schema. */
  readonly where: readonly Condition[];
  /** The association's `preloadOrder`: fields of the related schema. */
  readonly preloadOrder: readonly (readonly [
    field: string,
    direction: "asc" | "desc",
  ])[];
}

/** One condition of an association's `where`, checked. */
export type Condition =
  | {
      readonly field: string;
      readonly op: "=";
      readonly value: unknown;
    }
  | {
      readonly field: string;
      readonly op: "in";
      readonly value: readonly unknown[];
    }
  | {
      readonly field: string;
      readonly op: "is" | "is not";
      readonly value: null;
    };

const reflections = new WeakMap<object, ReadonlyMap<string, Reflection>>();

/** The associations of a schema, checked (Ecto's `__schema__(:associations)`). */
export function associations(
  schema: AnySchema,
): ReadonlyMap<string, Reflection> {
  let cached = reflections.get(schema);
  if (cached === undefined) {
    cached = reflect(schema);
    reflections.set(schema, cached);
  }
  return cached;
}

/**
 * One association of a schema (Ecto's `association_from_schema!`); throws
 * when the schema does not have it.
 */
export function association(schema: AnySchema, name: string): Reflection {
  const reflection = associations(schema).get(name);
  if (reflection === undefined) {
    throw new TypeError(
      `schema ${schema.source} does not have association ${JSON.stringify(name)}`,
    );
  }
  return reflection;
}

function reflect(owner: AnySchema): ReadonlyMap<string, Reflection> {
  const declared: unknown = (owner as { associations?: unknown }).associations;
  const result = new Map<string, Reflection>();
  if (declared === undefined) return result;
  if (typeof declared !== "object" || declared === null) {
    throw new TypeError(
      `the associations of schema ${owner.source} must be an object`,
    );
  }
  for (const [name, definition] of Object.entries(declared)) {
    if (!definitions.has(definition as object)) {
      throw new TypeError(
        `association ${name} of schema ${owner.source} must be created with ` +
          "belongsTo, hasMany, hasOne or manyToMany",
      );
    }
    if (Object.hasOwn(owner.fields, name)) {
      throw new TypeError(
        `field/association ${name} already exists on schema ${owner.source}`,
      );
    }
  }
  // A through association takes its keys from the first association it
  // goes through, so those are reflected first.
  const entries = Object.entries(declared) as [string, Association][];
  const pending = new Map<string, Association>();
  for (const [name, definition] of entries) {
    if ("through" in definition && definition.through !== undefined) {
      pending.set(name, definition);
    } else {
      result.set(name, reflectOne(owner, name, definition));
    }
  }
  while (pending.size > 0) {
    let resolved = false;
    for (const [name, definition] of pending) {
      const through = (definition as HasMany).through as readonly string[];
      const first = through[0] as string;
      const hop = result.get(first);
      if (hop === undefined) {
        if (pending.has(first)) continue;
        throw new TypeError(
          `schema ${owner.source} does not have the association ${first} used by ` +
            `association ${name}, please ensure the association exists and is spelled correctly`,
        );
      }
      const related = definition.related();
      if (!isSchema(related)) {
        throw new TypeError(
          `association ${name} of schema ${owner.source}: the related value is not a schema`,
        );
      }
      pending.delete(name);
      resolved = true;
      result.set(name, {
        name,
        kind: definition.kind,
        cardinality: definition.cardinality,
        owner,
        related,
        ownerKey: hop.ownerKey,
        relatedKey: hop.relatedKey,
        join: undefined,
        through,
        where: [],
        preloadOrder: [],
      });
    }
    if (!resolved) {
      throw new TypeError(
        `the through associations ${[...pending.keys()].join(", ")} of schema ` +
          `${owner.source} go through each other`,
      );
    }
  }
  // In the order they are declared.
  return new Map(
    entries.map(([name]) => [name, result.get(name) as Reflection]),
  );
}

const checkedThrough = new WeakSet<Reflection>();
const checkingThrough = new Set<Reflection>();

/**
 * The association, which is not to be a `through` association: it is only
 * preloaded. `doing` is what was attempted, for the error.
 */
export function directAssociation(
  schema: AnySchema,
  name: string,
  doing: string,
): Reflection {
  const reflection = association(schema, name);
  if (reflection.through !== undefined) {
    throw new TypeError(
      `cannot ${doing} the association ${name} of ${schema.source}, which goes through ` +
        `${reflection.through.join(", ")}: a through association is not joined or built; ` +
        "use the associations it goes through",
    );
  }
  return reflection;
}

/**
 * Checks that the associations of a `through` association exist, lead to
 * its related schema and, as their records are told apart by primary key,
 * to schemas that have one. The schemas on the way may not be defined when
 * the association is declared, so this is checked when it is first used.
 */
export function checkThrough(reflection: Reflection): void {
  const { through, owner, name } = reflection;
  if (through === undefined || checkedThrough.has(reflection)) return;
  if (checkingThrough.has(reflection)) {
    throw new TypeError(
      `the through association ${name} of ${owner.source} goes through itself`,
    );
  }
  checkingThrough.add(reflection);
  try {
    checkedThrough.add(checkThroughPath(reflection, through));
  } finally {
    checkingThrough.delete(reflection);
  }
}

function checkThroughPath(
  reflection: Reflection,
  through: readonly string[],
): Reflection {
  const { owner, name } = reflection;
  let schema = owner;
  for (const hop of through) {
    const found = associations(schema).get(hop);
    if (found === undefined) {
      throw new TypeError(
        `schema ${schema.source} does not have the association ${hop} used by the through ` +
          `association ${name} of ${owner.source}`,
      );
    }
    checkThrough(found);
    schema = found.related;
    if (schema.primaryKey.length === 0) {
      throw new TypeError(
        `cannot preload through association ${name} of ${owner.source}: ` +
          `${schema.source}, which ${hop} leads to, has no primary key`,
      );
    }
  }
  if (schema !== reflection.related) {
    throw new TypeError(
      `the through association ${name} of ${owner.source} goes through ${through.join(", ")} ` +
        `to ${schema.source}, which is not its related schema ${reflection.related.source}`,
    );
  }
  return reflection;
}

function reflectOne(
  owner: AnySchema,
  name: string,
  definition: Association,
): Reflection {
  const related = definition.related();
  if (!isSchema(related)) {
    throw new TypeError(
      `association ${name} of schema ${owner.source}: the related value is not a schema`,
    );
  }
  const base = {
    name,
    kind: definition.kind,
    cardinality: definition.cardinality,
    owner,
    related,
    where: conditions(owner, name, related, definition.where),
    preloadOrder: preloadOrder(
      owner,
      name,
      related,
      "preloadOrder" in definition ? definition.preloadOrder : undefined,
    ),
  };
  switch (definition.kind) {
    case "belongsTo": {
      const ownerKey = definition.foreignKey ?? `${name}_id`;
      requireField(
        owner,
        ownerKey,
        `schema ${owner.source} does not have the field ${ownerKey} used by ` +
          `association ${name}; declare it, or set the foreignKey option accordingly`,
      );
      return {
        ...base,
        ownerKey,
        relatedKey: relatedKey(related, definition.references),
        join: undefined,
        through: undefined,
      };
    }
    case "hasMany":
    case "hasOne": {
      let ownerKey = definition.references;
      if (ownerKey === undefined) {
        const [key, ...rest] = owner.primaryKey;
        if (key === undefined || rest.length > 0) {
          throw new TypeError(
            `need to set the references option for association ${name} ` +
              `when schema ${owner.source} has no single primary key`,
          );
        }
        ownerKey = key;
      }
      requireField(
        owner,
        ownerKey,
        `schema ${owner.source} does not have the field ${ownerKey} used by ` +
          `association ${name}, please set the references option accordingly`,
      );
      return {
        ...base,
        ownerKey,
        relatedKey: relatedKey(related, definition.foreignKey as string),
        join: undefined,
        through: undefined,
      };
    }
    case "manyToMany": {
      const entries = Object.entries(definition.joinKeys);
      const [owning, relating] = entries;
      if (
        entries.length !== 2 ||
        owning === undefined ||
        relating === undefined
      ) {
        throw new TypeError(
          `manyToMany ${name} expects joinKeys to be an object with two entries, ` +
            "the first being how the join table reaches the current schema and " +
            "the second how it reaches the associated schema, " +
            `for example: { ${owner.source}_id: "id", ${related.source}_id: "id" }`,
        );
      }
      requireField(
        owner,
        owning[1],
        `schema ${owner.source} does not have the field ${owning[1]} used by ` +
          `association ${name}, please set the joinKeys option accordingly`,
      );
      return {
        ...base,
        ownerKey: owning[1],
        relatedKey: relatedKey(related, relating[1]),
        join: {
          source: definition.joinThrough,
          ownerKey: owning[0],
          relatedKey: relating[0],
        },
        through: undefined,
      };
    }
  }
}

/** The conditions of an association's `where` option, checked. */
function conditions(
  owner: AnySchema,
  name: string,
  related: AnySchema,
  where: unknown,
): readonly Condition[] {
  if (where === undefined) return [];
  const of = `association ${name} of schema ${owner.source}`;
  if (!isPlainObject(where)) {
    throw new TypeError(
      `expected where for ${of} to be an object of fields and values, got: ${inspect(where)}`,
    );
  }
  return Object.entries(where).map(([field, value]): Condition => {
    requireField(
      related,
      field,
      `associated schema ${related.source} does not have the field ${field} used by the where of ${of}`,
    );
    if (value === null) return { field, op: "is", value };
    if (value === undefined || !isPlainObject(value)) {
      if (value === undefined) {
        throw new TypeError(
          `the where of ${of} compares ${field} with undefined; use null for IS NULL`,
        );
      }
      return { field, op: "=", value };
    }
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "not" && value.not === null) {
      return { field, op: "is not", value: null };
    }
    if (
      keys.length === 1 &&
      keys[0] === "in" &&
      Array.isArray(value.in) &&
      value.in.length > 0 &&
      value.in.every((item) => item !== null && item !== undefined)
    ) {
      return { field, op: "in", value: Object.freeze([...value.in]) };
    }
    throw new TypeError(
      `the where of ${of} expects for ${field} a value, null, { in: [...] } ` +
        `with values or { not: null }, got: ${inspect(value)}`,
    );
  });
}

/** An association's `preloadOrder` option, checked. */
function preloadOrder(
  owner: AnySchema,
  name: string,
  related: AnySchema,
  order: unknown,
): Reflection["preloadOrder"] {
  if (order === undefined) return [];
  const of = `association ${name} of schema ${owner.source}`;
  if (!isPlainObject(order)) {
    throw new TypeError(
      `expected preloadOrder for ${of} to be an object of fields and directions, got: ${inspect(order)}`,
    );
  }
  return Object.entries(order).map(([field, direction]) => {
    requireField(
      related,
      field,
      `associated schema ${related.source} does not have the field ${field} used by the preloadOrder of ${of}`,
    );
    if (direction !== "asc" && direction !== "desc") {
      throw new TypeError(
        `the preloadOrder of ${of} expects "asc" or "desc" for ${field}, got: ${inspect(direction)}`,
      );
    }
    return [field, direction] as const;
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function relatedKey(related: AnySchema, key: string): string {
  requireField(
    related,
    key,
    `associated schema ${related.source} does not have field ${key}`,
  );
  return key;
}

function requireField(schema: AnySchema, field: string, message: string): void {
  const definition = schema.fields[field] as AnyField | undefined;
  if (definition === undefined || definition.options.virtual) {
    throw new TypeError(message);
  }
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** Whether the record's association is loaded (Ecto's `assoc_loaded?/1`). */
export function isLoaded(record: object, name: string): boolean {
  return Object.hasOwn(record, name);
}

/**
 * A new record of the association's schema, with the key referring to the
 * record set for `hasMany` and `hasOne` (Ecto's `build_assoc/3`).
 */
export function buildAssoc<
  R extends object,
  N extends AssociationName<SchemaOf<R>>,
>(
  record: R,
  name: N,
  attrs?: Partial<New<RelatedSchema<SchemaOf<R>, N>>>,
): New<RelatedSchema<SchemaOf<R>, N>>;
export function buildAssoc(
  record: object,
  name: string,
  attrs: Readonly<Record<string, unknown>> = {},
): object {
  const meta = getMeta(record);
  if (meta === undefined) {
    throw new TypeError("buildAssoc expects a record created by a schema");
  }
  const owner = tableSchema(meta.schema, "build an association of");
  const reflection = directAssociation(owner, name, "build a record of");
  const built = reflection.related.new(attrs) as Record<string, unknown>;
  if (reflection.kind === "hasMany" || reflection.kind === "hasOne") {
    built[reflection.relatedKey] =
      (record as Record<string, unknown>)[reflection.ownerKey] ?? null;
  }
  return built;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The declared associations of a schema. */
export type AssociationsOf<S> = S extends {
  readonly associations: infer A extends object;
}
  ? A
  : Empty;

/** The association names of a schema. */
export type AssociationName<S> = keyof AssociationsOf<S> & string;

/** The related schema of an association. */
export type RelatedSchema<S, N> = N extends keyof AssociationsOf<S>
  ? AssociationsOf<S>[N] extends { readonly related: () => infer R }
    ? R extends AnySchema
      ? R
      : never
    : never
  : never;

type TableOf<DB, R> = R extends AnySchema
  ? R["source"] & keyof DB & string
  : never;

/**
 * The query a preload refinement receives: the columns of the related
 * schema's persisted fields, as `from(Related)` selects them.
 */
export type PreloadQuery<DB, R> = SelectQueryBuilder<
  DB,
  TableOf<DB, R>,
  Selectable<DB[TableOf<DB, R>]>
>;

/**
 * Refines a preload query, e.g. to order or filter the related records
 * (Ecto's preload query). It must keep the columns of the related schema's
 * fields. A column it selects under the name of a virtual field sets the
 * field, loaded with its type, as in a `from(Schema)` query:
 *
 * ```ts
 * repo.preload(users, {
 *   posts: (q) => q.select((eb) => eb.fn("upper", ["title"]).as("shout")),
 * });
 * ```
 */
export type PreloadRefine<DB, R> = (
  query: PreloadQuery<DB, R>,
  // biome-ignore lint/suspicious/noExplicitAny: any query; rows are checked when loaded
) => SelectQueryBuilder<any, any, any>;

type PreloadValue<DB, R> =
  | true
  | PreloadSpec<R, DB>
  | PreloadRefine<DB, R>
  | readonly [PreloadRefine<DB, R>, PreloadSpec<R, DB>];

declare const customBrand: unique symbol;

/**
 * A preload with a loader of your own: the value of `customPreload(loader)`
 * in a preload spec. `T` is what the loader returns.
 */
export interface CustomPreload<T = unknown, P = unknown> {
  readonly [customBrand]: { readonly result: T; readonly nested: P };
}

/**
 * What the loader of a `customPreload` returns for association `N` of
 * `S`: the related records, or for a many-to-many association
 * `[ownerKey, record]` pairs.
 */
export type PreloadLoaderResult<S, N> = AssociationsOf<S>[N &
  keyof AssociationsOf<S>] extends { readonly kind: "manyToMany" }
  ? readonly (readonly [
      ownerKey: unknown,
      record: Infer<RelatedSchema<S, N>>,
    ])[]
  : readonly Infer<RelatedSchema<S, N>>[];

/**
 * What `customPreload` returns: a value that is not a plain object, so
 * that it is not taken for a nested preload spec.
 */
export class CustomLoader {
  readonly loader: (ids: readonly unknown[]) => unknown;
  readonly nested: unknown;

  constructor(loader: (ids: readonly unknown[]) => unknown, nested: unknown) {
    this.loader = loader;
    this.nested = nested;
    Object.freeze(this);
  }
}

/**
 * Preloads an association with a function of your own instead of a query
 * of the Repo (Ecto's `preload: [posts: &load_posts/1]`): to load from a
 * cache, another Repo or service, or with SQL a preload query cannot
 * express, like the newest three posts of each user.
 *
 * ```ts
 * const users = await repo.preload(records, {
 *   posts: customPreload(async (ids: readonly number[]) =>
 *     other.all(from(Post).where("author_id", "in", ids)),
 *   ),
 * });
 * ```
 *
 * The loader is called once, with the keys of all the records that need
 * the association: the distinct values of the association's owner key that
 * are not null (the foreign key of a `belongsTo` association, otherwise the
 * key the related records refer to). It is not called when there are none.
 * It returns, or resolves to, the related records in the order they should
 * have in a list. Each is given to the record whose key equals its related
 * key: the referenced field of a `belongsTo` association, otherwise the
 * foreign key, which the records must therefore have.
 *
 * The related records of a **many-to-many** association do not have the
 * key of their owner, so its loader returns `[ownerKey, record]` pairs:
 *
 * ```ts
 * customPreload(async (ids: readonly number[]) => {
 *   const rows = await repo.all(taggings(ids)); // { post_id, ...tag columns }
 *   return rows.map((row) => [row.post_id, tagOf(row)] as const);
 * });
 * ```
 *
 * Nothing of the association applies to what a loader returns: not its
 * `where`, its `preloadOrder`, or the batches of keys of a database with a
 * limit of parameters. `nested` is preloaded into the returned records,
 * which must then be records of the related schema (of a Repo, or of
 * `load()`).
 */
export function customPreload<T>(
  // biome-ignore lint/suspicious/noExplicitAny: the keys have the type the loader gives them
  loader: (ids: readonly any[]) => T | Promise<T>,
): CustomPreload<T, never>;
export function customPreload<T, const P>(
  // biome-ignore lint/suspicious/noExplicitAny: the keys have the type the loader gives them
  loader: (ids: readonly any[]) => T | Promise<T>,
  nested: P,
): CustomPreload<T, P>;
export function customPreload(loader: unknown, nested?: unknown): unknown {
  if (typeof loader !== "function") {
    throw new TypeError(
      `customPreload expects a function that loads the related records, got: ${inspect(loader)}`,
    );
  }
  return new CustomLoader(
    loader as (ids: readonly unknown[]) => unknown,
    nested,
  );
}

/**
 * What to preload (Ecto's preloads): an association name, an array of
 * specs, or an object whose values are `true`, nested specs, a function
 * refining the query, or `[refine, nested]`.
 *
 * ```ts
 * repo.preload(users, ["profile", { posts: [(q) => q.orderBy("id"), "tags"] }]);
 * ```
 *
 * An association whose value is `undefined` is not preloaded, so a spec
 * can be built with conditions; the property is then optional in the type
 * of the records:
 *
 * ```ts
 * const posts = await repo.preload(records, { author: withAuthor ? true : undefined });
 * posts[0]?.author; // User | null | undefined
 * ```
 */
// biome-ignore lint/suspicious/noExplicitAny: the database type defaults to any, as for Repo
export type PreloadSpec<S, DB = any> =
  | AssociationName<S>
  | readonly PreloadSpec<S, DB>[]
  | {
      readonly [N in AssociationName<S>]?:
        | PreloadValue<DB, RelatedSchema<S, N>>
        | CustomPreload<
            PreloadLoaderResult<S, N>,
            PreloadSpec<RelatedSchema<S, N>, DB>
          >;
    };

declare const joinBrand: unique symbol;

/**
 * A join preload of an alias the query joins: the value of `joined(alias)`
 * in the preloads of a query.
 */
export interface Joined<A extends string = string, P = unknown> {
  readonly [joinBrand]: {
    readonly kind: "joined";
    readonly alias: A;
    readonly nested: P;
  };
}

/**
 * A join preload that joins its association itself: the value of
 * `autoJoin()` in the preloads of a query.
 */
export interface AutoJoin<P = unknown> {
  readonly [joinBrand]: { readonly kind: "auto"; readonly nested: P };
}

/**
 * What `joined` and `autoJoin` return: a value that is not a plain object,
 * so that it is not taken for a nested preload spec.
 */
export class JoinPreload {
  readonly kind: "joined" | "auto";
  readonly alias: string | undefined;
  readonly nested: unknown;

  constructor(
    kind: "joined" | "auto",
    alias: string | undefined,
    nested: unknown,
  ) {
    this.kind = kind;
    this.alias = alias;
    this.nested = nested;
    Object.freeze(this);
  }
}

/**
 * Preloads an association from a join of the query (Ecto's
 * `join: a in assoc(p, :author), preload: [author: a]`): the records come
 * from the rows of the query itself, with no query of their own. `alias` is
 * the name the related table has in the query, as `joinAssoc` or a join of
 * your own gives it:
 *
 * ```ts
 * const posts = await repo.all(
 *   from(Post)
 *     .$call(joinAssoc("author", { as: "a" }))
 *     .where("a.name", "like", "J%")
 *     .$call(preload({ author: joined("a") })),
 * );
 * ```
 *
 * The join decides what is loaded: an inner join leaves out the records
 * without a match, and the conditions of the join and of the query apply
 * to the associated records too. The alias may be of any join that has the
 * columns of the related schema's fields, a subquery or a lateral join
 * included.
 *
 * `nested` preloads into the joined records: `joined` and `autoJoin`
 * values for joins of this query, and anything else as a preload with a
 * query of its own. A join preload is given to a query (`from(Schema, {
 * preload })`, `preload()`), at the root of its preloads or under another
 * join preload; `Repo.preload` has no query to join and rejects it.
 *
 * The query cannot use `groupBy`, `distinct` or a set operation, whose
 * result the selected columns of the join would change.
 *
 * A join of a `hasMany` or `manyToMany` association gives a row for each
 * related record. The rows of a record are merged by its primary key, as
 * in Ecto: each record is returned once, in the order of its first row,
 * with its related records in the order of their rows; a `hasOne`
 * association takes the record of the last row. The schema of the query,
 * and the related schema of a `hasMany` or `manyToMany` association, must
 * have a primary key for that.
 *
 * **`limit` and `offset` count rows, not records.** With a join preload of
 * a `hasMany` or `manyToMany` association, `limit(10)` gives the first ten
 * rows of the join: fewer than ten records, the last with only some of its
 * related records. The query runs as written, as in Ecto. To page through
 * records, preload the association with a query of its own, or limit in a
 * subquery and join that.
 */
export function joined<const A extends string>(alias: A): Joined<A, never>;
export function joined<const A extends string, const P>(
  alias: A,
  nested: P,
): Joined<A, P>;
export function joined(alias: unknown, nested?: unknown): unknown {
  if (typeof alias !== "string" || alias === "") {
    throw new TypeError(
      `joined expects the alias of a join of the query, got: ${inspect(alias)}`,
    );
  }
  return new JoinPreload("joined", alias, nested);
}

/**
 * Preloads an association with a join that the Repo adds to the query: a
 * left join on the association's keys and `where`, so every record of the
 * query is kept, and the association is null where nothing matches.
 *
 * ```ts
 * const posts = await repo.all(from(Post, { preload: { author: autoJoin("profile") } }));
 * ```
 *
 * The join exists only when `Repo.all`, `one` or `oneOrThrow` loads the
 * records (and in `Repo.toSql`): the query cannot refer to it, and counts
 * and subqueries of the query do not have it. To filter or order by the
 * association, join it with `joinAssoc` and preload it with `joined`.
 *
 * `nested`, where it may be given and what the query cannot use are as
 * for `joined`. So is how the rows of a `hasMany` or `manyToMany`
 * association are merged, and that **`limit` and `offset` count rows, not
 * records**: with such a join, a limited query returns fewer records, the
 * last with only some of its related records. Every to-many join also
 * multiplies the rows of the query, so preload at most one of them with a
 * join and the others with queries of their own.
 */
export function autoJoin(): AutoJoin<never>;
export function autoJoin<const P>(nested: P): AutoJoin<P>;
export function autoJoin(nested?: unknown): unknown {
  return new JoinPreload("auto", undefined, nested);
}

type QueryPreloadValue<DB, R, A extends string> =
  | PreloadValue<DB, R>
  | Joined<A, QueryPreloadSpec<R, DB, A>>
  | AutoJoin<QueryPreloadSpec<R, DB, A>>;

/**
 * What a query preloads (`from(Schema, { preload })`, `preload()`): a
 * `PreloadSpec` in which an association may also be preloaded from a join
 * of the query, with `joined(alias)` or `autoJoin()`. `A` is the aliases
 * `joined` may name.
 */
// biome-ignore lint/suspicious/noExplicitAny: the database type defaults to any, as for Repo
export type QueryPreloadSpec<S, DB = any, A extends string = string> =
  | AssociationName<S>
  | readonly QueryPreloadSpec<S, DB, A>[]
  | {
      readonly [N in AssociationName<S>]?:
        | QueryPreloadValue<DB, RelatedSchema<S, N>, A>
        | CustomPreload<
            PreloadLoaderResult<S, N>,
            PreloadSpec<RelatedSchema<S, N>, DB>
          >;
    };

// biome-ignore lint/complexity/noBannedTypes: the type with no properties
type Empty = {};

type UnionToIntersection<U> = (
  U extends unknown
    ? (x: U) => void
    : never
) extends (x: infer I) => void
  ? I
  : never;

type Nested<V> = V extends {
  readonly [joinBrand]: { readonly nested: infer P };
}
  ? P
  : V extends { readonly [customBrand]: { readonly nested: infer P } }
    ? P
    : V extends readonly [unknown, infer P]
      ? P
      : V extends true | undefined | ((...args: never[]) => unknown)
        ? never
        : V;

/** The associations of an object spec that are always preloaded. */
type AlwaysLoaded<S, P> = {
  [N in keyof P & AssociationName<S> as undefined extends P[N]
    ? never
    : N]: LoadedAssociation<S, N, Nested<P[N]>>;
};

/**
 * The associations of an object spec whose value may be `undefined`, which
 * are then not preloaded: optional properties. One that is only
 * `undefined` adds nothing.
 */
type MaybeLoaded<S, P> = {
  [N in keyof P & AssociationName<S> as undefined extends P[N]
    ? [P[N]] extends [undefined]
      ? never
      : N
    : never]?: LoadedAssociation<S, N, Nested<P[N]>>;
};

type LoadedAssociation<S, N, P> = AssociationsOf<S>[N &
  keyof AssociationsOf<S>] extends {
  readonly cardinality: infer C;
}
  ? C extends "one"
    ? Preloaded<RelatedSchema<S, N>, P> | null
    : Preloaded<RelatedSchema<S, N>, P>[]
  : never;

/**
 * The association properties the specs of a list add: those of each,
 * merged as the preloads are, so an association given twice has what is
 * nested in both (`["posts", { posts: "comments" }]` is posts with their
 * comments), and not the intersection of two arrays, whose methods would
 * know the first only. A list that is no tuple has the properties of every
 * spec it may hold.
 */
type ListFields<S, L> = L extends readonly []
  ? Empty
  : L extends readonly [infer H, ...infer T]
    ? T extends readonly []
      ? PreloadedFields<S, H>
      : MergeFields<PreloadedFields<S, H>, ListFields<S, T>>
    : L extends readonly (infer E)[]
      ? UnionToIntersection<E extends unknown ? PreloadedFields<S, E> : never>
      : never;

/** `R` with the association properties `F`, merging those it already has. */
export type MergeFields<R, F> = [keyof R & keyof F] extends [never]
  ? R & F
  : Omit<R, keyof F> & {
      [K in keyof F]: K extends keyof R ? MergeLoaded<R[K], F[K]> : F[K];
    };

/**
 * The value of a property that a record has as `A` and a preload gives as
 * `B`: the same for a field, and for an association the records of both,
 * merged.
 */
export type MergeLoaded<A, B> = [B] extends [A]
  ? B
  : [A] extends [B]
    ? A
    : A extends readonly (infer X)[]
      ? B extends readonly (infer Y)[]
        ? MergeRecord<X, Y>[]
        : B
      : MergeRecord<NonNullable<A>, NonNullable<B>> | Extract<B, null>;

/** A record that has the properties of both `X` and `Y`. */
export type MergeRecord<X, Y> = [Y] extends [X]
  ? Y
  : [X] extends [Y]
    ? X
    : Omit<X, keyof Y> &
        Omit<Y, keyof X> & {
          [K in keyof X as K extends keyof Y ? K : never]: MergeLoaded<
            X[K],
            Y[K & keyof Y]
          >;
        };

/** The association properties a preload spec adds to records of `S`. */
export type PreloadedFields<S, P> = [P] extends [never]
  ? Empty
  : [P] extends [string]
    ? { [N in P & AssociationName<S>]: LoadedAssociation<S, N, never> }
    : [P] extends [readonly unknown[]]
      ? ListFields<S, P> & Empty
      : undefined extends P[keyof P & AssociationName<S>]
        ? AlwaysLoaded<S, P> & MaybeLoaded<S, P>
        : {
            [N in keyof P & AssociationName<S>]: LoadedAssociation<
              S,
              N,
              Nested<P[N]>
            >;
          };

/**
 * A record of `S` with the associations of preload spec `P` loaded, e.g.
 * `Preloaded<typeof Post, { author: true; comments: "author" }>`.
 */
export type Preloaded<S, P = never> = S extends AnySchema
  ? Infer<S> & PreloadedFields<S, P>
  : never;
