import { Hono } from "hono";
import type { Created, Food, FoodProposal } from "../../shared/api";
import { NUTRITION_KEYS } from "../../shared/nutrition";
import { foodMergeInput, foodRejectInput } from "../../shared/schemas";
import type { AppEnv } from "../app";
import { HttpError, notFound, parseBody } from "../http";
import { AiError, type FoodSummary } from "../services/ai/types";
import { dropEmptyFoods, measureOf, VALUE_COLUMNS, valueParams, VALUES_SELECT, type Values } from "./products";
import { bumpUsage, type AiFactory } from "./scan";

/** Merge proposals a day (one model call each), counted apart from scans: they never use up each other's room. */
export const PROPOSALS_DAILY_LIMIT = 10;

type ProductRow = { id: number; foodId: number; name: string; brand: string | null; unit: string };

/** Pairs of foods, smaller id first (how rejections are stored). */
const pairs = (ids: number[]) => ids.flatMap((a, i) => ids.slice(i + 1).map((b) => (a < b ? [a, b] : [b, a]) as [number, number]));
const pairKey = ([a, b]: [number, number]) => `${a}-${b}`;

const sameValues = (a: Values, b: Values) => a.avgPieceAmount === b.avgPieceAmount && NUTRITION_KEYS.every((k) => a[k] === b[k]);
const noNutrition = (v: Values) => NUTRITION_KEYS.every((k) => v[k] == null);

/**
 * What a product of a merged food ends up with: the remaining food's values (null), or values of its own. Known values
 * never change; unknown nutrition is filled from the food (a product with only a piece weight keeps it and takes the
 * food's nutrition).
 */
function valuesAfterMerge(p: Values, target: Values): Values | null {
  if (sameValues(p, target)) return null;
  if (noNutrition(p)) return p.avgPieceAmount == null || p.avgPieceAmount === target.avgPieceAmount ? null : { ...target, avgPieceAmount: p.avgPieceAmount };
  return p;
}

async function loadFoods(d1: D1Database) {
  const [foods, products, rejections] = await d1.batch<unknown>([
    d1.prepare("select id, name from foods"),
    d1.prepare("select id, food_id as foodId, name, brand, unit from products order by id"),
    d1.prepare("select food_a as a, food_b as b from food_merge_rejections"),
  ]);
  const productsOf = new Map<number, ProductRow[]>();
  for (const p of products!.results as ProductRow[]) productsOf.set(p.foodId, [...(productsOf.get(p.foodId) ?? []), p]);
  return {
    foods: (foods!.results as { id: number; name: string }[]).filter((f) => productsOf.has(f.id)),
    productsOf,
    rejected: new Set((rejections!.results as { a: number; b: number }[]).map((r) => pairKey([r.a, r.b]))),
  };
}

/**
 * /api/foods — foods with their values; proposals of foods to merge (AI, to be confirmed), merging and turning a
 * proposal down. Foods are otherwise created, renamed and emptied through products.
 */
export function createFoodRoutes(aiFactory: AiFactory) {
  return new Hono<AppEnv>()
    .get("/", async (c) => {
      const { results } = await c.env.DB.prepare(
        `select f.id, f.name, count(p.id) as productCount, f.avg_piece_amount as avgPieceAmount,
                f.kcal_100 as kcal100, f.protein_100 as protein100, f.fat_100 as fat100, f.carbs_100 as carbs100,
                f.sugars_100 as sugars100, f.saturated_fat_100 as saturatedFat100, f.fiber_100 as fiber100,
                f.salt_100 as salt100, f.nutrition_source as nutritionSource
           from foods f left join products p on p.food_id = f.id
          group by f.id
          order by f.name collate nocase`,
      ).all<Food>();
      return c.json(results);
    })
    /**
     * Groups of foods that look like the same thing, from the model (names in another language, brands, sizes), checked
     * here: known foods only, each in one group, one measure (g/pieces or ml), never a group whose pairs were all turned down.
     */
    .post("/proposals", async (c) => {
      const ai = aiFactory(c.env);
      if (!ai) throw new HttpError(503, { error: "internal_error", message: "Proposte non disponibili (manca la chiave AI)" });
      const d1 = c.env.DB;
      const { foods, productsOf, rejected } = await loadFoods(d1);
      const measure = (id: number) => measureOf(productsOf.get(id)![0]!.unit);
      const summaries: FoodSummary[] = foods.map((f) => ({
        id: f.id,
        name: f.name,
        measure: measure(f.id),
        products: productsOf.get(f.id)!.map((p) => (p.brand ? `${p.name} (${p.brand})` : p.name)),
      }));
      if (summaries.length < 2) return c.json<FoodProposal[]>([]);

      if ((await bumpUsage(d1, "proposals")) > PROPOSALS_DAILY_LIMIT) {
        throw new HttpError(429, { error: "conflict", message: `Limite di ${PROPOSALS_DAILY_LIMIT} ricerche al giorno raggiunto: riprova domani` });
      }
      await bumpUsage(d1, "ai_calls"); // every model call, as for scans
      let groups;
      try {
        groups = await ai.groupFoods(summaries);
      } catch (err) {
        if (err instanceof AiError) throw new HttpError(502, { error: "internal_error", message: err.message });
        throw err;
      }

      const byId = new Map(foods.map((f) => [f.id, f]));
      const used = new Set<number>();
      const proposals: FoodProposal[] = [];
      for (const g of groups) {
        const ids = [...new Set(g.foodIds)].filter((id) => byId.has(id) && !used.has(id));
        if (ids.length < 2 || new Set(ids.map(measure)).size > 1) continue;
        if (pairs(ids).every((p) => rejected.has(pairKey(p)))) continue;
        ids.forEach((id) => used.add(id));
        proposals.push({
          name: g.name,
          foods: ids.map((id) => ({
            id,
            name: byId.get(id)!.name,
            products: productsOf.get(id)!.map(({ id: pid, name, brand }) => ({ id: pid, name, brand })),
          })),
        });
      }
      return c.json(proposals);
    })
    /**
     * Merges foods into one named `name`. No product's known values change: where they differ from the remaining food's,
     * the product keeps them as its own; unknown nutrition is filled from the food (`valuesAfterMerge`). The remaining food is the first with values (else the first). Foods left out of a
     * proposal (`excludedIds`) are never proposed with it again. One batch.
     */
    .post("/merge", async (c) => {
      const { foodIds, name, excludedIds } = await parseBody(c, foodMergeInput);
      const d1 = c.env.DB;
      const ids = JSON.stringify([...foodIds, ...excludedIds]);
      const [foodRows, productRows] = await d1.batch<unknown>([
        d1.prepare(`select id, ${VALUES_SELECT} from foods where id in (select value from json_each(?))`).bind(ids),
        d1
          .prepare(`select id, food_id as foodId, unit, own_values as own, ${VALUES_SELECT} from product_facts where food_id in (select value from json_each(?))`)
          .bind(JSON.stringify(foodIds)),
      ]);
      const foods = new Map((foodRows!.results as (Values & { id: number })[]).map((f) => [f.id, f]));
      if ([...foodIds, ...excludedIds].some((id) => !foods.has(id))) throw notFound("Alimento non trovato");
      const products = productRows!.results as (Values & { id: number; foodId: number; unit: string; own: number })[];
      if (new Set(products.map((p) => measureOf(p.unit))).size > 1) {
        throw new HttpError(400, { error: "invalid_input", message: "Non si uniscono alimenti in millilitri con alimenti in grammi o pezzi" });
      }

      const targetId = foodIds.find((id) => foods.get(id)!.nutritionSource != null) ?? foodIds[0]!;
      // The name may be one of the merged foods' (they go), never another food's.
      const taken = await d1
        .prepare("select 1 from foods where lower(name) = lower(?) and id not in (select value from json_each(?))")
        .bind(name, JSON.stringify(foodIds))
        .first();
      if (taken) throw new HttpError(409, { error: "conflict", message: `Esiste già un altro alimento «${name}»: scegli un altro nome` });
      const target = foods.get(targetId)!;
      const keepOwn = products
        .filter((p) => p.foodId !== targetId && !p.own)
        .flatMap((p) => {
          const own = valuesAfterMerge(p, target);
          return own ? [{ id: p.id, values: own }] : [];
        });
      const others = JSON.stringify(foodIds.filter((id) => id !== targetId));
      await d1
        .batch([
          ...keepOwn.map((p) => d1.prepare(`update products set own_values = 1, ${VALUE_COLUMNS} where id = ?`).bind(...valueParams(p.values), p.id)),
          d1.prepare("update products set food_id = ? where food_id in (select value from json_each(?))").bind(targetId, others),
          dropEmptyFoods(d1),
          d1.prepare("update foods set name = ? where id = ?").bind(name, targetId),
          ...excludedIds.map((id) => d1.prepare("insert or ignore into food_merge_rejections (food_a, food_b) values (?, ?)").bind(...(id < targetId ? [id, targetId] : [targetId, id]))),
        ]);
      return c.json<Created>({ id: targetId });
    })
    /** "Not the same food": every pair of these foods is never proposed together again. */
    .post("/rejections", async (c) => {
      const { foodIds } = await parseBody(c, foodRejectInput);
      const d1 = c.env.DB;
      const { results } = await d1.prepare("select id from foods where id in (select value from json_each(?))").bind(JSON.stringify(foodIds)).all();
      if (results.length !== foodIds.length) throw notFound("Alimento non trovato");
      await d1.batch(pairs(foodIds).map(([a, b]) => d1.prepare("insert or ignore into food_merge_rejections (food_a, food_b) values (?, ?)").bind(a, b)));
      return c.body(null, 204);
    });
}
