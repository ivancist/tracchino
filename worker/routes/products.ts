import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Created, Product } from "../../shared/api";
import { NUTRITION_KEYS as NUTRITION_KEY_LIST } from "../../shared/nutrition";
import { mergeInput, productInput } from "../../shared/schemas";
import type { AppEnv } from "../app";
import { getDb, schema } from "../db";
import { HttpError, notFound, parseBody, parseId } from "../http";

const { products } = schema;

const PRODUCT_SELECT = `
  select p.id, p.name, p.brand, p.food_id as foodId, f.name as foodName,
         (select count(*) from products v where v.food_id = p.food_id) as variantCount, p.own_values as ownValues,
         p.barcode, p.unit, p.package_amount as packageAmount, p.avg_piece_amount as avgPieceAmount,
         p.kcal_100 as kcal100, p.protein_100 as protein100, p.fat_100 as fat100,
         p.carbs_100 as carbs100, p.sugars_100 as sugars100,
         p.saturated_fat_100 as saturatedFat100, p.fiber_100 as fiber100, p.salt_100 as salt100,
         p.nutrition_source as nutritionSource,
         count(ri.id) as purchaseCount, max(r.date) as lastPurchaseDate
    from product_facts p
    join foods f on f.id = p.food_id
    left join receipt_items ri on ri.product_id = p.id
    left join receipts r on r.id = ri.receipt_id`;

/** D1 returns booleans as 0/1. */
const toProduct = (row: Product) => ({ ...row, ownValues: Boolean(row.ownValues) });

const NUTRITION_KEYS = NUTRITION_KEY_LIST;
type NutritionKey = (typeof NUTRITION_KEYS)[number];

type ParsedProduct = ReturnType<typeof productInput.parse>;
type NutritionSource = "off" | "manual" | null;
/** The values a variant has of its own or takes from its food. */
export type Values = Record<NutritionKey, number | null> & { avgPieceAmount: number | null; nutritionSource: NutritionSource };

/**
 * Values after a write, with their nutrition source: none → null; a fresh Open Food Facts import (declared by the client)
 * or values unchanged from a previous import → "off"; anything typed or edited by hand → "manual".
 */
function toValues(input: ParsedProduct, previous?: Values | null): Values {
  const nutrition = Object.fromEntries(NUTRITION_KEYS.map((k) => [k, input[k]])) as Record<NutritionKey, number | null>;
  const hasNutrition = NUTRITION_KEYS.some((k) => nutrition[k] != null);
  let nutritionSource: NutritionSource = hasNutrition ? "manual" : null;
  const unchangedImport = previous?.nutritionSource === "off" && NUTRITION_KEYS.every((k) => nutrition[k] === previous[k]);
  if (hasNutrition && (input.nutritionSource === "off" || unchangedImport)) nutritionSource = "off";
  return { ...nutrition, avgPieceAmount: input.avgPieceAmount, nutritionSource };
}

const hasValues = (v: Values) => v.avgPieceAmount != null || NUTRITION_KEYS.some((k) => v[k] != null);
const sameValues = (a: Values, b: Values | null) =>
  a.avgPieceAmount === (b?.avgPieceAmount ?? null) && NUTRITION_KEYS.every((k) => a[k] === (b?.[k] ?? null));

export const VALUE_COLUMNS = `avg_piece_amount = ?, kcal_100 = ?, protein_100 = ?, fat_100 = ?, carbs_100 = ?, sugars_100 = ?,
                       saturated_fat_100 = ?, fiber_100 = ?, salt_100 = ?, nutrition_source = ?`;
export const valueParams = (v: Values | null) =>
  [
    v?.avgPieceAmount,
    v?.kcal100,
    v?.protein100,
    v?.fat100,
    v?.carbs100,
    v?.sugars100,
    v?.saturatedFat100,
    v?.fiber100,
    v?.salt100,
    v?.nutritionSource,
  ].map((x) => x ?? null);

export const VALUES_SELECT = `avg_piece_amount as avgPieceAmount, kcal_100 as kcal100, protein_100 as protein100, fat_100 as fat100,
       carbs_100 as carbs100, sugars_100 as sugars100, saturated_fat_100 as saturatedFat100, fiber_100 as fiber100,
       salt_100 as salt100, nutrition_source as nutritionSource`;

/** g and pieces (weighed by the piece) can be variants of one food; ml can't mix with them. */
export const measureOf = (unit: string) => (unit === "ml" ? "ml" : "g");

/** Foods left without variants go (their variants were moved, merged or deleted). */
export const dropEmptyFoods = (d1: D1Database) =>
  d1.prepare("delete from foods where id not in (select food_id from products where food_id is not null)");

/** Where a product goes: a food by id, or by name (created in the write's batch if missing). */
type FoodTarget = { foodId: number | null; name: string; created: boolean; rename: string | null; others: number };

/**
 * The food a product is written to: `foodId` (renamed to `foodName` if given), else the food named `foodName` (or the
 * product's name; an existing product without either keeps its food), created if missing. Its other variants must
 * share the measure (g/pieces vs ml). Only reads: the writes happen in one batch with the product's.
 */
async function resolveFood(d1: D1Database, input: ParsedProduct, productId: number | null): Promise<FoodTarget> {
  let foodId = input.foodId;
  // An existing product named no food: it stays in its own.
  if (foodId == null && input.foodName == null && productId != null) {
    foodId = (await d1.prepare("select food_id as foodId from products where id = ?").bind(productId).first<{ foodId: number }>())!.foodId;
  }
  let target: FoodTarget;
  if (foodId != null) {
    const food = await d1.prepare("select name from foods where id = ?").bind(foodId).first<{ name: string }>();
    if (!food) throw new HttpError(400, { error: "invalid_input", message: "Alimento non trovato" });
    target = { foodId, name: food.name, created: false, rename: input.foodName && input.foodName !== food.name ? input.foodName : null, others: 0 };
  } else {
    const name = input.foodName ?? input.name;
    const found = await d1.prepare("select id from foods where lower(name) = lower(?)").bind(name).first<{ id: number }>();
    target = { foodId: null, name, created: !found, rename: null, others: 0 };
  }
  const others = await d1
    .prepare(
      `select unit from products
        where food_id = coalesce(?1, (select id from foods where lower(name) = lower(?2) order by id limit 1)) and id is not ?3`,
    )
    .bind(target.foodId, target.name, productId)
    .all<{ unit: string }>();
  if (others.results.some((o) => measureOf(o.unit) !== measureOf(input.unit))) {
    throw new HttpError(400, {
      error: "invalid_input",
      message: "Le altre varianti di questo alimento sono in un'altra unità (grammi o pezzi contro millilitri): scegli un altro alimento",
    });
  }
  return { ...target, others: others.results.length };
}

/** The target food's id inside a batch (binds: food id or null, food name): by name it exists once the batch has created it. */
const FOOD_ID_SQL = "coalesce(?, (select id from foods where lower(name) = lower(?) order by id limit 1))";

/** Default portions kept in step with the product: the package, and a piece (same name match as migration 0008). */
const DEFAULT_PORTIONS = {
  package: { name: "Confezione", aliases: ["confezione"] },
  piece: { name: "Pezzo", aliases: ["pezzo", "1 pezzo"] },
} as const;

/**
 * Default portion ("Confezione" from the package size, "Pezzo" from the average piece weight): created when the size is
 * set or changes and the product has none (name match, case-insensitive). An existing one follows the new size only if
 * it matched the old size: one resized by hand is left alone. Diary entries keep their grams either way.
 */
async function syncDefaultPortion(
  d1: D1Database,
  productId: number,
  kind: keyof typeof DEFAULT_PORTIONS,
  amount: number | null,
  previous: number | null | undefined,
) {
  if (amount == null || amount === previous) return;
  const { name, aliases } = DEFAULT_PORTIONS[kind];
  const same = "product_id = ?1 and lower(trim(name)) in (select value from json_each(?2))";
  const names = JSON.stringify(aliases);
  await d1.batch([
    ...(previous != null
      ? [d1.prepare(`update portions set amount = ?3 where ${same} and amount = ?4`).bind(productId, names, amount, previous)]
      : []),
    d1
      .prepare(`insert into portions (product_id, name, amount) select ?1, ?3, ?4 where not exists (select 1 from portions where ${same})`)
      .bind(productId, names, name, amount),
  ]);
}

/** Effective piece weight of the products a write can touch: one product, or every variant of some foods. */
async function pieceWeights(d1: D1Database, productIds: number[], foodIds: number[]) {
  const { results } = await d1
    .prepare(
      `select id, avg_piece_amount as amount from product_facts
        where id in (select value from json_each(?1)) or food_id in (select value from json_each(?2))`,
    )
    .bind(JSON.stringify(productIds), JSON.stringify(foodIds))
    .all<{ id: number; amount: number | null }>();
  return new Map(results.map((r) => [r.id, r.amount]));
}

/** "Pezzo" follows the effective piece weight of every product whose weight changed (a food's change reaches all inheriting variants). */
async function syncPiecePortions(d1: D1Database, before: Map<number, number | null>, productIds: number[], foodIds: number[]) {
  const after = await pieceWeights(d1, productIds, foodIds);
  for (const [id, amount] of after) await syncDefaultPortion(d1, id, "piece", amount, before.get(id) ?? null);
}

/**
 * A portion named "Pezzo" defines the average piece weight (the owner may set it there rather than on the product): the
 * variant's own, or its food's when it is alone in it. An inheriting variant sharing its food takes the food's values as
 * its own, with the new weight: the other variants don't change.
 */
export async function pieceWeightFromPortion(d1: D1Database, productId: number, portion: { name: string; amount: number }) {
  if (!(DEFAULT_PORTIONS.piece.aliases as readonly string[]).includes(portion.name.trim().toLowerCase())) return;
  const product = await d1
    .prepare("select food_id as foodId, own_values as own, (select count(*) from products o where o.food_id = p.food_id and o.id != p.id) as others from products p where id = ?")
    .bind(productId)
    .first<{ foodId: number; own: number; others: number }>();
  if (!product) return;
  const before = await pieceWeights(d1, [productId], [product.foodId]);
  if (product.own) await d1.prepare("update products set avg_piece_amount = ? where id = ?").bind(portion.amount, productId).run();
  else if (product.others === 0) await d1.prepare("update foods set avg_piece_amount = ? where id = ?").bind(portion.amount, product.foodId).run();
  else {
    const food = await d1.prepare(`select ${VALUES_SELECT} from foods where id = ?`).bind(product.foodId).first<Values>();
    if (food?.avgPieceAmount === portion.amount) return;
    await d1
      .prepare(`update products set own_values = 1, ${VALUE_COLUMNS} where id = ?`)
      .bind(...valueParams({ ...food!, avgPieceAmount: portion.amount }), productId)
      .run();
  }
  await syncPiecePortions(d1, before, [productId], [product.foodId]);
}

async function loadProduct(env: Env, id: number): Promise<Product | null> {
  const row = await env.DB.prepare(`${PRODUCT_SELECT} where p.id = ? group by p.id`).bind(id).first<Product>();
  return row && toProduct(row);
}

/**
 * Writes a product and its values: its own (`ownValues`), or its food's. A variant sharing its food with others never
 * changes the food's values by accident: unchanged (or none, for a new variant) it inherits them, different they become
 * its own; only `updateFood` writes them to the food, for every inheriting variant. Alone in its food, its values are the food's.
 */
async function writeProduct(d1: D1Database, input: ParsedProduct, id: number | null) {
  const previous = id == null ? null : await d1.prepare("select food_id as foodId, package_amount as packageAmount from products where id = ?").bind(id).first<{ foodId: number; packageAmount: number | null }>();
  if (id != null && !previous) throw notFound("Prodotto non trovato");
  const food = await resolveFood(d1, input, id);
  const foodRef = [food.foodId, food.name];
  const knownFoods = [food.foodId, previous?.foodId].filter((f): f is number => f != null);
  const before = await pieceWeights(d1, id == null ? [] : [id], knownFoods);

  const foodValues = food.created ? null : await d1.prepare(`select ${VALUES_SELECT} from foods where id = ${FOOD_ID_SQL}`).bind(...foodRef).first<Values>();
  const typed = toValues(input, foodValues);
  const joiningAsIs = id == null && !food.created && !hasValues(typed);
  const own = input.ownValues || (food.others > 0 && !input.updateFood && !joiningAsIs && !sameValues(typed, foodValues));
  const values = own
    ? toValues(input, id == null ? null : await d1.prepare(`select ${VALUES_SELECT} from products where id = ? and own_values`).bind(id).first<Values>())
    : typed;
  const fields = [input.name, input.brand, input.barcode, input.unit, input.packageAmount, ...foodRef, own ? 1 : 0, ...valueParams(own ? values : null)];

  // One batch (atomic): a food created or emptied by another request in between can't leave a product pointing nowhere.
  const batch = [
    ...(food.foodId == null
      ? [d1.prepare("insert into foods (name) select ?1 where not exists (select 1 from foods where lower(name) = lower(?1))").bind(food.name)]
      : []),
    ...(food.rename ? [d1.prepare("update foods set name = ? where id = ?").bind(food.rename, food.foodId)] : []),
    id == null
      ? d1
          .prepare(
            `insert into products (name, brand, barcode, unit, package_amount, food_id, own_values,
                                   avg_piece_amount, kcal_100, protein_100, fat_100, carbs_100, sugars_100,
                                   saturated_fat_100, fiber_100, salt_100, nutrition_source)
             values (?, ?, ?, ?, ?, ${FOOD_ID_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning id, food_id as foodId`,
          )
          .bind(...fields)
      : d1
          .prepare(
            `update products set name = ?, brand = ?, barcode = ?, unit = ?, package_amount = ?, food_id = ${FOOD_ID_SQL}, own_values = ?,
                    ${VALUE_COLUMNS}
              where id = ? returning id, food_id as foodId`,
          )
          .bind(...fields, id),
    ...(!own && !joiningAsIs ? [d1.prepare(`update foods set ${VALUE_COLUMNS} where id = ${FOOD_ID_SQL}`).bind(...valueParams(values), ...foodRef)] : []),
    dropEmptyFoods(d1),
  ];
  const results = await d1.batch<{ id: number; foodId: number }>(batch).catch((err: unknown) => {
    if (food.rename && String(err).includes("foods.name")) {
      throw new HttpError(409, { error: "conflict", message: `Esiste già l'alimento «${food.rename}»: sceglilo dall'elenco` });
    }
    throw err;
  });
  const written = results.find((r) => r.results.length > 0 && "foodId" in r.results[0]!)!.results[0]!;

  if (input.unit !== "pz") await syncDefaultPortion(d1, written.id, "package", input.packageAmount, previous?.packageAmount);
  await syncPiecePortions(d1, before, [written.id], [...new Set([...knownFoods, written.foodId])]);
  return written.id;
}

export const productRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(`${PRODUCT_SELECT} group by p.id order by p.name collate nocase`).all<Product>();
    return c.json(results.map(toProduct));
  })
  .get("/:id", async (c) => {
    const product = await loadProduct(c.env, parseId(c));
    if (!product) throw notFound("Prodotto non trovato");
    return c.json(product);
  })
  .post("/", async (c) => {
    const input = await parseBody(c, productInput);
    return c.json<Created>({ id: await writeProduct(c.env.DB, input, null) }, 201);
  })
  .patch("/:id", async (c) => {
    const id = parseId(c);
    const input = await parseBody(c, productInput);
    return c.json<Created>({ id: await writeProduct(c.env.DB, input, id) });
  })
  .delete("/:id", async (c) => {
    // Fails with 409 if the product appears in receipts or the diary (FK restrict): merge it instead.
    const id = parseId(c);
    const [row] = await getDb(c.env).delete(products).where(eq(products.id, id)).returning({ id: products.id });
    if (!row) throw notFound("Prodotto non trovato");
    await dropEmptyFoods(c.env.DB).run();
    return c.body(null, 204);
  })
  /**
   * Merges product :id into `intoId`: every receipt line, diary entry, portion, shopping list item and alias moves to the target,
   * missing fields on the target (brand, barcode, sizes, nutrition) are filled from the source, then the source
   * is deleted (and its food, if it was the only variant). All in one D1 batch (atomic).
   */
  .post("/:id/merge", async (c) => {
    const fromId = parseId(c);
    const { intoId } = await parseBody(c, mergeInput);
    if (fromId === intoId) throw new HttpError(400, { error: "invalid_input", message: "Non puoi unire un prodotto con sé stesso" });

    const db = getDb(c.env);
    const [from, into] = await Promise.all([
      db.select().from(products).where(eq(products.id, fromId)).get(),
      db.select().from(products).where(eq(products.id, intoId)).get(),
    ]);
    if (!from || !into) throw notFound("Prodotto non trovato");
    // Quantities on the moved lines are in the source's unit: merging g into ml (or pieces) would corrupt them.
    if (from.unit !== into.unit) {
      throw new HttpError(400, { error: "invalid_input", message: "I due prodotti hanno unità diverse (peso, volume, pezzi): non si possono unire" });
    }

    // Values as they apply (own or the food's): the target keeps its own, missing ones come from the source.
    const d1 = c.env.DB;
    const facts = async (id: number) => (await d1.prepare(`select ${VALUES_SELECT} from product_facts where id = ?`).bind(id).first<Values>())!;
    const [fromValues, intoValues] = await Promise.all([facts(fromId), facts(intoId)]);
    const takeNutrition = intoValues.nutritionSource == null && fromValues.nutritionSource != null;
    const merged: Values = {
      ...(takeNutrition ? fromValues : intoValues),
      avgPieceAmount: intoValues.avgPieceAmount ?? fromValues.avgPieceAmount,
    };
    const before = await pieceWeights(d1, [intoId], [into.foodId!]);
    await d1.batch([
      d1.prepare("update receipt_items set product_id = ?1 where product_id = ?2").bind(intoId, fromId),
      d1.prepare("update diary_entries set product_id = ?1 where product_id = ?2").bind(intoId, fromId),
      d1.prepare("update portions set product_id = ?1 where product_id = ?2").bind(intoId, fromId),
      d1.prepare("update shopping_list_items set product_id = ?1 where product_id = ?2").bind(intoId, fromId),
      // Both on the list: one row, packages added up as when adding the same product twice (none stated → none).
      d1
        .prepare(
          `update shopping_list_items
              set packages = (select case when count(packages) = 0 then null else min(99, sum(coalesce(packages, 1))) end
                                from shopping_list_items where product_id = ?1)
            where id = (select min(id) from shopping_list_items where product_id = ?1)`,
        )
        .bind(intoId),
      d1
        .prepare("delete from shopping_list_items where product_id = ?1 and id <> (select min(id) from shopping_list_items where product_id = ?1)")
        .bind(intoId),
      // The target's own dismissal wins; the source's goes with it (cascade).
      d1.prepare("update or ignore suggestion_dismissals set product_id = ?1 where product_id = ?2").bind(intoId, fromId),
      // An alias the target already has for the same chain wins; the duplicate is dropped with the source (cascade).
      d1.prepare("update or ignore product_aliases set product_id = ?1 where product_id = ?2").bind(intoId, fromId),
      d1.prepare("delete from products where id = ?").bind(fromId),
      // Runs after the delete, so the source barcode is free to move to the target.
      d1
        .prepare("update products set brand = ?, barcode = ?, package_amount = ? where id = ?")
        .bind(into.brand ?? from.brand, into.barcode ?? from.barcode, into.packageAmount ?? from.packageAmount, intoId),
      into.ownValues
        ? d1.prepare(`update products set ${VALUE_COLUMNS} where id = ?`).bind(...valueParams(merged), intoId)
        : d1.prepare(`update foods set ${VALUE_COLUMNS} where id = ?`).bind(...valueParams(merged), into.foodId),
      dropEmptyFoods(d1),
    ]);
    await syncPiecePortions(d1, before, [intoId], [into.foodId!]);

    return c.json<Created>({ id: intoId });
  });
