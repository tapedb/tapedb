/**
 * `partitionBy` declares where a model's rows live once a workspace has more
 * than one shard (ADR 0002, phase 1). It changes nothing about storage or
 * queries yet; the schema records the column that places each row, and
 * refuses a placement that could not keep its promise.
 */

import { describe, expect, test } from "bun:test";

import { model, schema, t } from "../src/schema";

describe("partitionBy", () => {
  test("a model is placed by its id unless it says otherwise", () => {
    const s = schema({ venue: model({ name: t.string() }) });
    expect(s.graph.venue!.partitionColumn).toBe("id");
  });

  test("a field places the model by its value", () => {
    const s = schema({ event: model({ city: t.string(), name: t.string() }).partitionBy("city") });
    expect(s.graph.event!.partitionColumn).toBe("city");
  });

  test("a relation places the model with its parent, by the foreign key", () => {
    const s = schema({
      section: model({ name: t.string(), seats: t.hasMany("seat") }),
      seat: model({ number: t.number(), section: t.belongsTo("section") }).partitionBy("section"),
    });
    expect(s.graph.seat!.partitionColumn).toBe("sectionId");
    expect(s.graph.section!.partitionColumn).toBe("id");
  });

  test("access() after partitionBy keeps the placement, and the other way round", () => {
    const a = schema({ note: model({ room: t.string() }).partitionBy("room").access({}) });
    const b = schema({ note: model({ room: t.string() }).access({}).partitionBy("room") });
    expect(a.graph.note!.partitionColumn).toBe("room");
    expect(b.graph.note!.partitionColumn).toBe("room");
  });

  test("a parent placed by something other than its id is refused for a child placed by it", () => {
    expect(() =>
      schema({
        section: model({ eventId: t.string(), seats: t.hasMany("seat") }).partitionBy("eventId"),
        seat: model({ section: t.belongsTo("section") }).partitionBy("section"),
      })
    ).toThrow(/"section" is placed by "eventId", not by its id/);
  });

  test("a key that could be missing, erased or meaningless is refused", () => {
    expect(() => schema({ a: model({ room: t.string().optional() }).partitionBy("room") })).toThrow(/optional/);
    expect(() => schema({ a: model({ on: t.boolean() }).partitionBy("on") })).toThrow(/string or number field, not a boolean/);
    expect(() => schema({ a: model({ meta: t.json() }).partitionBy("meta") })).toThrow(/not a json/);
    expect(() => schema({ a: model({ email: t.string().personal({ subject: "self" }) }).partitionBy("email") })).toThrow(/personal field/);
    expect(() =>
      schema({ p: model({ kids: t.hasMany("k") }), k: model({ p: t.belongsTo("p").optional() }).partitionBy("p") })
    ).toThrow(/relation is optional/);
  });

  test("the key must be one of the model's own fields", () => {
    // @ts-expect-error: "nope" is not a field of the model.
    expect(() => schema({ a: model({ room: t.string() }).partitionBy("nope") })).toThrow(/not a field or a belongsTo relation/);
  });
});
