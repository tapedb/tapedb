/** An extension's models join the app's without either losing its types. */
import { createClient, type Client } from "../../src/model/client";
import { model, schema, t, type SchemaExtension } from "../../src/schema";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function expectType<T extends true>(_value?: T): void {}

const app = {
  order: model({ total: t.number(), lines: t.hasMany("line") }),
  line: model({ count: t.number(), order: t.belongsTo("order"), dish: t.belongsTo("dish").optional() }),
};
const typed = { name: "menu", models: { dish: model({ title: t.string(), price: t.number().optional() }) } } satisfies SchemaExtension;
// What a package that does not type its models hands over.
const loose: { name: string; models: Record<string, any> } = { name: "loose", models: { page: model({ title: t.string() }) } };

const open = <M extends Parameters<typeof createClient>[0]["schema"]["models"]>(s: { models: M }): Client<M> => s as never;

export async function typedExtension(): Promise<void> {
  const db = open(schema(app, { extensions: [typed] }));
  const dish = (await db.dish.findMany())[0];
  expectType<Equal<typeof dish.title, string>>();
  expectType<Equal<typeof dish.price, number | null>>();
  // An app model may point at the extension's, and include it.
  const line = (await db.line.findMany({ include: { dish: true } }))[0];
  expectType<Equal<typeof line.dishId, string | null>>();
  expectType<Equal<NonNullable<typeof line.dish>["title"], string>>();
  // @ts-expect-error title is a string
  await db.dish.create({ data: { title: 1 } });
  // @ts-expect-error no such model
  void db.nope;
}

export async function looseFirst(): Promise<void> {
  const db = open(schema(app, { extensions: [loose, typed] }));
  // The app's models and a typed extension's keep their fields...
  const order = (await db.order.findMany())[0];
  expectType<Equal<typeof order.total, number>>();
  const dish = (await db.dish.findMany())[0];
  expectType<Equal<typeof dish.title, string>>();
  // @ts-expect-error total is a number
  await db.order.create({ data: { total: "1" } });
  // ...and the untyped one's models can still be reached.
  await db.page.findMany({});
  const everywhere = db.$across(["a", "b"]);
  const across = (await everywhere.order.findMany())[0];
  expectType<Equal<typeof across.total, number>>();
}

export async function looseLast(): Promise<void> {
  const db = open(schema(app, { extensions: [typed, loose] }));
  // The app's models and a typed extension's keep their fields...
  const order = (await db.order.findMany())[0];
  expectType<Equal<typeof order.total, number>>();
  const dish = (await db.dish.findMany())[0];
  expectType<Equal<typeof dish.title, string>>();
  // @ts-expect-error total is a number
  await db.order.create({ data: { total: "1" } });
  // ...and the untyped one's models can still be reached.
  await db.page.findMany({});
  const everywhere = db.$across(["a", "b"]);
  const across = (await everywhere.order.findMany())[0];
  expectType<Equal<typeof across.total, number>>();
}

export function relations(): void {
  // @ts-expect-error neither the app nor an extension has this model
  schema({ line: model({ dish: t.belongsTo("dsh") }) }, { extensions: [typed] });
  // @ts-expect-error without the extension there is no dish
  schema(app);
  // An untyped extension may hold any model.
  schema({ line: model({ page: t.belongsTo("page") }) }, { extensions: [loose] });
}
