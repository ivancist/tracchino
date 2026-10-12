import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { DiaryDay, Food, PriceStats, Product } from "../../shared/api";
import { createTestApi } from "../helpers/api";
import { resetDb } from "../helpers/db";

let api: Awaited<ReturnType<typeof createTestApi>>;

beforeEach(async () => {
  await resetDb();
  api = await createTestApi();
});

const product = async (id: number) => (await api.get<Product>(`/api/products/${id}`)).body;
const foods = async () => (await api.get<Food[]>("/api/foods")).body;
const portions = async (id: number) =>
  (await env.DB.prepare("select name, amount from portions where product_id = ? order by id").bind(id).all()).results;
const yogurt = { unit: "g" as const, packageAmount: 500, kcal100: 97, protein100: 9, fat100: 5 };

describe("foods and variants", () => {
  it("a new product makes a food of its name, holding the values; the product inherits them", async () => {
    const id = await api.product({ name: "Yogurt greco", brand: "Neogal", ...yogurt });
    expect(await product(id)).toMatchObject({ foodName: "Yogurt greco", variantCount: 1, ownValues: false, kcal100: 97, protein100: 9 });
    expect(await foods()).toEqual([
      expect.objectContaining({ name: "Yogurt greco", productCount: 1, kcal100: 97, protein100: 9, fat100: 5, nutritionSource: "manual" }),
    ]);
    // Stored on the food only: the product's own columns stay empty
    const row = await env.DB.prepare("select kcal_100 as kcal, own_values as own from products where id = ?").bind(id).first();
    expect(row).toEqual({ kcal: null, own: 0 });
  });

  it("another brand joins by food name (any case) and inherits; with values of its own it keeps them", async () => {
    const neogal = await api.product({ name: "Yogurt greco", brand: "Neogal", ...yogurt });
    const fage = await api.product({ name: "Yogurt greco 0%", brand: "Fage", unit: "g", foodName: "yogurt GRECO" });
    expect(await product(fage)).toMatchObject({ foodId: (await product(neogal)).foodId, variantCount: 2, ownValues: false, kcal100: 97 });

    const lidl = await api.product({ name: "Yogurt greco 0%", brand: "Lidl", unit: "g", foodName: "Yogurt greco", ownValues: true, kcal100: 57, protein100: 10 });
    expect(await product(lidl)).toMatchObject({ variantCount: 3, ownValues: true, kcal100: 57, protein100: 10, fat100: null });
    expect(await product(neogal)).toMatchObject({ kcal100: 97 }); // untouched
    expect((await foods())[0]).toMatchObject({ productCount: 3, kcal100: 97 });
  });

  it("editing a variant's inherited values changes the food, for every variant", async () => {
    const neogal = await api.product({ name: "Yogurt greco", brand: "Neogal", ...yogurt });
    const fage = await api.product({ name: "Yogurt greco", brand: "Fage", unit: "g", foodName: "Yogurt greco" });
    const { foodId } = await product(fage);
    await api.patch(`/api/products/${fage}`, { name: "Yogurt greco", brand: "Fage", unit: "g", foodId, kcal100: 100, protein100: 9, fat100: 5 });
    expect(await product(neogal)).toMatchObject({ kcal100: 100 });

    // Own values, then back to the food's: the own copy is cleared, the food's apply
    await api.patch(`/api/products/${fage}`, { name: "Yogurt greco", unit: "g", foodId, ownValues: true, kcal100: 120 });
    expect(await product(fage)).toMatchObject({ ownValues: true, kcal100: 120, protein100: null });
    expect(await product(neogal)).toMatchObject({ kcal100: 100 });
    await api.patch(`/api/products/${fage}`, { name: "Yogurt greco", unit: "g", foodId, kcal100: 100, protein100: 9, fat100: 5 });
    expect(await product(fage)).toMatchObject({ ownValues: false, kcal100: 100, protein100: 9 });
    const row = await env.DB.prepare("select kcal_100 as kcal from products where id = ?").bind(fage).first();
    expect(row).toEqual({ kcal: null });
  });

  it("an edit without a food keeps the product's; a food left empty goes; renaming through foodName", async () => {
    const a = await api.product({ name: "Avena", unit: "g", kcal100: 370 });
    const b = await api.product({ name: "Fiocchi d'avena", brand: "Tre Mulini", unit: "g", kcal100: 363 });
    const avena = (await product(a)).foodId;
    await api.patch(`/api/products/${b}`, { name: "Fiocchi d'avena bio", unit: "g", kcal100: 363 }); // no food named: stays
    expect(await product(b)).toMatchObject({ foodName: "Fiocchi d'avena" });

    // Moved into "Avena" (inheriting): its old food has no variants left and goes
    await api.patch(`/api/products/${b}`, { name: "Fiocchi d'avena bio", unit: "g", foodId: avena, kcal100: 370 });
    expect((await foods()).map((f) => [f.name, f.productCount])).toEqual([["Avena", 2]]);

    // Renamed from a variant
    await api.patch(`/api/products/${b}`, { name: "Fiocchi d'avena bio", unit: "g", foodId: avena, foodName: "Fiocchi d'avena", kcal100: 370 });
    expect(await product(a)).toMatchObject({ foodName: "Fiocchi d'avena" });

    // Deleting the last variant deletes the food
    await api.del(`/api/products/${a}`);
    await api.del(`/api/products/${b}`);
    expect(await foods()).toEqual([]);
  });

  it("renaming a food to another food's name → 409; unknown food → 400; ml can't join grams, pieces can", async () => {
    const a = await api.product({ name: "Latte", unit: "ml" });
    const b = await api.product({ name: "Banane", unit: "g" });
    const latte = (await product(a)).foodId;
    const banane = (await product(b)).foodId;
    expect((await api.patch(`/api/products/${b}`, { name: "Banane", unit: "g", foodId: banane, foodName: "Latte" })).status).toBe(409);
    expect((await api.post("/api/products", { name: "X", unit: "g", foodId: 9999 })).status).toBe(400);
    expect((await api.post("/api/products", { name: "Latte in polvere", unit: "g", foodId: latte })).status).toBe(400);
    expect((await api.post("/api/products", { name: "Banane", brand: "Chiquita", unit: "pz", foodId: banane })).status).toBe(201);
    expect((await api.post("/api/products", { name: "X", unit: "g", ownValues: "yes" })).status).toBe(400);
  });

  it("the piece weight is the food's: 'Pezzo' follows it on every inheriting variant, and a 'Pezzo' portion sets it", async () => {
    const loose = await api.product({ name: "Banane", unit: "g", avgPieceAmount: 120 });
    const chiquita = await api.product({ name: "Banane", brand: "Chiquita", unit: "pz", foodName: "Banane" });
    expect(await product(chiquita)).toMatchObject({ avgPieceAmount: 120 });
    expect(await portions(chiquita)).toEqual([{ name: "Pezzo", amount: 120 }]);

    // 130 g from the Chiquita: the food changes, both "Pezzo" portions follow (they matched the old weight)
    const foodId = (await product(loose)).foodId;
    await api.patch(`/api/products/${chiquita}`, { name: "Banane", brand: "Chiquita", unit: "pz", foodId, avgPieceAmount: 130 });
    expect(await portions(loose)).toEqual([{ name: "Pezzo", amount: 130 }]);
    expect(await portions(chiquita)).toEqual([{ name: "Pezzo", amount: 130 }]);

    // A "Pezzo" portion of 140 g on the loose ones: the food's weight, and the Chiquita's "Pezzo" follows
    const [{ id: pezzo }] = (await env.DB.prepare("select id from portions where product_id = ?").bind(loose).all<{ id: number }>()).results as [{ id: number }];
    expect((await api.patch(`/api/portions/${pezzo}`, { name: "Pezzo", amount: 140 })).status).toBe(200);
    expect(await product(chiquita)).toMatchObject({ avgPieceAmount: 140 });
    expect(await portions(chiquita)).toEqual([{ name: "Pezzo", amount: 140 }]);

    // A variant with its own weight is left alone
    await api.patch(`/api/products/${chiquita}`, { name: "Banane", brand: "Chiquita", unit: "pz", foodId, ownValues: true, avgPieceAmount: 150 });
    await api.patch(`/api/portions/${pezzo}`, { name: "Pezzo", amount: 120 });
    expect(await product(chiquita)).toMatchObject({ avgPieceAmount: 150 });
    expect(await portions(chiquita)).toEqual([{ name: "Pezzo", amount: 150 }]);
  });

  it("merging across foods: the source's food goes, the target's food takes the source's nutrition if it had none", async () => {
    const keep = await api.product({ name: "Uova", unit: "pz" });
    const dup = await api.product({ name: "Uova fresche", unit: "pz", kcal100: 128, avgPieceAmount: 60 });
    expect((await api.post(`/api/products/${dup}/merge`, { intoId: keep })).status).toBe(200);
    expect(await product(keep)).toMatchObject({ foodName: "Uova", kcal100: 128, avgPieceAmount: 60, ownValues: false });
    expect((await foods()).map((f) => [f.name, f.kcal100])).toEqual([["Uova", 128]]);
    expect(await portions(keep)).toEqual([{ name: "Pezzo", amount: 60 }]);
  });

  it("diary and price stats use the food: an inheriting variant's entry counts the food's kcal; prices across variants", async () => {
    const store = await api.store();
    const neogal = await api.product({ name: "Yogurt greco", brand: "Neogal", ...yogurt });
    const fage = await api.product({ name: "Yogurt greco", brand: "Fage", unit: "g", packageAmount: 500, foodName: "Yogurt greco" });
    await api.post("/api/diary", { date: "2026-10-01", meal: "colazione", productId: fage, amount: 200 });
    const day = (await api.get<DiaryDay>("/api/diary?date=2026-10-01")).body;
    expect(day.totals.kcal).toMatchObject({ value: 194 }); // 200 g × 97 kcal / 100 g

    await api.receipt({ storeId: store, date: "2026-10-01", items: [{ productId: neogal, priceFullCents: 300, packages: 1 }] });
    await api.receipt({ storeId: store, date: "2026-10-02", items: [{ productId: fage, priceFullCents: 200, packages: 1 }] });
    const { foodId } = await product(fage);
    const stats = (await api.get<PriceStats>(`/api/stats/foods/${foodId}`)).body;
    expect(stats.purchases).toHaveLength(2);
    expect(stats.byStore[0]).toMatchObject({ purchases: 2, perKilo: { cents: 500, estimated: false, lines: 2 } }); // 500 c / 1 kg over both brands
    expect((await api.get("/api/stats/foods/999")).status).toBe(404);
  });
});
