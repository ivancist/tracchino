import { Hono } from "hono";
import type { Created, PantryItem, PantryVariant, ShoppingListItem } from "../../shared/api";
import { addDays, todayRome } from "../../shared/dates";
import { unitCost, type Purchase } from "../../shared/diary";
import {
  CONSUMPTION_WINDOW_DAYS,
  consumptionRate,
  estimateStock,
  finishedForecast,
  foodStock,
  forecast,
  isReliable,
  monthlyUse,
  suggestedPackages,
  worthSuggesting,
  type PantryConsumption,
  type StockAdjustment,
} from "../../shared/pantry";
import type { ProductQuantityInfo } from "../../shared/pricing";
import { applyPurchases, type BoughtLine, type ListEntry } from "../../shared/shopping";
import { DISMISS_LATER_DAYS, dismissInput, pantryQuery, shoppingItemInput, shoppingItemUpdate, stockInput } from "../../shared/schemas";
import type { ProductUnit } from "../../shared/types";
import type { AppEnv } from "../app";
import { isDayComplete } from "../diary-day";
import { HttpError, notFound, parseBody, parseId, parseQuery } from "../http";

const MAX_LIST_ITEMS = 500;

const LIST_SELECT = `
  select s.id, s.product_id as productId, coalesce(p.name, s.name) as name, p.brand, p.unit,
         p.package_amount as packageAmount, s.packages
    from shopping_list_items s left join products p on p.id = s.product_id`;

/**
 * Statements that take a new receipt's lines off the shopping list (same product, else same food). The list is read
 * just before the receipt's batch and the resulting writes run inside it (single user: no concurrent edits to lose).
 */
export async function shoppingListStatements(d1: D1Database, items: { productId: number; packages: number | null }[]) {
  if (items.length === 0) return [];
  const [list, foods] = await d1.batch<unknown>([
    d1.prepare(
      `select s.id, s.product_id as productId, p.food_id as foodId, s.packages
         from shopping_list_items s left join products p on p.id = s.product_id
        order by s.id`,
    ),
    d1
      .prepare("select id, food_id as foodId from products where id in (select value from json_each(?))")
      .bind(JSON.stringify(items.map((i) => i.productId))),
  ]);
  const foodOf = new Map((foods!.results as { id: number; foodId: number | null }[]).map((f) => [f.id, f.foodId]));
  const bought: BoughtLine[] = items.map((i) => ({ productId: i.productId, foodId: foodOf.get(i.productId) ?? null, packages: i.packages }));
  const { deleted, updated } = applyPurchases(list!.results as ListEntry[], bought);
  return [
    ...deleted.map((id) => d1.prepare("delete from shopping_list_items where id = ?").bind(id)),
    ...updated.map((u) => d1.prepare("update shopping_list_items set packages = ? where id = ?").bind(u.packages, u.id)),
  ];
}

/** /api/shopping-list — what the owner chose to buy. */
export const shoppingListRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(`${LIST_SELECT} order by s.id`).all<ShoppingListItem>();
    return c.json(results);
  })
  .post("/", async (c) => {
    const input = await parseBody(c, shoppingItemInput);
    const d1 = c.env.DB;
    if (input.productId != null) {
      const product = await d1.prepare("select id from products where id = ?").bind(input.productId).first();
      if (!product) throw notFound("Prodotto non trovato");
      // Already on the list: the packages add up instead of a second row.
      const existing = await d1
        .prepare("select id, packages from shopping_list_items where product_id = ? order by id limit 1")
        .bind(input.productId)
        .first<{ id: number; packages: number | null }>();
      if (existing) {
        const packages = existing.packages == null && input.packages == null ? null : Math.min(99, (existing.packages ?? 1) + (input.packages ?? 1));
        await d1.prepare("update shopping_list_items set packages = ? where id = ?").bind(packages, existing.id).run();
        return c.json<Created>({ id: existing.id });
      }
    }
    const count = await d1.prepare("select count(*) as n from shopping_list_items").first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_LIST_ITEMS) {
      throw new HttpError(409, { error: "conflict", message: `La lista ha già ${MAX_LIST_ITEMS} voci: spunta quelle comprate` });
    }
    const row = await d1
      .prepare("insert into shopping_list_items (product_id, name, packages) values (?, ?, ?) returning id")
      .bind(input.productId, input.productId != null ? null : input.name, input.packages)
      .first<{ id: number }>();
    return c.json<Created>({ id: row!.id }, 201);
  })
  .patch("/:id", async (c) => {
    const id = parseId(c);
    const { packages } = await parseBody(c, shoppingItemUpdate);
    const row = await c.env.DB.prepare("update shopping_list_items set packages = ? where id = ? returning id").bind(packages, id).first();
    if (!row) throw notFound("Voce non trovata");
    return c.json<Created>({ id });
  })
  .delete("/:id", async (c) => {
    const id = parseId(c);
    const row = await c.env.DB.prepare("delete from shopping_list_items where id = ? returning id").bind(id).first();
    if (!row) throw notFound("Voce non trovata");
    return c.body(null, 204);
  });

type ProductRow = ProductQuantityInfo & { id: number; foodId: number; foodName: string; name: string; brand: string | null; unit: ProductUnit };
type Bought = Purchase & { createdAt: number; people: number };

/** Products the pantry covers: bought in the app, eaten in the window, or with a stock correction. */
const SCOPE = `(select product_id from diary_entries where date between ?1 and ?2
                union select product_id from stock_adjustments
                union select product_id from receipt_items)`;

/**
 * /api/pantry — per food (every variant together): stock, forecast, suggestion and monthly use of the foods bought,
 * eaten in the last 14 days or with a stock correction; each variant's own stock and latest price.
 */
export const pantryRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { costMode, windowDays } = parseQuery(c, pantryQuery);
    const today = todayRome();
    const from = addDays(today, -(CONSUMPTION_WINDOW_DAYS - 1));
    const d1 = c.env.DB;
    // Every variant of a covered food, even one never bought nor eaten: it shows with no stock.
    const FOOD_SCOPE = `(select id from products where food_id in (select food_id from products where id in ${SCOPE}))`;
    const [products, diary, logged, purchases, adjustments, list, dismissals] = await d1.batch<unknown>([
      d1
        .prepare(
          `select p.id, p.food_id as foodId, f.name as foodName, p.name, p.brand, p.unit, p.package_amount as packageAmount,
                  p.avg_piece_amount as avgPieceAmount
             from product_facts p join foods f on f.id = p.food_id
            where p.id in ${FOOD_SCOPE}
            order by p.id`,
        )
        .bind(from, today),
      // Every entry of those products: stock counts consumption since the first purchase or correction, which may be older.
      d1
        .prepare(`select product_id as productId, date, meal, amount, created_at as createdAt from diary_entries where date <= ?2 and product_id in ${FOOD_SCOPE}`)
        .bind(from, today),
      d1.prepare("select distinct date from diary_entries where date between ? and ?").bind(from, today),
      d1
        .prepare(
          `select ri.product_id as productId, r.date, r.created_at as createdAt, ri.price_paid_cents as paidCents, ri.packages, ri.pieces, ri.amount,
                  coalesce(ri.split_count, r.split_count) as people
             from receipt_items ri join receipts r on r.id = ri.receipt_id
            where ri.product_id in ${FOOD_SCOPE}
            order by r.date, r.created_at, r.id, ri.id`,
        )
        .bind(from, today),
      d1.prepare(
        `select productId, date, amount, createdAt from (
           select product_id as productId, date, amount, created_at as createdAt,
                  row_number() over (partition by product_id order by created_at desc, id desc) as rn
             from stock_adjustments
         ) where rn = 1`,
      ),
      d1.prepare("select distinct product_id as productId from shopping_list_items where product_id is not null"),
      // Turned down: "Non suggerire" (no end) or "Non ora" still running.
      d1.prepare("select product_id as productId from suggestion_dismissals where until is null or until >= ?").bind(today),
    ]);
    const todayComplete = await isDayComplete(d1, today);
    const loggedDays = (logged!.results as { date: string }[]).map((r) => r.date);
    const inList = new Set((list!.results as { productId: number }[]).map((r) => r.productId));
    const dismissed = new Set((dismissals!.results as { productId: number }[]).map((r) => r.productId));
    const latestAdjustment = new Map((adjustments!.results as (StockAdjustment & { productId: number })[]).map((a) => [a.productId, a]));
    const eatenBy = new Map<number, (PantryConsumption & { productId: number })[]>();
    for (const e of diary!.results as (PantryConsumption & { productId: number })[]) eatenBy.set(e.productId, [...(eatenBy.get(e.productId) ?? []), e]);
    const boughtBy = new Map<number, Bought[]>();
    for (const p of purchases!.results as (Bought & { productId: number })[]) boughtBy.set(p.productId, [...(boughtBy.get(p.productId) ?? []), p]);

    const byFood = new Map<number, ProductRow[]>();
    for (const p of products!.results as ProductRow[]) byFood.set(p.foodId, [...(byFood.get(p.foodId) ?? []), p]);

    const items: PantryItem[] = [...byFood.values()].map((rows) => {
      const variants = rows.map((p) => {
        const bought = boughtBy.get(p.id) ?? [];
        const adjustment = latestAdjustment.get(p.id) ?? null;
        const variant: PantryVariant = {
          productId: p.id,
          name: p.name,
          brand: p.brand,
          unit: p.unit,
          packageAmount: p.packageAmount,
          avgPieceAmount: p.avgPieceAmount,
          lastPurchase: bought.length ? (({ date, paidCents, packages, pieces, amount }) => ({ date, paidCents, packages, pieces, amount }))(bought.at(-1)!) : null,
          stock: estimateStock(bought, eatenBy.get(p.id) ?? [], p, today, adjustment),
        };
        return { variant, counted: bought.length > 0 || adjustment != null };
      });
      // The variant to buy: the last bought, else the last eaten, else the first.
      const lastBought = rows
        .flatMap((p) => (boughtBy.get(p.id) ?? []).map((b) => ({ p, key: `${b.date}|${String(b.createdAt).padStart(15, "0")}` })))
        .sort((x, y) => x.key.localeCompare(y.key))
        .at(-1)?.p;
      const lastEaten = rows
        .flatMap((p) => (eatenBy.get(p.id) ?? []).map((e) => ({ p, key: `${e.date}|${String(e.createdAt ?? 0).padStart(15, "0")}` })))
        .sort((x, y) => x.key.localeCompare(y.key))
        .at(-1)?.p;
      const main = lastBought ?? lastEaten ?? rows[0]!;

      const eaten = rows.flatMap((p) => eatenBy.get(p.id) ?? []);
      const bought = rows.flatMap((p) => (boughtBy.get(p.id) ?? []).map((b) => ({ ...b, product: p })));
      const rate = consumptionRate(eaten, loggedDays, today, CONSUMPTION_WINDOW_DAYS, todayComplete);
      const stock = foodStock(variants.map((v) => ({ stock: v.variant.stock, counted: v.counted })));
      const cost = unitCost(bought, main, today, costMode, windowDays);
      const reliable = rate != null && isReliable(rate);
      // No stock left is "finished" even without a usable rate (tuna bought and eaten the same day, or marked finished).
      const outlook = !stock ? null : stock.amount <= 0 ? finishedForecast(today) : reliable ? forecast(stock.amount, rate, today) : null;
      const use = reliable ? monthlyUse(rate, main.packageAmount, cost) : { packageEveryDays: null, packagesPerMonth: null, costPerMonthCents: null };
      const mainVariant = variants.find((v) => v.variant.productId === main.id)!.variant;
      return {
        foodId: main.foodId,
        name: main.foodName,
        productId: main.id,
        brand: main.brand,
        unit: main.unit,
        packageAmount: main.packageAmount,
        avgPieceAmount: main.avgPieceAmount,
        lastPurchase: mainVariant.lastPurchase,
        variants: variants.map((v) => v.variant),
        rate,
        stock,
        forecast: outlook,
        suggestedPackages: rate ? suggestedPackages(rate, main.packageAmount) : main.packageAmount ? 1 : null,
        ...use,
        costEstimated: cost?.estimated ?? false,
        inList: rows.some((p) => inList.has(p.id)),
        suggested: !rows.some((p) => dismissed.has(p.id)) && worthSuggesting(outlook, rate, stock, today),
      };
    });
    // Soonest to run out first; unknown stock last.
    items.sort((a, b) => (a.forecast?.daysLeft ?? Infinity) - (b.forecast?.daysLeft ?? Infinity) || a.name.localeCompare(b.name, "it"));
    return c.json(items);
  })
  /** Turns a suggestion down: for DISMISS_LATER_DAYS ("Non ora") or until bought again ("Non suggerire"). */
  .post("/:id/dismiss", async (c) => {
    const productId = parseId(c);
    const { mode } = await parseBody(c, dismissInput);
    const d1 = c.env.DB;
    const product = await d1.prepare("select id from products where id = ?").bind(productId).first();
    if (!product) throw notFound("Prodotto non trovato");
    // "Non ora" hides today and the following days: a week means until today + 6.
    const until = mode === "later" ? addDays(todayRome(), DISMISS_LATER_DAYS - 1) : null;
    await d1
      .prepare(
        `insert into suggestion_dismissals (product_id, until) values (?1, ?2)
           on conflict (product_id) do update set until = ?2, created_at = cast(unixepoch('subsec') * 1000 as integer)`,
      )
      .bind(productId, until)
      .run();
    return c.json<Created>({ id: productId }, 201);
  })
  /** Stock correction: "today I have `amount` g/ml left" (0 = finished). */
  .post("/:id/stock", async (c) => {
    const productId = parseId(c);
    const { amount } = await parseBody(c, stockInput);
    const d1 = c.env.DB;
    const product = await d1.prepare("select id from products where id = ?").bind(productId).first();
    if (!product) throw notFound("Prodotto non trovato");
    // Only the latest correction counts: older ones of the product are dropped with it.
    const [inserted] = await d1.batch<{ id: number }>([
      d1.prepare("insert into stock_adjustments (product_id, date, amount) values (?, ?, ?) returning id").bind(productId, todayRome(), amount),
      d1
        .prepare("delete from stock_adjustments where product_id = ?1 and id <> (select max(id) from stock_adjustments where product_id = ?1)")
        .bind(productId),
    ]);
    return c.json<Created>({ id: inserted!.results[0]!.id }, 201);
  });
