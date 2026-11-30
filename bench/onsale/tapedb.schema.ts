/**
 * The on-sale drill's schema (ADR 0002): seats are a t.stock() quantity per
 * section, an order holds its seats under its own id until it pays or the
 * hold ends, and a published view shows every section's seats to anyone.
 */
import { model, role, schema, sqlQuery, t } from "@tapedb/tapedb/schema";

export default schema({
  section: model({ name: t.string(), capacity: t.number(), seats: t.stock() })
    .access({ read: role("guest"), create: role("admin"), update: role("member"), delete: role("admin") }),
  order: model({ buyer: t.string(), section: t.string(), quantity: t.number(), status: t.string(), at: t.number() })
    .access({ read: role("member"), create: role("member"), update: role("member"), delete: role("admin") }),
}, {
  queries: {
    sections: sqlQuery({
      role: "guest",
      returns: { id: t.string(), name: t.string(), seats: t.number() },
      sql: "SELECT id, name, seats FROM section ORDER BY id",
      published: { every: "2s" },
      shards: { merge: { orderBy: { id: "asc" } } },
    }),
  },
});
