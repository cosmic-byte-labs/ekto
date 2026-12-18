/**
 * Types: how a field's value is cast from external input, loaded from the
 * database and dumped back to it. Modelled on `Ecto.Type`.
 *
 * - `cast` turns external data (form params, JSON) into the runtime value.
 * - `load` turns what the database adapter returns into the runtime value.
 * - `dump` turns the runtime value into what the adapter sends to the database.
 * - `equal` decides whether two runtime values are the same, so `cast` can skip
 *   changes that change nothing.
 *
 * As in Ecto, `null` (and `undefined`) is handled outside the type: casting,
 * loading or dumping `null` always gives `null`, so a type implementation never
 * sees it.
 *
 * Converting driver representations (PostgreSQL `int8` as a string, SQLite
 * booleans as `0`/`1`) is the adapter's job, not the type's, as with Ecto's
 * adapter loaders and dumpers.
 */

/** Primitive types that adapters know about (Ecto's base types). */
export type BaseType =
  | "id"
  | "integer"
  | "float"
  | "decimal"
  | "boolean"
  | "string"
  | "binary"
  | "map"
  | "uuid"
  | "date"
  | "time"
  | "utcDatetime"
  | "utcDatetimeMsec"
  | "any";

/** A base type, or an array of one (Ecto's `{:array, type}`). */
export type PrimitiveType = BaseType | readonly ["array", PrimitiveType];

/** Extra information about a failed cast, kept in the changeset error. */
export type CastErrorMeta = Readonly<Record<string, unknown>>;

export type CastResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      /** Replaces the default "is invalid" message, like Ecto's `{:error, message: …}`. */
      readonly message?: string;
      readonly meta?: CastErrorMeta;
    };

/**
 * A field type. Implement this for custom types; the built-in types below
 * follow the same interface.
 */
export interface Type<T, P extends PrimitiveType = PrimitiveType> {
  /** The primitive type the adapter stores this type as (Ecto's `type/0`). */
  readonly type: P;
  /** The type's name in `CastError` messages; defaults to the primitive type. */
  readonly name?: string;
  cast(value: unknown): CastResult<T>;
  load(value: unknown): CastResult<T>;
  dump(value: unknown): CastResult<unknown>;
  /** Defaults to structural equality when left out. */
  equal?(a: T, b: T): boolean;
  /**
   * Generates a value for fields declared with `autogenerate: true` (Ecto's
   * `autogenerate/0` callback), e.g. a new UUID.
   */
  autogenerate?(): T;
  /**
   * How a value of the type is kept inside an embed's JSON (Ecto's
   * `embed_as/1`): `"self"`, the default, keeps the runtime value as JSON
   * gives it and casts it back on load; `"dump"` keeps what `dump` returns
   * and loads it with `load`.
   */
  readonly embedAs?: "self" | "dump";
}

/** The runtime value type of a `Type`. */
export type ValueOf<TType> = TType extends Type<infer T> ? T : never;

/** A successful result. */
export function ok<T>(value: T): CastResult<T> {
  return { ok: true, value };
}

/** A failed result, optionally with a custom message and metadata. */
export function error(
  options: { message?: string; meta?: CastErrorMeta } = {},
): CastResult<never> {
  return { ok: false, ...options };
}

/** Raised by the `…OrThrow` helpers when a value cannot be cast (Ecto.CastError). */
export class CastError extends Error {
  readonly type: PrimitiveType;
  readonly value: unknown;

  constructor(type: PrimitiveType, value: unknown, message?: string) {
    super(message ?? `cannot cast ${describe(value)} to ${formatType(type)}`);
    this.name = "CastError";
    this.type = type;
    this.value = value;
  }
}

function describe(value: unknown): string {
  try {
    return typeof value === "string" ? JSON.stringify(value) : String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Formats a primitive type for messages: `integer`, `{array, integer}`. */
export function formatType(type: PrimitiveType): string {
  return typeof type === "string" ? type : `{array, ${formatType(type[1])}}`;
}

// ---------------------------------------------------------------------------
// Operations (Ecto.Type.cast/load/dump/equal?)
// ---------------------------------------------------------------------------

function isNil(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

/** Casts external input to the runtime value. `null` casts to `null`. */
export function castValue<T>(
  type: Type<T>,
  value: unknown,
): CastResult<T | null> {
  return isNil(value) ? ok(null) : type.cast(value);
}

/** Like `castValue`, but throws `CastError` instead of returning an error. */
export function castValueOrThrow<T>(type: Type<T>, value: unknown): T | null {
  const result = castValue(type, value);
  if (!result.ok) {
    throw new CastError(
      type.type,
      value,
      result.message ??
        (type.name === undefined
          ? undefined
          : `cannot cast ${describe(value)} to ${type.name}`),
    );
  }
  return result.value;
}

/** Loads a value returned by the adapter. `null` loads as `null`. */
export function loadValue<T>(
  type: Type<T>,
  value: unknown,
): CastResult<T | null> {
  return isNil(value) ? ok(null) : type.load(value);
}

/** Dumps a runtime value for the adapter. `null` dumps as `null`. */
export function dumpValue<T>(
  type: Type<T>,
  value: unknown,
): CastResult<unknown> {
  return isNil(value) ? ok(null) : type.dump(value);
}

/** Whether two runtime values are equal for the type. */
export function equalValues<T>(
  type: Type<T>,
  a: T | null,
  b: T | null,
): boolean {
  if (isNil(a) || isNil(b)) return isNil(a) && isNil(b);
  return type.equal ? type.equal(a, b) : deepEqual(a, b);
}

/** An array type made by `array(of)`. */
function isArrayType(type: Type<unknown>): type is ArrayType<unknown> {
  return Array.isArray(type.type) && "of" in type;
}

/**
 * Dumps a value for an embed's JSON (Ecto's `embedded_dump/3`). A type that
 * embeds as `"dump"` is dumped; one that embeds as itself keeps its value,
 * but for date-times, which become ISO 8601 strings. `null` stays `null`, and
 * an array dumps each element.
 */
export function embeddedDump<T>(
  type: Type<T>,
  value: unknown,
): CastResult<unknown> {
  if (isNil(value)) return ok(null);
  if (isArrayType(type)) {
    if (!Array.isArray(value)) return error();
    const out: unknown[] = [];
    for (const item of value) {
      const result = embeddedDump(type.of, item);
      if (!result.ok) return result;
      out.push(result.value);
    }
    return ok(out);
  }
  if (type.embedAs === "dump") return type.dump(value);
  if (value instanceof Uint8Array) {
    // As Jason in Ecto, JSON has no bytes.
    throw new TypeError(
      "cannot keep binary data in an embed's JSON; " +
        'use a custom type with embedAs: "dump" that encodes it, e.g. as base64',
    );
  }
  if (value instanceof Date) {
    if (type.type === "utcDatetime") {
      const result = dumpUtcDatetime(value);
      return result.ok
        ? ok((result.value as Date).toISOString().replace(/\.000Z$/, "Z"))
        : result;
    }
    if (Number.isNaN(value.getTime())) return error();
    return ok(value.toISOString());
  }
  return ok(value);
}

/**
 * Loads a value from an embed's JSON (Ecto's `embedded_load/3`): a type that
 * embeds as `"dump"` is loaded, one that embeds as itself is cast, so an ISO
 * 8601 string becomes a `Date` again. `null` loads as `null`, and an array
 * loads each element.
 */
export function embeddedLoad<T>(
  type: Type<T>,
  value: unknown,
): CastResult<T | null> {
  if (isNil(value)) return ok(null);
  if (isArrayType(type)) {
    if (!Array.isArray(value)) return error();
    const out: unknown[] = [];
    for (const item of value) {
      const result = embeddedLoad(type.of, item);
      if (!result.ok) return result;
      out.push(result.value);
    }
    return ok(out as T);
  }
  if (type.embedAs === "dump") return type.load(value);
  const result = type.cast(value);
  // As Ecto, a custom error from cast is just a failed load.
  return result.ok ? result : error();
}

/**
 * Structural equality for runtime values: primitives, `Date`, `Uint8Array`,
 * arrays and plain objects.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (a instanceof Date || b instanceof Date) {
    return (
      a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    );
  }
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return (
      a instanceof Uint8Array && b instanceof Uint8Array && bytesEqual(a, b)
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => deepEqual(item, b[i]))
    );
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        deepEqual(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        ),
    )
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** Plain objects only: `{}` literals and `Object.create(null)`. */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// ---------------------------------------------------------------------------
// Built-in types
// ---------------------------------------------------------------------------

const INTEGER = /^[+-]?\d+$/;
const FLOAT = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function castInteger(value: unknown): CastResult<number> {
  // Like Ecto, refuse long strings before parsing; past 2^53 a JS number
  // cannot represent the integer exactly, so refuse those as well.
  if (typeof value === "string") {
    if (value.length >= 32 || !INTEGER.test(value)) return error();
    return sameInteger(Number(value));
  }
  return sameInteger(value);
}

function sameInteger(value: unknown): CastResult<number> {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? ok(value)
    : error();
}

/** Integer primary keys (Ecto's `:id`). */
export const id: Type<number, "id"> = {
  type: "id",
  cast: castInteger,
  load: sameInteger,
  dump: sameInteger,
  equal: Object.is,
};

export const integer: Type<number, "integer"> = {
  type: "integer",
  cast: castInteger,
  load: sameInteger,
  dump: sameInteger,
  equal: Object.is,
};

function sameFloat(value: unknown): CastResult<number> {
  return typeof value === "number" && Number.isFinite(value)
    ? ok(value)
    : error();
}

export const float: Type<number, "float"> = {
  type: "float",
  cast: (value) => {
    if (typeof value === "string")
      return FLOAT.test(value) ? sameFloat(Number(value)) : error();
    return sameFloat(value);
  },
  load: sameFloat,
  dump: sameFloat,
  equal: Object.is,
};

/**
 * Arbitrary-precision decimals, kept as strings so no precision is lost and no
 * decimal library is required. Numbers are accepted and converted.
 */
export const decimal: Type<string, "decimal"> = {
  type: "decimal",
  cast: sameDecimal,
  load: sameDecimal,
  dump: sameDecimal,
  // As Ecto, a decimal is never equal to a number.
  equal: (a, b) =>
    typeof a === "string" &&
    typeof b === "string" &&
    compareDecimal(a, b) === 0,
};

function sameDecimal(value: unknown): CastResult<string> {
  if (typeof value === "string")
    return DECIMAL.test(value) ? ok(value) : error();
  if (typeof value === "number") {
    // Ecto raises for NaN and infinite decimals rather than storing them.
    if (!Number.isFinite(value))
      throw new TypeError(`${value} is not allowed for type decimal`);
    return ok(String(value));
  }
  if (typeof value === "bigint") return ok(value.toString());
  return error();
}

interface ParsedDecimal {
  readonly negative: boolean;
  /** Significant digits without leading or trailing zeros; "" for zero. */
  readonly digits: string;
  /** Power of ten the digits are multiplied by. */
  readonly exponent: number;
}

function parseDecimal(value: string): ParsedDecimal {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match || !DECIMAL.test(value)) {
    throw new TypeError(`invalid decimal: ${JSON.stringify(value)}`);
  }
  const [, sign = "", int = "", frac = "", exp = "0"] = match;
  const all = (int + frac).replace(/^0+/, "");
  const trimmed = all.replace(/0+$/, "");
  return {
    negative: sign === "-" && trimmed !== "",
    digits: trimmed,
    exponent: Number(exp) - frac.length + (all.length - trimmed.length),
  };
}

/**
 * Compares two decimal strings exactly: -1, 0 or 1 (Ecto's
 * `Decimal.compare/2`). `"1.50"`, `"1.5"` and `"15e-1"` are equal.
 */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const x = parseDecimal(a);
  const y = parseDecimal(b);
  if (x.negative !== y.negative) return x.negative ? -1 : 1;
  const sign = x.negative ? -1 : 1;
  if (x.digits === "" || y.digits === "") {
    if (x.digits === y.digits) return 0;
    return x.digits === "" ? (-sign as -1 | 1) : (sign as -1 | 1);
  }
  // Compare the position of the leading digit, then the digits themselves.
  const xMagnitude = x.digits.length + x.exponent;
  const yMagnitude = y.digits.length + y.exponent;
  if (xMagnitude !== yMagnitude)
    return (xMagnitude > yMagnitude ? sign : -sign) as -1 | 1;
  const width = Math.max(x.digits.length, y.digits.length);
  const xs = x.digits.padEnd(width, "0");
  const ys = y.digits.padEnd(width, "0");
  if (xs === ys) return 0;
  return (xs > ys ? sign : -sign) as -1 | 1;
}

function sameBoolean(value: unknown): CastResult<boolean> {
  return typeof value === "boolean" ? ok(value) : error();
}

export const boolean: Type<boolean, "boolean"> = {
  type: "boolean",
  cast: (value) => {
    if (value === "true" || value === "1") return ok(true);
    if (value === "false" || value === "0") return ok(false);
    return sameBoolean(value);
  },
  load: sameBoolean,
  dump: sameBoolean,
  equal: Object.is,
};

function sameString(value: unknown): CastResult<string> {
  return typeof value === "string" ? ok(value) : error();
}

export const string: Type<string, "string"> = {
  type: "string",
  cast: sameString,
  load: sameString,
  dump: sameString,
  equal: Object.is,
};

function sameBinary(value: unknown): CastResult<Uint8Array> {
  return value instanceof Uint8Array ? ok(value) : error();
}

/** Raw bytes (`bytea` / `BLOB`). */
export const binary: Type<Uint8Array, "binary"> = {
  type: "binary",
  cast: sameBinary,
  load: sameBinary,
  dump: sameBinary,
  equal: bytesEqual,
};

function sameMap(value: unknown): CastResult<Record<string, unknown>> {
  return isPlainObject(value) ? ok(value) : error();
}

/** A JSON object (Ecto's `:map`). */
export const map: Type<Record<string, unknown>, "map"> = {
  type: "map",
  cast: sameMap,
  load: sameMap,
  dump: sameMap,
};

/** Any value, passed through unchanged (Ecto's `:any`). */
export const any: Type<unknown, "any"> = {
  type: "any",
  cast: ok,
  load: ok,
  dump: ok,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function castUuid(value: unknown): CastResult<string> {
  if (typeof value === "string")
    return UUID.test(value) ? ok(value.toLowerCase()) : error();
  if (value instanceof Uint8Array && value.length === 16)
    return ok(encodeUuid(value));
  return error();
}

function encodeUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** UUIDs as lowercase hyphenated strings (Ecto.UUID). */
export const uuid: Type<string, "uuid"> = {
  type: "uuid",
  cast: castUuid,
  load: castUuid,
  dump: (value) =>
    typeof value === "string" && UUID.test(value) ? ok(value) : error(),
  equal: Object.is,
  autogenerate: generateUuid,
};

/** Generates a random (version 4) UUID, as Ecto.UUID.generate/0. */
export function generateUuid(): string {
  return globalThis.crypto.randomUUID();
}

// Dates and times --------------------------------------------------------------

const DATE = /^(-?\d{4})-(\d{2})-(\d{2})$/;
const SHORT_TIME = /^(\d{2}):(\d{2})$/;
// As Elixir's Time.from_iso8601: an optional T, and an offset that is ignored.
const TIME =
  /^T?(\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const STORED_TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const DATETIME =
  /^(-?\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const days = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day <= (days[month - 1] ?? 0);
}

function validTime(hour: number, minute: number, second: number): boolean {
  return (
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function formatDate(year: number, month: number, day: number): string {
  return `${year < 0 ? "-" : ""}${pad(Math.abs(year), 4)}-${pad(month)}-${pad(day)}`;
}

function formatTime(hour: number, minute: number, second: number): string {
  return `${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

/** Milliseconds since the epoch of a UTC wall time, for any year. */
function utcMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
): number {
  const date = new Date(Date.UTC(2000, 0, 1, hour, minute, second, ms));
  // Date.UTC reads years 0–99 as 1900–1999.
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime();
}

// Dates and times from maps of parts, as form inputs send them -----------------

const isEmpty = (value: unknown) =>
  value === "" || value === null || value === undefined;

/** Ecto's to_i: an integer, or a string of one. */
function toInt(value: unknown): number | null {
  if (Number.isInteger(value)) return value as number;
  if (typeof value === "string" && value.length < 32 && INTEGER.test(value))
    return Number(value);
  return null;
}

const has = (map: object, keys: readonly string[]) =>
  keys.every((key) => Object.hasOwn(map, key));

type DateParts = [year: number, month: number, day: number];
type TimeParts = [hour: number, minute: number, second: number, ms: number];

function castDateParts(
  map: Record<string, unknown>,
): CastResult<DateParts | null> {
  if (!has(map, ["year", "month", "day"])) return error();
  if (isEmpty(map.year) && isEmpty(map.month) && isEmpty(map.day))
    return ok(null);
  const [year, month, day] = [map.year, map.month, map.day].map(toInt);
  if (year == null || month == null || day == null) return error();
  return validDate(year, month, day) ? ok([year, month, day]) : error();
}

function castTimeParts(
  map: Record<string, unknown>,
): CastResult<TimeParts | null> {
  if (!has(map, ["hour", "minute"])) return error();
  if (isEmpty(map.hour) && isEmpty(map.minute)) return ok(null);
  const hour = toInt(map.hour);
  const minute = toInt(map.minute);
  const second = toInt(map.second) ?? 0;
  const usec = toInt(map.microsecond) ?? 0;
  if (hour === null || minute === null) return error();
  if (!validTime(hour, minute, second) || usec < 0 || usec > 999_999)
    return error();
  return ok([hour, minute, second, Math.floor(usec / 1000)]);
}

// Dates ----------------------------------------------------------------------------

function castDate(value: unknown): CastResult<string> {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return error();
    return ok(
      formatDate(
        value.getUTCFullYear(),
        value.getUTCMonth() + 1,
        value.getUTCDate(),
      ),
    );
  }
  if (isPlainObject(value)) {
    const parts = castDateParts(value);
    if (!parts.ok || parts.value === null) return parts as CastResult<never>;
    return ok(formatDate(...parts.value));
  }
  if (typeof value !== "string") return error();
  const date = DATE.exec(value);
  if (date) {
    const [year, month, day] = date.slice(1, 4).map(Number) as DateParts;
    return validDate(year, month, day) ? ok(value) : error();
  }
  // Like Ecto, a date-time without an offset casts to its date.
  const parsed = parseDatetime(value);
  if (parsed === null || parsed.offset !== undefined) return error();
  return ok(formatDate(parsed.year, parsed.month, parsed.day));
}

function sameDate(value: unknown): CastResult<string> {
  if (typeof value !== "string") return error();
  const date = DATE.exec(value);
  if (!date) return error();
  const [year, month, day] = date.slice(1, 4).map(Number) as DateParts;
  return validDate(year, month, day) ? ok(value) : error();
}

/** Calendar dates as `"YYYY-MM-DD"` strings (Ecto's `:date`). */
export const date: Type<string, "date"> = {
  type: "date",
  cast: castDate,
  load: sameDate,
  dump: sameDate,
  equal: Object.is,
};

// Times -----------------------------------------------------------------------------

function castTime(value: unknown): CastResult<string> {
  // A date-time casts to its time of day, in UTC.
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return error();
    return ok(
      formatTime(
        value.getUTCHours(),
        value.getUTCMinutes(),
        value.getUTCSeconds(),
      ),
    );
  }
  if (isPlainObject(value)) {
    const parts = castTimeParts(value);
    if (!parts.ok || parts.value === null) return parts as CastResult<never>;
    const [hour, minute, second] = parts.value;
    return ok(formatTime(hour, minute, second));
  }
  if (typeof value !== "string") return error();
  const time = SHORT_TIME.exec(value) ?? TIME.exec(value);
  if (!time) return error();
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  const second = Number(time[3] ?? 0);
  if (!validTime(hour, minute, second)) return error();
  // Ecto's :time drops fractional seconds.
  return ok(formatTime(hour, minute, second));
}

/** As Ecto, a loaded time drops its fractional seconds. */
function loadTime(value: unknown): CastResult<string> {
  if (typeof value !== "string") return error();
  const time = STORED_TIME.exec(value);
  if (!time) return error();
  const [hour, minute, second] = time.slice(1, 4).map(Number) as DateParts;
  return validTime(hour, minute, second) ? ok(value.slice(0, 8)) : error();
}

function dumpTime(value: unknown): CastResult<string> {
  const result = loadTime(value);
  // Ecto raises: cast and load never leave fractions, so these were set by hand.
  if (result.ok && result.value !== value) {
    throw new TypeError(
      `time expects no fractional seconds, got ${JSON.stringify(value)}`,
    );
  }
  return result;
}

/** Times of day as `"HH:MM:SS"` strings, without fractional seconds (Ecto's `:time`). */
export const time: Type<string, "time"> = {
  type: "time",
  cast: castTime,
  load: loadTime,
  dump: dumpTime,
  equal: Object.is,
};

// Date-times ------------------------------------------------------------------------

interface ParsedDatetime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  /** Milliseconds since the epoch, reading the wall time as UTC. */
  readonly wallMs: number;
  /** The offset, if the string had one. */
  readonly offset: string | undefined;
}

function parseDatetime(value: string): ParsedDatetime | null {
  const match = DATETIME.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const second = Number(match[6] ?? 0);
  const fraction = match[7] ?? "";
  const offset = match[8];
  // Like Ecto, seconds may only be left out when there is no offset
  // (HTML `datetime-local` inputs send "2026-01-02T10:30").
  if (match[6] === undefined && offset !== undefined) return null;
  if (!validDate(year, month, day) || !validTime(hour, minute, second))
    return null;
  const ms = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const wallMs = utcMs(year, month, day, hour, minute, second, ms);
  return { year, month, day, wallMs, offset };
}

function offsetMs(offset: string): number {
  if (offset.toUpperCase() === "Z") return 0;
  const sign = offset.startsWith("-") ? -1 : 1;
  const digits = offset.slice(1).replace(":", "");
  return (
    sign *
    (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) *
    60_000
  );
}

const DATETIME_PARTS = ["year", "month", "day", "hour", "minute"] as const;

function castUtcDatetime(value: unknown, truncate: boolean): CastResult<Date> {
  let ms: number;
  if (value instanceof Date) {
    ms = value.getTime();
    if (Number.isNaN(ms)) return error();
  } else if (typeof value === "string") {
    const parsed = parseDatetime(value);
    if (parsed === null) return error();
    // Without an offset, the time is taken as UTC.
    ms =
      parsed.wallMs -
      (parsed.offset === undefined ? 0 : offsetMs(parsed.offset));
  } else if (isPlainObject(value)) {
    if (
      has(value, DATETIME_PARTS) &&
      DATETIME_PARTS.every((key) => isEmpty(value[key]))
    )
      return ok(null) as CastResult<never>;
    const date = castDateParts(value);
    const time = castTimeParts(value);
    if (!date.ok || !time.ok || date.value === null || time.value === null)
      return error();
    ms = utcMs(...date.value, ...time.value);
  } else {
    return error();
  }
  return ok(new Date(truncate ? ms - (((ms % 1000) + 1000) % 1000) : ms));
}

function sameDatetime(value: unknown): CastResult<Date> {
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? ok(value)
    : error();
}

function dumpUtcDatetime(value: unknown): CastResult<unknown> {
  const result = sameDatetime(value);
  // Ecto raises when a :utc_datetime has microseconds: cast and autogenerate
  // always truncate, so a value with them was built by hand and would silently
  // lose precision.
  if (result.ok && result.value.getTime() % 1000 !== 0) {
    throw new TypeError(
      "utcDatetime expects the milliseconds to be 0, got " +
        `${result.value.toISOString()}; use the utcDatetimeMsec type to keep them`,
    );
  }
  return result;
}

/** Points in time as `Date`s, truncated to whole seconds (Ecto's `:utc_datetime`). */
export const utcDatetime: Type<Date, "utcDatetime"> = {
  type: "utcDatetime",
  cast: (value) => castUtcDatetime(value, true),
  load: (value) => {
    const result = sameDatetime(value);
    return result.ok ? castUtcDatetime(result.value, true) : result;
  },
  dump: dumpUtcDatetime,
};

/**
 * Points in time as `Date`s with millisecond precision, the most a JS `Date`
 * holds (Ecto's `:utc_datetime_usec` has microseconds).
 */
export const utcDatetimeMsec: Type<Date, "utcDatetimeMsec"> = {
  type: "utcDatetimeMsec",
  cast: (value) => castUtcDatetime(value, false),
  load: sameDatetime,
  dump: sameDatetime,
};

// Parameterized types ------------------------------------------------------------

/** The type returned by `array`; `of` is the element type. */
export interface ArrayType<T, P extends PrimitiveType = PrimitiveType>
  extends Type<(T | null)[], readonly ["array", P]> {
  readonly of: Type<T, P>;
}

/** As Ecto, an element's custom error gets its index put first in `source`. */
function withIndex(
  result: CastResult<never>,
  index: number,
): CastResult<never> {
  if (result.ok || (result.meta === undefined && result.message === undefined))
    return result;
  const source = result.meta?.source;
  return {
    ...result,
    meta: {
      ...result.meta,
      source: [index, ...(Array.isArray(source) ? source : [])],
    },
  };
}

/** A list of values of one type (Ecto's `{:array, type}`). */
export function array<T, P extends PrimitiveType>(
  of: Type<T, P>,
): ArrayType<T, P> {
  const each =
    (fn: (value: unknown) => CastResult<unknown>) =>
    (value: unknown): CastResult<(T | null)[]> => {
      if (!Array.isArray(value)) return error();
      const out: unknown[] = [];
      for (const [index, item] of value.entries()) {
        // As in Ecto, `null` elements are kept.
        if (isNil(item)) {
          out.push(null);
          continue;
        }
        const result = fn(item);
        if (!result.ok) return withIndex(result, index);
        out.push(result.value);
      }
      return ok(out as (T | null)[]);
    };
  return {
    type: ["array", of.type] as const,
    of,
    cast: each((v) => of.cast(v)),
    load: each((v) => of.load(v)),
    dump: each((v) => of.dump(v)),
    equal: (a, b) =>
      a.length === b.length &&
      a.every((item, i) => equalValues(of, item, b[i] ?? null)),
  };
}

/** A string limited to the given values, stored as a string (Ecto.Enum). */
export interface EnumType<V extends string> extends Type<V, "string"> {
  readonly values: readonly V[];
}

export function enumOf<const V extends string>(
  values: readonly V[],
): EnumType<V> {
  if (!Array.isArray(values) || values.length === 0)
    throw new TypeError("enum needs at least one value");
  for (const value of values) {
    if (typeof value !== "string")
      throw new TypeError(
        `enum values must be strings, got: ${describe(value)}`,
      );
  }
  if (new Set(values).size !== values.length)
    throw new TypeError("enum values must be unique");
  const allowed = new Set<string>(values);
  const listed = Object.freeze([...values]);
  const same = (value: unknown): CastResult<V> =>
    typeof value === "string" && allowed.has(value) ? ok(value as V) : error();
  // As Ecto.Enum, a failed cast names the allowed values.
  const meta = { validation: "inclusion", enum: listed };
  return {
    type: "string",
    values: listed,
    cast: (value) => {
      const result = same(value);
      return result.ok ? result : error({ meta });
    },
    load: same,
    dump: same,
    equal: Object.is,
  };
}
