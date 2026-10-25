import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { DiaryDay, Food, FoodProposal, PriceStats, Product } from "../../shared/api";
import { AiError, type FoodGroup, type FoodSummary, type ReceiptAi } from "../../worker/services/ai/types";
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

  it("editing a variant's inherited values makes them its own; only updateFood changes the food, for every variant", async () => {
    const neogal = await api.product({ name: "Yogurt greco", brand: "Neogal", ...yogurt });
    const fage = await api.product({ name: "Yogurt greco", brand: "Fage", unit: "g", foodName: "Yogurt greco" });
    const { foodId } = await product(fage);
    // Typed without asking for the food: the Fage's own, the Neogal and the food keep 97
    await api.patch(`/api/products/${fage}`, { name: "Yogurt greco", brand: "Fage", unit: "g", foodId, kcal100: 110, protein100: 9, fat100: 5 });
    expect(await product(fage)).toMatchObject({ ownValues: true, kcal100: 110, protein100: 9 });
    expect(await product(neogal)).toMatchObject({ ownValues: false, kcal100: 97 });
    expect((await foods())[0]).toMatchObject({ kcal100: 97 });

    // The food's values, unchanged: the Fage inherits again
    await api.patch(`/api/products/${fage}`, { name: "Yogurt greco", brand: "Fage", foodId, ...yogurt });
    expect(await product(fage)).toMatchObject({ ownValues: false, kcal100: 97 });

    // Explicit request: the food changes, for both
    await api.patch(`/api/products/${fage}`, { name: "Yogurt greco", brand: "Fage", unit: "g", foodId, updateFood: true, kcal100: 100, protein100: 9, fat100: 5 });
    expect(await product(neogal)).toMatchObject({ kcal100: 100 });
    expect(await product(fage)).toMatchObject({ ownValues: false, kcal100: 100 });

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

    // 130 g for the food, on request: both "Pezzo" portions follow (they matched the old weight)
    const foodId = (await product(loose)).foodId;
    await api.patch(`/api/products/${chiquita}`, { name: "Banane", brand: "Chiquita", unit: "pz", foodId, updateFood: true, avgPieceAmount: 130 });
    expect(await portions(loose)).toEqual([{ name: "Pezzo", amount: 130 }]);
    expect(await portions(chiquita)).toEqual([{ name: "Pezzo", amount: 130 }]);

    // 150 g typed on the Chiquita alone: its own weight, the loose ones keep 130
    await api.patch(`/api/products/${chiquita}`, { name: "Banane", brand: "Chiquita", unit: "pz", foodId, avgPieceAmount: 150 });
    expect(await product(chiquita)).toMatchObject({ ownValues: true, avgPieceAmount: 150 });
    expect(await portions(chiquita)).toEqual([{ name: "Pezzo", amount: 150 }]);
    expect(await product(loose)).toMatchObject({ ownValues: false, avgPieceAmount: 130 });
    expect(await portions(loose)).toEqual([{ name: "Pezzo", amount: 130 }]);
  });

  it("a 'Pezzo' portion sets the food's weight when the product is alone in it, else the product's own (the others don't change)", async () => {
    const loose = await api.product({ name: "Banane", unit: "g", kcal100: 89, avgPieceAmount: 120 });
    const pezzo = async (id: number) =>
      ((await env.DB.prepare("select id from portions where product_id = ? and name = 'Pezzo'").bind(id).first<{ id: number }>())!).id;
    expect((await api.patch(`/api/portions/${await pezzo(loose)}`, { name: "Pezzo", amount: 125 })).status).toBe(200);
    expect((await foods())[0]).toMatchObject({ avgPieceAmount: 125 });

    const bio = await api.product({ name: "Banane", brand: "Bio", unit: "pz", foodName: "Banane" });
    expect((await api.patch(`/api/portions/${await pezzo(loose)}`, { name: "Pezzo", amount: 140 })).status).toBe(200);
    expect(await product(loose)).toMatchObject({ ownValues: true, avgPieceAmount: 140, kcal100: 89 });
    expect(await product(bio)).toMatchObject({ ownValues: false, avgPieceAmount: 125 });
    expect(await portions(bio)).toEqual([{ name: "Pezzo", amount: 125 }]);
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

describe("foods: more cases", () => {
  it("a new variant with values (typed, or from Open Food Facts) keeps them as its own; the food and the other variants don't change", async () => {
    const neogal = await api.product({ name: "Yogurt greco", brand: "Neogal", ...yogurt });
    const { foodId } = await product(neogal);
    const fage = await api.product({ name: "Fage Total 0%", brand: "Fage", unit: "g", foodId, kcal100: 54, protein100: 10, nutritionSource: "off" });
    expect(await product(fage)).toMatchObject({ ownValues: true, kcal100: 54, protein100: 10, fat100: null, nutritionSource: "off" });
    // Found by name (no food chosen): the same
    const lidl = await api.product({ name: "Yogurt greco", brand: "Lidl", unit: "g", kcal100: 60 });
    expect(await product(lidl)).toMatchObject({ foodId, ownValues: true, kcal100: 60 });
    expect(await product(neogal)).toMatchObject({ ownValues: false, kcal100: 97, protein100: 9 });
    expect((await foods())[0]).toMatchObject({ productCount: 3, kcal100: 97, protein100: 9, fat100: 5 });

    // With the food's own values, unchanged, it inherits; on request a new variant's values become the food's
    const coop = await api.product({ name: "Yogurt greco", brand: "Coop", foodId, ...yogurt });
    expect(await product(coop)).toMatchObject({ ownValues: false, kcal100: 97 });
    const conad = await api.product({ name: "Yogurt greco", brand: "Conad", unit: "g", foodId, updateFood: true, kcal100: 95 });
    expect(await product(conad)).toMatchObject({ ownValues: false, kcal100: 95, protein100: null });
    expect(await product(neogal)).toMatchObject({ kcal100: 95 });
    expect(await product(fage)).toMatchObject({ kcal100: 54 }); // own values: untouched
  });

  it("alone in its food a product's values are the food's: an edit writes them there", async () => {
    const id = await api.product({ name: "Avena", unit: "g", kcal100: 370 });
    await api.patch(`/api/products/${id}`, { name: "Avena", unit: "g", kcal100: 380 });
    expect(await product(id)).toMatchObject({ ownValues: false, kcal100: 380 });
    expect((await foods())[0]).toMatchObject({ kcal100: 380 });
    expect((await api.post("/api/products", { name: "X", unit: "g", updateFood: "yes" })).status).toBe(400);
  });

  it("a product without a food named joins the food of its own name (any case) and inherits, leaving the food's values alone", async () => {
    const first = await api.product({ name: "yogurt GRECO", brand: "Neogal", ...yogurt });
    const second = await api.product({ name: "Yogurt greco", brand: "Fage", unit: "g" });
    expect(await product(second)).toMatchObject({ foodId: (await product(first)).foodId, ownValues: false, kcal100: 97, protein100: 9 });
    expect((await foods())[0]).toMatchObject({ productCount: 2, kcal100: 97 });
  });

  it("an edit that makes a product ml among grams → 400, and nothing changes", async () => {
    const a = await api.product({ name: "Latte di avena", unit: "g", foodName: "Avena" });
    const b = await api.product({ name: "Fiocchi", unit: "g", foodName: "Avena" });
    const foodId = (await product(a)).foodId;
    expect((await api.patch(`/api/products/${b}`, { name: "Fiocchi", unit: "ml", foodId })).status).toBe(400);
    expect(await product(b)).toMatchObject({ unit: "g", foodId });
  });

  it("merging: a product with only a piece weight keeps it and takes the food's nutrition; own-valued variants stay as they are", async () => {
    const eggs = await api.product({ name: "Uova", unit: "pz", kcal100: 128, avgPieceAmount: 60 });
    const xl = await api.product({ name: "Uova XL", unit: "pz", avgPieceAmount: 73 });
    const m = await api.product({ name: "Uova M", unit: "pz", foodName: "Uova medie" });
    const own = await api.product({ name: "Uova bio", unit: "pz", foodName: "Uova medie", ownValues: true, kcal100: 140 });
    const ids = await Promise.all([eggs, xl, m].map(async (id) => (await product(id)).foodId));
    expect((await api.post("/api/foods/merge", { foodIds: [ids[0], ids[1], ids[2]], name: "Uova" })).status).toBe(200);
    expect(await product(xl)).toMatchObject({ ownValues: true, avgPieceAmount: 73, kcal100: 128 });
    expect(await product(m)).toMatchObject({ ownValues: false, avgPieceAmount: 60, kcal100: 128 });
    expect(await product(own)).toMatchObject({ ownValues: true, kcal100: 140, avgPieceAmount: null });
  });
});

describe("merge proposals", () => {
  /** A model that returns `groups` and records what it was asked. */
  function fakeAi(groups: FoodGroup[] | Error) {
    const asked: FoodSummary[][] = [];
    const ai: ReceiptAi = {
      name: "fake",
      extract: async () => {
        throw new Error("unused");
      },
      chooseProducts: async () => [],
      groupFoods: async (foods) => {
        asked.push(foods);
        if (groups instanceof Error) throw groups;
        return groups;
      },
    };
    return { ai, asked };
  }
  const foodOf = async (id: number) => (await product(id)).foodId;

  it("asks the model with names, measure and products; keeps only valid groups of known foods", async () => {
    const pb = await api.product({ name: "Peanut butter", brand: "Lidl", unit: "g" });
    const crema = await api.product({ name: "Crema di arachidi", brand: "rossotono", unit: "g" });
    const tonno = await api.product({ name: "Tonno al naturale", unit: "g" });
    const latte = await api.product({ name: "Latte", unit: "ml" });
    const [fPb, fCrema, fTonno, fLatte] = await Promise.all([pb, crema, tonno, latte].map(foodOf));
    const { ai, asked } = fakeAi([
      { name: "Crema di arachidi", foodIds: [fPb!, fCrema!, 9999] }, // unknown id dropped
      { name: "Tonno", foodIds: [fTonno!] }, // alone: no proposal
      { name: "Bevande", foodIds: [fTonno!, fLatte!] }, // g with ml: dropped
      { name: "Doppio", foodIds: [fCrema!, fTonno!] }, // crema already proposed: tonno alone remains
    ]);
    const withAi = await createTestApi({ ai: () => ai });
    const res = await withAi.post<FoodProposal[]>("/api/foods/proposals", {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        name: "Crema di arachidi",
        foods: [
          { id: fPb, name: "Peanut butter", products: [{ id: pb, name: "Peanut butter", brand: "Lidl" }] },
          { id: fCrema, name: "Crema di arachidi", products: [{ id: crema, name: "Crema di arachidi", brand: "rossotono" }] },
        ],
      },
    ]);
    expect(asked[0]).toContainEqual({ id: fLatte, name: "Latte", measure: "ml", products: ["Latte"] });
    expect(asked[0]).toContainEqual({ id: fPb, name: "Peanut butter", measure: "g", products: ["Peanut butter (Lidl)"] });

    // Turned down: not proposed again; the crema is then free for the next group the model gives
    expect((await api.post("/api/foods/rejections", { foodIds: [fCrema, fPb] })).status).toBe(204);
    const again = (await withAi.post<FoodProposal[]>("/api/foods/proposals", {})).body;
    expect(again.map((p) => [p.name, p.foods.map((f) => f.id)])).toEqual([["Doppio", [fCrema, fTonno]]]);
  });

  it("no AI → 503; a model error → 502 with its message; over 10 searches a day → 429", async () => {
    await api.product({ name: "A", unit: "g" });
    await api.product({ name: "B", unit: "g" });
    expect((await (await createTestApi({ ai: () => null })).post("/api/foods/proposals", {})).status).toBe(503);
    const broken = await createTestApi({ ai: () => fakeAi(new AiError("Limite gratuito del servizio AI raggiunto per oggi")).ai });
    expect(await broken.post("/api/foods/proposals", {})).toEqual({ status: 502, body: expect.objectContaining({ message: "Limite gratuito del servizio AI raggiunto per oggi" }) });
    // 10 a day, counted apart: the 10th passes, the 11th doesn't; scans' room is untouched
    const ok = await createTestApi({ ai: () => fakeAi([]).ai });
    await env.DB.prepare("update ai_usage set proposals = 9").run();
    expect((await ok.post("/api/foods/proposals", {})).status).toBe(200);
    expect((await ok.post("/api/foods/proposals", {})).status).toBe(429);
    expect(await env.DB.prepare("select scans, proposals from ai_usage").first()).toEqual({ scans: 0, proposals: 11 });
  });

  it("merging keeps every product's known values: different ones become its own; none at all takes the food's", async () => {
    const neogal = await api.product({ name: "Yogurt greco", brand: "Neogal", unit: "g", kcal100: 97, protein100: 9 });
    const zero = await api.product({ name: "Yogurt greco 0%", brand: "rossotono", unit: "g", kcal100: 57, protein100: 10 });
    const same = await api.product({ name: "Greek yogurt", unit: "g", kcal100: 97, protein100: 9 });
    const none = await api.product({ name: "Yogurt greco Despar", unit: "g" });
    const ids = await Promise.all([none, neogal, zero, same].map(foodOf));
    const excluded = await api.product({ name: "Skyr", unit: "g" });
    const fSkyr = await foodOf(excluded);

    const res = await api.post<{ id: number }>("/api/foods/merge", { foodIds: ids, name: "Yogurt greco", excludedIds: [fSkyr] });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ids[1]); // the first with values (Neogal's), not the empty one listed first
    expect(await product(neogal)).toMatchObject({ foodName: "Yogurt greco", variantCount: 4, ownValues: false, kcal100: 97 });
    expect(await product(zero)).toMatchObject({ foodId: ids[1], ownValues: true, kcal100: 57, protein100: 10 });
    expect(await product(same)).toMatchObject({ ownValues: false, kcal100: 97 });
    expect(await product(none)).toMatchObject({ ownValues: false, kcal100: 97 });
    expect((await foods()).map((f) => f.name)).toEqual(["Skyr", "Yogurt greco"]);
    const { results } = await env.DB.prepare("select food_a as a, food_b as b from food_merge_rejections").all();
    expect(results).toEqual([fSkyr! < ids[1]! ? { a: fSkyr, b: ids[1] } : { a: ids[1], b: fSkyr }]);
  });

  it("merge: unknown food 404; g with ml 400; a name taken by another food 409; excluded among merged 400", async () => {
    const a = await foodOf(await api.product({ name: "Pasta", unit: "g" }));
    const b = await foodOf(await api.product({ name: "Pasta corta", unit: "g" }));
    const ml = await foodOf(await api.product({ name: "Latte", unit: "ml" }));
    expect((await api.post("/api/foods/merge", { foodIds: [a, 9999], name: "X" })).status).toBe(404);
    expect((await api.post("/api/foods/merge", { foodIds: [a, ml], name: "X" })).status).toBe(400);
    expect((await api.post("/api/foods/merge", { foodIds: [a, b], name: "Latte" })).status).toBe(409);
    expect((await api.post("/api/foods/merge", { foodIds: [a, b], name: "X", excludedIds: [b] })).status).toBe(400);
    expect((await api.post("/api/foods/merge", { foodIds: [a], name: "X" })).status).toBe(400);
    expect((await api.post("/api/foods/rejections", { foodIds: [a, 9999] })).status).toBe(404);
    // The name of one of the merged foods is fine
    expect((await api.post("/api/foods/merge", { foodIds: [a, b], name: "Pasta corta" })).status).toBe(200);
    expect((await foods()).map((f) => f.name)).toEqual(["Latte", "Pasta corta"]);
  });
});
