// Ported from Ecto's test/ecto/type_test.exs (Ecto.TypeTest).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  any,
  array,
  binary,
  boolean,
  CastError,
  castValue,
  castValueOrThrow,
  date,
  decimal,
  dumpValue,
  embeddedDump,
  embeddedLoad,
  equalValues,
  error,
  float,
  id,
  integer,
  loadValue,
  map,
  ok,
  string,
  type Type,
  time,
  utcDatetime,
  utcDatetimeMsec,
  uuid,
} from "./type.ts";

const custom: Type<unknown, "string"> = {
  type: "string",
  load: () => ok("load"),
  dump: () => ok("dump"),
  cast: () => ok("cast"),
  equal: (a) => a === true,
};

/** Ecto's Custom: `embed_as/1` gives `:dump`. */
const customDump: Type<unknown, "string"> = { ...custom, embedAs: "dump" };

const customWithCastError: Type<unknown, "any"> = {
  type: "any",
  name: "customWithCastError",
  load: () => ok("load"),
  dump: () => ok("dump"),
  cast: (value) => {
    if (value === "a") return ok("a");
    if (value === "b") return error({ meta: { foo: "bar", value: "b" } });
    if (value === "c")
      return error({ meta: { foo: "bar", source: ["email"], value: "c" } });
    if (value === "d") return error({ message: "custom message" });
    return error();
  },
};

const errorResult = { ok: false };

function utc(iso: string): Date {
  return new Date(`${iso}Z`);
}

describe("Ecto.Type", () => {
  test("custom types", () => {
    assert.deepEqual(loadValue(custom, "foo"), ok("load"));
    assert.deepEqual(dumpValue(custom, "foo"), ok("dump"));
    assert.deepEqual(castValue(custom, "foo"), ok("cast"));
    assert.deepEqual(castValue(customWithCastError, "a"), ok("a"));
    assert.deepEqual(
      castValue(customWithCastError, "b"),
      error({ meta: { foo: "bar", value: "b" } }),
    );
    assert.deepEqual(
      castValue(customWithCastError, "c"),
      error({ meta: { foo: "bar", source: ["email"], value: "c" } }),
    );

    assert.throws(
      () => castValueOrThrow(customWithCastError, "d"),
      (err: unknown) =>
        err instanceof CastError && err.message === "custom message",
    );

    assert.deepEqual(loadValue(custom, null), ok(null));
    assert.deepEqual(dumpValue(custom, null), ok(null));
    assert.deepEqual(castValue(custom, null), ok(null));
    assert.deepEqual(castValue(customWithCastError, null), ok(null));
  });

  test("custom types: cast! names the custom type", () => {
    assert.throws(
      () => castValueOrThrow(customWithCastError, "b"),
      (err: unknown) =>
        err instanceof CastError &&
        err.message === 'cannot cast "b" to customWithCastError',
    );
  });

  test("embed_as", () => {
    // Ecto's embed_as/2; types embed as themselves unless they say otherwise.
    assert.equal(string.embedAs, undefined);
    assert.equal(integer.embedAs, undefined);
    assert.equal(customDump.embedAs, "dump");
    assert.equal(custom.embedAs, undefined);
  });

  test("embedded_load", () => {
    assert.deepEqual(embeddedLoad(decimal, "1"), ok("1"));
    assert.deepEqual(embeddedLoad(decimal, "oops"), errorResult);
    assert.deepEqual(embeddedLoad(customDump, "value"), ok("load"));
  });

  test("embedded_dump", () => {
    assert.deepEqual(embeddedDump(decimal, "1"), ok("1"));
    assert.deepEqual(embeddedDump(customDump, "value"), ok("dump"));
  });

  test("untyped maps", () => {
    assert.deepEqual(loadValue(map, { a: 1 }), ok({ a: 1 }));
    assert.deepEqual(loadValue(map, 1), errorResult);

    assert.deepEqual(dumpValue(map, { a: 1 }), ok({ a: 1 }));
    assert.deepEqual(dumpValue(map, 1), errorResult);
  });

  test("array", () => {
    const type = array(integer);
    assert.deepEqual(loadValue(type, [1]), ok([1]));
    assert.deepEqual(loadValue(type, [1, null]), ok([1, null]));
    assert.deepEqual(dumpValue(type, [2]), ok([2]));
    assert.deepEqual(dumpValue(type, [2, null]), ok([2, null]));
    assert.deepEqual(castValue(type, [3]), ok([3]));
    assert.deepEqual(castValue(type, ["3"]), ok([3]));
    assert.deepEqual(castValue(type, [3, null]), ok([3, null]));
    assert.deepEqual(castValue(type, ["3", null]), ok([3, null]));
  });

  test("custom types with array", () => {
    const customs = array(custom);
    const withError = array(customWithCastError);
    assert.deepEqual(loadValue(customs, ["foo"]), ok(["load"]));
    assert.deepEqual(dumpValue(customs, ["foo"]), ok(["dump"]));
    assert.deepEqual(castValue(customs, ["foo"]), ok(["cast"]));

    assert.deepEqual(loadValue(customs, [null]), ok([null]));
    assert.deepEqual(dumpValue(customs, [null]), ok([null]));
    assert.deepEqual(castValue(customs, [null]), ok([null]));
    assert.deepEqual(castValue(withError, [null]), ok([null]));

    assert.deepEqual(loadValue(customs, null), ok(null));
    assert.deepEqual(dumpValue(customs, null), ok(null));
    assert.deepEqual(castValue(customs, null), ok(null));
    assert.deepEqual(castValue(withError, null), ok(null));

    assert.deepEqual(loadValue(customs, 1), errorResult);
    assert.deepEqual(dumpValue(customs, 1), errorResult);
    assert.deepEqual(castValue(customs, 1), errorResult);
    assert.deepEqual(castValue(withError, 1), errorResult);
  });

  test("custom types with array: cast errors carry the element's index in source", () => {
    const withError = array(customWithCastError);
    assert.deepEqual(
      castValue(withError, ["b"]),
      error({ meta: { foo: "bar", value: "b", source: [0] } }),
    );
    assert.deepEqual(
      castValue(withError, ["a", "a", "a", "b"]),
      error({ meta: { foo: "bar", value: "b", source: [3] } }),
    );
    assert.deepEqual(
      castValue(withError, ["c"]),
      error({ meta: { foo: "bar", source: [0, "email"], value: "c" } }),
    );
    assert.deepEqual(
      castValue(withError, ["a", "a", "c", "a"]),
      error({ meta: { foo: "bar", source: [2, "email"], value: "c" } }),
    );
  });

  test("integer", () => {
    assert.deepEqual(castValue(integer, "1".repeat(64)), errorResult);
  });

  test("decimal", () => {
    // Ecto's Decimal is a string in ekto; a JS number cannot tell 1.0 from 1.
    assert.deepEqual(castValue(decimal, "1.0"), ok("1.0"));
    assert.deepEqual(castValue(decimal, 1), ok("1"));
    assert.deepEqual(castValue(decimal, "1"), ok("1"));
    assert.deepEqual(castValue(decimal, "nan"), errorResult);
    assert.deepEqual(castValue(decimal, "1.0bad"), errorResult);

    assert.deepEqual(dumpValue(decimal, "1"), ok("1"));
    assert.deepEqual(dumpValue(decimal, 1), ok("1"));
    assert.deepEqual(dumpValue(decimal, "bad"), errorResult);

    assert.deepEqual(loadValue(decimal, 1), ok("1"));
    assert.deepEqual(loadValue(decimal, "1.0"), ok("1.0"));
  });

  test("decimal: NaN raises", () => {
    assert.throws(() => castValue(decimal, Number.NaN), TypeError);
    assert.throws(() => dumpValue(decimal, Number.NaN), TypeError);
  });

  describe("date", () => {
    test("cast", () => {
      assert.deepEqual(castValue(date, "2015-12-31"), ok("2015-12-31"));
      assert.deepEqual(castValue(date, "2000-02-29"), ok("2000-02-29"));
      assert.deepEqual(castValue(date, "2015-00-23"), errorResult);
      assert.deepEqual(castValue(date, "2015-13-23"), errorResult);
      assert.deepEqual(castValue(date, "2015-01-00"), errorResult);
      assert.deepEqual(castValue(date, "2015-01-32"), errorResult);
      assert.deepEqual(castValue(date, "2015-02-29"), errorResult);
      assert.deepEqual(castValue(date, "1900-02-29"), errorResult);

      assert.deepEqual(castValue(date, new Date(10_000)), ok("1970-01-01"));
      assert.deepEqual(
        castValue(date, utc("1970-01-01T12:23:34")),
        ok("1970-01-01"),
      );
      assert.deepEqual(castValue(date, "12:23:34"), errorResult);

      assert.deepEqual(
        castValue(date, "2015-12-31T00:00:00"),
        ok("2015-12-31"),
      );
      assert.deepEqual(
        castValue(date, "2015-12-31 00:00:00"),
        ok("2015-12-31"),
      );
    });

    test("cast from map", () => {
      assert.deepEqual(
        castValue(date, { year: "2015", month: "12", day: "31" }),
        ok("2015-12-31"),
      );
      assert.deepEqual(
        castValue(date, { year: 2015, month: 12, day: 31 }),
        ok("2015-12-31"),
      );
      assert.deepEqual(
        castValue(date, { year: "", month: "", day: "" }),
        ok(null),
      );
      assert.deepEqual(
        castValue(date, { year: null, month: null, day: null }),
        ok(null),
      );
      assert.deepEqual(
        castValue(date, { year: "2015", month: "", day: "31" }),
        errorResult,
      );
      assert.deepEqual(
        castValue(date, { year: "2015", month: null, day: "31" }),
        errorResult,
      );
      assert.deepEqual(
        castValue(date, { year: "2015", month: null }),
        errorResult,
      );
      assert.deepEqual(
        castValue(date, { year: "", month: "01", day: "30" }),
        errorResult,
      );
      assert.deepEqual(
        castValue(date, { year: null, month: "01", day: "30" }),
        errorResult,
      );
    });

    test("dump", () => {
      assert.deepEqual(dumpValue(date, "2015-12-31"), ok("2015-12-31"));
      assert.deepEqual(dumpValue(date, "2000-02-29"), ok("2000-02-29"));
      assert.deepEqual(dumpValue(date, "1970-01-01"), ok("1970-01-01"));
    });

    test("load", () => {
      assert.deepEqual(loadValue(date, "2015-12-31"), ok("2015-12-31"));
      assert.deepEqual(loadValue(date, "2000-02-29"), ok("2000-02-29"));
      assert.deepEqual(loadValue(date, "1970-01-01"), ok("1970-01-01"));
    });
  });

  describe("time", () => {
    test("cast", () => {
      assert.deepEqual(castValue(time, "23:50:07"), ok("23:50:07"));
      assert.deepEqual(castValue(time, "23:50:07.030000"), ok("23:50:07"));
      assert.deepEqual(castValue(time, "23:50:00"), ok("23:50:00"));

      assert.deepEqual(castValue(time, "23:50"), ok("23:50:00"));

      assert.deepEqual(castValue(time, "24:01"), errorResult);
      assert.deepEqual(castValue(time, "00:61"), errorResult);
      assert.deepEqual(castValue(time, "00:00.123"), errorResult);
      assert.deepEqual(castValue(time, "00:00Z"), errorResult);
      assert.deepEqual(castValue(time, "24:01:01"), errorResult);
      assert.deepEqual(castValue(time, "00:61:00"), errorResult);
      assert.deepEqual(castValue(time, "00:00:61"), errorResult);
      assert.deepEqual(castValue(time, "00:00:009"), errorResult);
      assert.deepEqual(castValue(time, "00:00:00.A00"), errorResult);

      assert.deepEqual(castValue(time, "2016-11-11"), errorResult);
    });

    test("cast with a Z suffix", () => {
      assert.deepEqual(castValue(time, "23:50:07Z"), ok("23:50:07"));
      assert.deepEqual(castValue(time, "23:50:07.030000Z"), ok("23:50:07"));
    });

    test("cast from map", () => {
      assert.deepEqual(
        castValue(time, { hour: "23", minute: "50", second: "07" }),
        ok("23:50:07"),
      );
      assert.deepEqual(
        castValue(time, { hour: 23, minute: 50, second: 7 }),
        ok("23:50:07"),
      );
      assert.deepEqual(castValue(time, { hour: "", minute: "" }), ok(null));
      assert.deepEqual(castValue(time, { hour: null, minute: null }), ok(null));
      assert.deepEqual(
        castValue(time, { hour: "23", minute: "50" }),
        ok("23:50:00"),
      );
      assert.deepEqual(
        castValue(time, { hour: 23, minute: 50 }),
        ok("23:50:00"),
      );
      assert.deepEqual(
        castValue(time, {
          hour: 23,
          minute: 50,
          second: 7,
          microsecond: 30_000,
        }),
        ok("23:50:07"),
      );
      assert.deepEqual(
        castValue(time, { hour: "", minute: "50" }),
        errorResult,
      );
      assert.deepEqual(
        castValue(time, { hour: 23, minute: null }),
        errorResult,
      );
    });

    test("cast from a date-time", () => {
      assert.deepEqual(
        castValue(time, utc("2016-11-11T23:30:10")),
        ok("23:30:10"),
      );
    });

    test("dump", () => {
      assert.deepEqual(dumpValue(time, "23:50:07"), ok("23:50:07"));
      assert.deepEqual(dumpValue(time, "23:50:00"), ok("23:50:00"));
    });

    test("dump with microseconds raises", () => {
      assert.throws(
        () => dumpValue(time, "23:50:07.030000"),
        /time expects no fractional seconds/,
      );
    });

    test("load", () => {
      assert.deepEqual(loadValue(time, "23:50:07"), ok("23:50:07"));
      assert.deepEqual(loadValue(time, "23:50:00"), ok("23:50:00"));
    });

    test("load with microseconds truncates", () => {
      assert.deepEqual(loadValue(time, "23:50:07.030000"), ok("23:50:07"));
    });
  });

  const datetime = utc("2015-01-23T23:50:07");
  const datetimeZero = utc("2015-01-23T23:50:00");
  const datetimeMsec = utc("2015-01-23T23:50:07.008");
  const datetimeLeapyear = utc("2000-02-29T23:50:07");
  const datetimeLeapyearMsec = utc("2000-02-29T23:50:07.008");

  describe("utc_datetime", () => {
    test("cast", () => {
      const cast = (value: unknown) => castValue(utcDatetime, value);
      assert.deepEqual(cast(datetime), ok(datetime));
      assert.deepEqual(cast(datetimeMsec), ok(datetime));
      assert.deepEqual(cast(datetimeLeapyear), ok(datetimeLeapyear));

      assert.deepEqual(cast("2015-01-23 23:50"), ok(datetimeZero));
      assert.deepEqual(cast("2015-01-23 23:50:07"), ok(datetime));
      assert.deepEqual(cast("2015-01-23T23:50:07"), ok(datetime));
      assert.deepEqual(cast("2015-01-23T23:50:07Z"), ok(datetime));
      assert.deepEqual(cast("2015-01-24T09:50:07+10:00"), ok(datetime));
      assert.deepEqual(cast("2000-02-29T23:50:07"), ok(datetimeLeapyear));

      assert.deepEqual(cast("2015-01-23T23:50:07.008000"), ok(datetime));
      assert.deepEqual(cast("2015-01-23T23:50:07.008000Z"), ok(datetime));
      assert.deepEqual(cast("2015-01-23T17:50:07.008000-06:00"), ok(datetime));

      assert.deepEqual(cast("2015-01-23P23:50:07"), errorResult);
      assert.deepEqual(cast("2015-01-23 23:50.123"), errorResult);
      assert.deepEqual(cast("2015-01-23 23:50Z"), errorResult);
      assert.deepEqual(cast("abcd-01-23 23:50"), errorResult);
      assert.deepEqual(cast("2015-01-23 ab:50"), errorResult);
      assert.deepEqual(cast("2015-01-23T23:5x"), errorResult);

      // A DateTime in Etc/GMT-10 is the same instant as a Date.
      assert.deepEqual(
        cast(new Date("2015-01-24T09:50:07+10:00")),
        ok(datetime),
      );

      assert.deepEqual(cast("12:23:34"), errorResult);
      assert.deepEqual(cast(1), errorResult);
    });

    test("cast from map", () => {
      const cast = (value: unknown) => castValue(utcDatetime, value);
      assert.deepEqual(
        cast({
          year: "2015",
          month: "1",
          day: "23",
          hour: "23",
          minute: "50",
          second: "07",
        }),
        ok(datetime),
      );
      assert.deepEqual(
        cast({
          year: 2015,
          month: 1,
          day: 23,
          hour: 23,
          minute: 50,
          second: 7,
        }),
        ok(datetime),
      );
      assert.deepEqual(
        cast({ year: "", month: "", day: "", hour: "", minute: "" }),
        ok(null),
      );
      assert.deepEqual(
        cast({ year: null, month: null, day: null, hour: null, minute: null }),
        ok(null),
      );
      assert.deepEqual(
        cast({ year: "2015", month: "1", day: "23", hour: "23", minute: "50" }),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast({ year: 2015, month: 1, day: 23, hour: 23, minute: 50 }),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast({
          year: 2015,
          month: 1,
          day: 23,
          hour: 23,
          minute: 50,
          second: 7,
          microsecond: 8_000,
        }),
        ok(datetime),
      );
      assert.deepEqual(
        cast({ year: "2015", month: "1", day: "23", hour: "", minute: "50" }),
        errorResult,
      );
      assert.deepEqual(
        cast({ year: 2015, month: 1, day: 23, hour: 23, minute: null }),
        errorResult,
      );
    });

    test("cast negative datetime", () => {
      const cast = (value: unknown) => castValue(utcDatetime, value);
      assert.deepEqual(
        cast("-2015-01-23 23:50"),
        ok(new Date("-002015-01-23T23:50:00Z")),
      );
      assert.deepEqual(
        cast("-2015-01-23 23:50:07"),
        ok(new Date("-002015-01-23T23:50:07Z")),
      );
      assert.deepEqual(cast("-2015-01-23 23:50:07bad"), errorResult);
      assert.deepEqual(cast("--2015-01-23 23:50"), errorResult);
      assert.deepEqual(cast("--2015-01-23 23:50:07"), errorResult);
    });

    test("cast negative datetime with offset", () => {
      const cast = (value: unknown) => castValue(utcDatetime, value);
      assert.deepEqual(
        cast("-2015-01-23T23:50:07+01:00"),
        ok(new Date("-002015-01-23T22:50:07Z")),
      );
      assert.deepEqual(
        cast("-2015-12-31T23:50:07-01:00"),
        ok(new Date("-002014-01-01T00:50:07Z")),
      );
      assert.deepEqual(
        cast("-0001-01-01T00:50:07+01:00"),
        ok(new Date("-000002-12-31T23:50:07Z")),
      );
    });

    test("dump", () => {
      assert.deepEqual(dumpValue(utcDatetime, datetime), ok(datetime));
      assert.deepEqual(dumpValue(utcDatetime, datetimeZero), ok(datetimeZero));
      assert.deepEqual(
        dumpValue(utcDatetime, datetimeLeapyear),
        ok(datetimeLeapyear),
      );
      assert.throws(
        () => dumpValue(utcDatetime, datetimeMsec),
        /utcDatetime expects the milliseconds to be 0/,
      );
    });

    test("load", () => {
      assert.deepEqual(loadValue(utcDatetime, datetime), ok(datetime));
      assert.deepEqual(loadValue(utcDatetime, datetimeZero), ok(datetimeZero));
      assert.deepEqual(loadValue(utcDatetime, datetimeMsec), ok(datetime));
      assert.deepEqual(
        loadValue(utcDatetime, datetimeLeapyear),
        ok(datetimeLeapyear),
      );
    });
  });

  describe("utc_datetime_usec", () => {
    const cast = (value: unknown) => castValue(utcDatetimeMsec, value);

    test("cast from DateTime", () => {
      assert.deepEqual(cast(datetimeZero), ok(datetimeZero));
      assert.deepEqual(cast(datetimeMsec), ok(datetimeMsec));
      assert.deepEqual(
        cast(new Date("2015-01-24T00:50:07.008+01:00")),
        ok(datetimeMsec),
      );
    });

    test("cast from binary", () => {
      assert.deepEqual(cast("2015-01-23 23:50:00"), ok(datetimeZero));
      assert.deepEqual(cast("2015-01-23T23:50:00"), ok(datetimeZero));
      assert.deepEqual(cast("2015-01-23T23:50:00Z"), ok(datetimeZero));
      assert.deepEqual(cast("2015-01-24T09:50:00+10:00"), ok(datetimeZero));
      assert.deepEqual(cast("2015-01-23T23:50:07.008000"), ok(datetimeMsec));
      assert.deepEqual(cast("2015-01-23T23:50:07.008000Z"), ok(datetimeMsec));
      assert.deepEqual(
        cast("2015-01-23T17:50:07.008000-06:00"),
        ok(datetimeMsec),
      );
      assert.deepEqual(
        cast("2000-02-29T23:50:07.008"),
        ok(datetimeLeapyearMsec),
      );
      assert.deepEqual(cast("2015-01-23P23:50:07"), errorResult);
    });

    test("cast from map: DateTime terms", () => {
      assert.deepEqual(
        cast(new Date("2015-01-24T09:50:00+10:00")),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast(new Date("2015-01-24T09:50:07.008+10:00")),
        ok(datetimeMsec),
      );
    });

    test("cast from map", () => {
      assert.deepEqual(
        cast({
          year: "2015",
          month: "1",
          day: "23",
          hour: "23",
          minute: "50",
          second: "00",
        }),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast({
          year: 2015,
          month: 1,
          day: 23,
          hour: 23,
          minute: 50,
          second: 0,
        }),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast({ year: "", month: "", day: "", hour: "", minute: "" }),
        ok(null),
      );
      assert.deepEqual(
        cast({ year: null, month: null, day: null, hour: null, minute: null }),
        ok(null),
      );
      assert.deepEqual(
        cast({ year: "2015", month: "1", day: "23", hour: "23", minute: "50" }),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast({ year: 2015, month: 1, day: 23, hour: 23, minute: 50 }),
        ok(datetimeZero),
      );
      assert.deepEqual(
        cast({
          year: 2015,
          month: 1,
          day: 23,
          hour: 23,
          minute: 50,
          second: 7,
          microsecond: 8_000,
        }),
        ok(datetimeMsec),
      );
      assert.deepEqual(
        cast({ year: "2015", month: "1", day: "23", hour: "", minute: "50" }),
        errorResult,
      );
      assert.deepEqual(
        cast({ year: 2015, month: 1, day: 23, hour: 23, minute: null }),
        errorResult,
      );
    });

    test("cast from Time", () => {
      assert.deepEqual(cast("12:23:34"), errorResult);
    });

    test("cast from integer", () => {
      assert.deepEqual(cast(1), errorResult);
    });

    test("dump", () => {
      assert.deepEqual(
        dumpValue(utcDatetimeMsec, datetimeMsec),
        ok(datetimeMsec),
      );
    });

    test("load", () => {
      assert.deepEqual(
        loadValue(utcDatetimeMsec, datetimeMsec),
        ok(datetimeMsec),
      );
      assert.deepEqual(
        loadValue(utcDatetimeMsec, datetimeLeapyearMsec),
        ok(datetimeLeapyearMsec),
      );
      assert.deepEqual(
        loadValue(utcDatetimeMsec, datetimeZero),
        ok(datetimeZero),
      );
      assert.deepEqual(loadValue(utcDatetimeMsec, "2018-01-01"), errorResult);
    });
  });

  describe("equal?/3", () => {
    test("primitive", () => {
      assert.ok(equalValues(integer, 1, 1));
      assert.ok(!equalValues(integer, 1, 2));
      assert.ok(!equalValues(integer, 1, "1" as never));
      assert.ok(!equalValues(integer, 1, null));
    });

    test("composite primitive", () => {
      const type = array(integer);
      assert.ok(equalValues(type, [1], [1]));
      assert.ok(!equalValues(type, [1], [2]));
      assert.ok(!equalValues(type, [1, 1], [1]));
      assert.ok(!equalValues(type, [1], [1, 1]));
    });

    test("semantical comparison", () => {
      assert.ok(equalValues(decimal, "1", "1.0"));
      assert.ok(!equalValues(decimal, "1", "1.1"));
      assert.ok(!equalValues(decimal, "1", null));

      assert.ok(
        equalValues(
          utcDatetime,
          utc("2018-01-01T09:00:00"),
          utc("2018-01-01T09:00:00.000"),
        ),
      );
      assert.ok(
        !equalValues(
          utcDatetime,
          utc("2018-01-01T09:00:00"),
          utc("2018-01-01T09:00:00.999"),
        ),
      );
      assert.ok(
        equalValues(
          utcDatetimeMsec,
          utc("2018-01-01T09:00:00"),
          utc("2018-01-01T09:00:00.000"),
        ),
      );
      assert.ok(
        !equalValues(
          utcDatetimeMsec,
          utc("2018-01-01T09:00:00"),
          utc("2018-01-01T09:00:00.999"),
        ),
      );
    });

    test("semantical comparison: a decimal is not equal to a number", () => {
      assert.ok(!equalValues(decimal, "1", 1 as never));
    });

    test("composite semantical comparison", () => {
      const decimals = array(decimal);
      assert.ok(equalValues(decimals, ["1"], ["1.0"]));
      assert.ok(!equalValues(decimals, ["1"], ["1.1"]));
      assert.ok(!equalValues(decimals, ["1", "1"], ["1"]));
      assert.ok(!equalValues(decimals, ["1"], ["1", "1"]));

      const nested = array(array(decimal));
      assert.ok(equalValues(nested, [["1"]], [["1.0"]]));
      assert.ok(!equalValues(nested, [["1"]], [["1.1"]]));
    });

    test("custom structural comparison", () => {
      const value = "00000000-0000-0000-0000-000000000000";
      assert.ok(equalValues(uuid, value, value));
      assert.ok(!equalValues(uuid, value, ""));
    });

    test("custom semantical comparison", () => {
      assert.ok(equalValues(custom, true, false));
      assert.ok(!equalValues(custom, false, false));
    });

    test("nil values", () => {
      for (const type of [
        any,
        boolean,
        binary,
        uuid,
        date,
        decimal,
        float,
        id,
        integer,
        map,
        string,
        time,
        utcDatetime,
        utcDatetimeMsec,
      ] as Type<unknown>[]) {
        assert.ok(equalValues(type, null, null), String(type.type));
      }

      const term = ["10:10:10", null];
      assert.ok(equalValues(array(time), term, term));

      assert.ok(equalValues(custom, null, null));
    });
  });
});
