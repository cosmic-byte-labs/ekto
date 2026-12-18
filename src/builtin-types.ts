/**
 * What the `types` namespace of the package holds: the built-in types and
 * the functions a custom type is written and tried with.
 */
export {
  any,
  array,
  binary,
  boolean,
  castValue,
  castValueOrThrow,
  date,
  decimal,
  dumpValue,
  embeddedDump,
  embeddedLoad,
  enumOf as enum,
  equalValues,
  error,
  float,
  id,
  integer,
  loadValue,
  map,
  ok,
  string,
  time,
  utcDatetime,
  utcDatetimeMsec,
  uuid,
} from "./type.ts";
