import { beforeEach, describe, expect, it } from "vitest";
import type { PantryItem, PriceStats, ReceiptDetail, ReceiptSummary, ShoppingListItem, SpendingStats, TopProduct } from "../../shared/api";
import { createTestApi } from "../helpers/api";
import { resetDb } from "../helpers/db";

// Receipts split among several people: spending counts my share, prices stay what was paid.
const api = await createTestApi();

let storeId: number;
let pasta: number;
let yogurt: number;
let bananas: number;
let oil: number;
let receiptA: number;

beforeEach(async () => {
  await resetDb();
  storeId = await api.store();
  pasta = await api.product({ name: "Spaghetti", unit: "g", packageAmount: 500 });
  yogurt = await api.product({ name: "Yogurt", unit: "g", packageAmount: 1000 });
  bananas = await api.product({ name: "Banane", unit: "g" });
  oil = await api.product({ name: "Olio", unit: "ml", packageAmount: 1000 });

  // Split among 3 (hand-computed shares):
  receiptA = await api.receipt({
    storeId,
    date: "2026-09-01",
    splitCount: 3,
    items: [
      { productId: pasta, priceFullCents: 300, packages: 2 }, // inherits 3 → 100
      { productId: yogurt, priceFullCents: 200, packages: 1, splitCount: 2 }, // 100
      { productId: bananas, priceFullCents: 100, amount: 1000, splitCount: 1 }, // only mine → 100
      { productId: oil, priceFullCents: 1000, packages: 1 }, // 333.33
    ],
  }); // total 1600, my share 633.33 → 633
  await api.receipt({ storeId, date: "2026-09-02", items: [{ productId: pasta, priceFullCents: 150, packages: 1 }] }); // not split: 150
  // Rounded once: 33.33 + 33.33 = 66.67 → 67 (rounding each line would give 66).
  await api.receipt({
    storeId,
    date: "2026-09-03",
    splitCount: 3,
    items: [
      { productId: bananas, priceFullCents: 100, amount: 500 },
      { productId: bananas, priceFullCents: 100, amount: 500 },
    ],
  });
});

describe("split receipts", () => {
  it("stores the split and returns my share next to the total", async () => {
    const r = (await api.get<ReceiptDetail>(`/api/receipts/${receiptA}`)).body;
    expect(r.splitCount).toBe(3);
    expect(r.totalCents).toBe(1600);
    expect(r.myShareCents).toBe(633);
    // Prices paid are untouched; a line split like the receipt inherits it.
    expect(r.items.map((i) => [i.pricePaidCents, i.splitCount])).toEqual([
      [300, null],
      [200, 2],
      [100, 1],
      [1000, null],
    ]);
    const list = (await api.get<ReceiptSummary[]>("/api/receipts")).body;
    expect(list.map((x) => [x.date, x.totalCents, x.myShareCents])).toEqual([
      ["2026-09-03", 200, 67],
      ["2026-09-02", 150, 150],
      ["2026-09-01", 1600, 633],
    ]);
  });

  it("a line stating the receipt's own count is stored as inherited", async () => {
    const id = await api.receipt({ storeId, splitCount: 4, items: [{ productId: pasta, priceFullCents: 100, splitCount: 4 }] });
    const r = (await api.get<ReceiptDetail>(`/api/receipts/${id}`)).body;
    expect(r.items[0]!.splitCount).toBeNull();
    expect(r.myShareCents).toBe(25);
  });

  it("editing the receipt's count moves the inheriting lines, not the others", async () => {
    const r = (await api.get<ReceiptDetail>(`/api/receipts/${receiptA}`)).body;
    const res = await api.put(`/api/receipts/${receiptA}`, {
      storeId,
      date: r.date,
      splitCount: 2,
      items: r.items.map((i) => ({ productId: i.productId, priceFullCents: i.priceFullCents, packages: i.packages, amount: i.amount, splitCount: i.splitCount })),
    });
    expect(res.status).toBe(200);
    const after = (await api.get<ReceiptDetail>(`/api/receipts/${receiptA}`)).body;
    // 300/2 + 200/2 (same as the receipt now → inherited) + 100 + 1000/2 = 850
    expect(after.items.map((i) => i.splitCount)).toEqual([null, null, 1, null]);
    expect(after.myShareCents).toBe(850);
  });

  it("spending statistics count my share, rounded once", async () => {
    const s = (await api.get<SpendingStats>("/api/stats/spending?from=2026-09-01&to=2026-09-03")).body;
    expect(s.days.map((d) => d.totalCents)).toEqual([633, 150, 67]);
    // 633.33 + 150 + 66.67 = 850
    expect(s.totalCents).toBe(850);
    expect(s.allTimeTotalCents).toBe(850);
    // mean 850 / 3 = 283.33 → 283; median of 633.33, 150, 66.67 → 150
    expect(s.daily).toMatchObject({ mean: 283, median: 150 });
    expect(s.weeks.map((w) => w.totalCents)).toEqual([850]);
  });

  it("'where the money goes' ranks my share", async () => {
    const top = (await api.get<TopProduct[]>("/api/stats/top-products?from=2026-09-01&to=2026-09-03")).body;
    // oil 333.33, pasta 100 + 150, bananas 100 + 66.67, yogurt 100
    expect(top.map((t) => [t.name, t.totalCents])).toEqual([
      ["Olio", 333],
      ["Spaghetti", 250],
      ["Banane", 167],
      ["Yogurt", 100],
    ]);
  });

  it("prices per kg keep the full price paid (fair comparison across brands and stores)", async () => {
    const stats = (await api.get<PriceStats>(`/api/stats/products/${pasta}`)).body;
    // (300 + 150) / (1000 + 500 g) → 300 c/kg, as if nothing was split
    expect(stats.byStore[0]!.perKilo).toEqual({ cents: 300, estimated: false, lines: 2 });
    expect(stats.purchases.map((p) => p.pricePaidCents)).toEqual([150, 300]);
  });

  it("stock counts only my share of a split purchase", async () => {
    const items = (await api.get<PantryItem[]>("/api/pantry")).body;
    const stock = (id: number) => items.find((i) => i.productId === id)!.stock!.amount;
    expect(stock(yogurt)).toBe(500); // 1000 g ÷ 2
    expect(stock(pasta)).toBe(833); // 1000 g ÷ 3 + 500 g = 833.33
    expect(stock(bananas)).toBe(1333); // 1000 only mine + (500 + 500) ÷ 3 = 1333.33
  });

  it("the shopping list goes down by the packages actually bought, not divided", async () => {
    await api.post("/api/shopping-list", { productId: yogurt, packages: 3 });
    await api.receipt({ storeId, splitCount: 3, items: [{ productId: yogurt, priceFullCents: 400, packages: 2 }] });
    const list = (await api.get<ShoppingListItem[]>("/api/shopping-list")).body;
    expect(list.map((i) => [i.productId, i.packages])).toEqual([[yogurt, 1]]);
  });

  it.each([
    ["receipt split 0", { splitCount: 0, items: [{ productId: 0, priceFullCents: 100 }] }],
    ["receipt split over the maximum", { splitCount: 21, items: [{ productId: 0, priceFullCents: 100 }] }],
    ["line split 0", { splitCount: 3, items: [{ productId: 0, priceFullCents: 100, splitCount: 0 }] }],
    ["line shared by more people than the receipt", { splitCount: 3, items: [{ productId: 0, priceFullCents: 100, splitCount: 4 }] }],
    ["non-integer split", { splitCount: 2.5, items: [{ productId: 0, priceFullCents: 100 }] }],
  ])("rejects %s (400)", async (_name, body) => {
    const items = body.items.map((i) => ({ ...i, productId: pasta }));
    const res = await api.post("/api/receipts", { storeId, date: "2026-09-05", ...body, items });
    expect(res.status).toBe(400);
  });

  it("requires authentication (401)", async () => {
    const res = await api.call("POST", "/api/receipts", { storeId, date: "2026-09-05", splitCount: 2, items: [{ productId: pasta, priceFullCents: 100 }] }, { auth: false });
    expect(res.status).toBe(401);
  });
});
