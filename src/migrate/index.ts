/**
 * Migrations (`ekto/migrate`), following Ecto.Migration and Ecto.Migrator.
 *
 * @module ekto/migrate
 */

export type { EktoConfig } from "./cli.ts";
export {
  type ColumnChange,
  type ColumnOptions,
  type ColumnType,
  type Command,
  type Constraint,
  type ConstraintOptions,
  constraint,
  type DdlCommand,
  type DefaultValue,
  type DropMode,
  type DropOptions,
  type Executable,
  type Fragment,
  type FromOption,
  fragment,
  type Index,
  type IndexOptions,
  index,
  isMigration,
  type Migration,
  type MigrationContext,
  type MigrationDefinition,
  MigrationError,
  type MigrationRunOptions,
  type ModifyOptions,
  migration,
  type OnDelete,
  type OnUpdate,
  type Reference,
  type ReferenceOptions,
  references,
  type Table,
  type TableBuilder,
  type TableOptions,
  type TimestampsOptions,
  table,
  uniqueIndex,
} from "./dsl.ts";
export type { Language, MigrationFormat } from "./gen.ts";
export {
  createMigrator,
  type EktoMigrator,
  FILE_NOT_FOUND,
  fileMigrations,
  type MigrationInfo,
  type MigrationRun,
  type MigrationStatus,
  type Migrations,
  type MigratorOptions,
  type RunOptions,
} from "./runner.ts";
