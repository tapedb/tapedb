/**
 * The on-sale drill's schema as an app would write it for many shards
 * (ADR 0002): orders are partitioned by their section, so an order lives on
 * its section's shard, and the drill keys each hold by its section
 * (`hold: { id, key: section }`), so the hold lives there too. A hold then
 * takes its section's seats on one shard, without asking another for them.
 */
import { model, role, schema, sqlQuery, t } from "@tapedb/tapedb/schema";

export default schema({
  section: model({ name: t.string(), capacity: t.number(), seats: t.stock() })
    .access({ read: role("guest"), create: role("admin"), update: role("member"), delete: role("admin") }),
  order: model({ buyer: t.string(), section: t.string(), quantity: t.number(), status: t.string(), at: t.number() })
    .access({ read: role("member"), create: role("member"), update: role("member"), delete: role("admin") })
    .partitionBy("section"),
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
