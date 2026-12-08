/**
 * Checks schemas against the tables of the database: a schema says what a
 * table's columns hold, and nothing else makes sure it is right. A field
 * declared `t.string()` over a column that may be `null`, or over an
 * `integer` column, gives records whose types lie.
 */

import type { ColumnDescription } from "./adapter.ts";
import type { Repo } from "./repo.ts";
import type { AnySchema } from "./schema.ts";
import { formatType, type PrimitiveType } from "./type.ts";

/** What {@link checkSchemas} found wrong with a schema. */
export interface SchemaMismatch {
  /**
   * - `missingTable`: the schema's table does not exist.
   * - `missingColumn`: the table has no column for a field.
   * - `incompatibleType`: the column's type cannot hold the field's values.
   * - `nullability`: the field and the column disagree on `null`. An error
   *   when the column may be `null` and the field is not nullable (records
   *   would hold a `null` their type rules out); a warning the other way
   *   round, which is only a looser type than the table allows.
   * - `primaryKey`: the schema's primary key is not the table's, so
   *   `Repo.get`, `update` and `delete` would find rows by other columns.
   * - `extraColumn`: the table has a column the schema has no field for
   *   (only reported with `strict`).
   */
  readonly kind:
    | "missingTable"
    | "missingColumn"
    | "incompatibleType"
    | "nullability"
    | "primaryKey"
    | "extraColumn";
  /** Errors are schemas that cannot be trusted; warnings are worth a look. */
  readonly severity: "error" | "warning";
  readonly schema: AnySchema;
  /** The schema's table. */
  readonly table: string;
  /** The field (and column) concerned; `undefined` for `missingTable` and `primaryKey`. */
  readonly column: string | undefined;
  /** The field's primitive type, for `incompatibleType`. */
  readonly fieldType?: PrimitiveType;
  /** The column's database type, for `incompatibleType`. */
  readonly dbType?: string;
  /** The mismatch in a sentence, e.g. `posts.title: the column may be null, but the field is not nullable`. */
  readonly message: string;
}

/** The options of {@link checkSchemas}. */
export interface CheckSchemasOptions {
  /**
   * Also report the columns a schema has no field for. By default a schema
   * may cover a subset of its table's columns.
   */
  readonly strict?: boolean;
}

/**
 * Compares each schema with its table in the database and returns what does
 * not match; an empty list means the schemas can be trusted. For every
 * persisted field it checks that the column exists, that the column's type
 * can hold the field's (a custom type is checked by the primitive type it
 * is stored as, and `t.any()` fits every column) and that both agree on
 * `null`. Virtual fields are not checked. The schema's primary key must be
 * the table's.
 *
 * Nothing calls this for you: run it in a test, at deploy time, or as
 * `ekto check`.
 *
 * ```ts
 * const mismatches = await checkSchemas(Repo, [User, Post]);
 * const errors = mismatches.filter((m) => m.severity === "error");
 * if (errors.length > 0)
 *   throw new Error(errors.map((m) => m.message).join("\n"));
 * ```
 *
 * On PostgreSQL the tables are those of the current schema (the first of
 * the `search_path`).
 */
export async function checkSchemas(
  repo: Repo,
  schemas: readonly AnySchema[],
  options: CheckSchemasOptions = {},
): Promise<SchemaMismatch[]> {
  const { adapter } = repo;
  if (adapter.describeTables === undefined || adapter.columnFits === undefined)
    throw new Error(
      `the ${adapter.name} adapter cannot check schemas against tables`,
    );
  const tables = new Map(
    (await adapter.describeTables(repo.kysely)).map((t) => [t.name, t]),
  );
  const mismatches: SchemaMismatch[] = [];
  for (const schema of schemas) {
    const table = schema.source;
    const add = (
      kind: SchemaMismatch["kind"],
      column: string | undefined,
      message: string,
      more: Partial<SchemaMismatch> = {},
    ) =>
      mismatches.push({
        kind,
        severity: "error",
        schema,
        table,
        column,
        message:
          column === undefined ? message : `${table}.${column}: ${message}`,
        ...more,
      });
    const described = tables.get(table);
    if (described === undefined) {
      add("missingTable", undefined, `table ${table} does not exist`);
      continue;
    }
    const columns = new Map<string, ColumnDescription>(
      described.columns.map((c) => [c.name, c]),
    );
    for (const name of schema.persistedFields) {
      const field = schema.fields[name];
      const column = columns.get(name);
      if (column === undefined) {
        add("missingColumn", name, "the table has no such column");
        continue;
      }
      const type: PrimitiveType = field.type.type;
      if (type !== "any" && !adapter.columnFits(column, type))
        add(
          "incompatibleType",
          name,
          `the field's type is ${formatType(type)}, but the column's is ${column.dbType || "not declared"}`,
          { fieldType: type, dbType: column.dbType },
        );
      if (column.nullable && !field.options.nullable)
        add(
          "nullability",
          name,
          "the column may be null, but the field is not nullable",
        );
      else if (!column.nullable && field.options.nullable)
        add(
          "nullability",
          name,
          "the field is nullable, but the column is NOT NULL",
          { severity: "warning" },
        );
    }
    const keys = (names: readonly string[]) =>
      names.length === 0 ? "none" : `(${names.join(", ")})`;
    const tableKey = described.columns
      .filter((c) => c.primaryKey)
      .map((c) => c.name);
    const schemaKey = [...schema.primaryKey];
    if (keys([...tableKey].sort()) !== keys([...schemaKey].sort()))
      add(
        "primaryKey",
        undefined,
        `${table}: the schema's primary key is ${keys(schemaKey)}, but the table's is ${keys(tableKey)}`,
      );
    if (options.strict) {
      const fields = new Set<string>(schema.persistedFields);
      for (const column of described.columns)
        if (!fields.has(column.name))
          add(
            "extraColumn",
            column.name,
            "the schema has no field for this column",
          );
    }
  }
  return mismatches;
}
