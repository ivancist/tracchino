import { describe, expect, it } from "vitest";
import type { PantryItem } from "../../shared/api";
import { applyPurchases, orderedSuggestions, type ListEntry } from "../../shared/shopping";

const YOGURT_A = 1;
const YOGURT_B = 2;
const TUNA = 3;
const GROUP_YOGURT = 10;
const item = (id: number, productId: number | null, packages: number | null, foodId: number | null = null): ListEntry => ({ id, productId, foodId, packages });

describe("applyPurchases", () => {
  it("removes an item when enough packages are bought", () => {
    expect(applyPurchases([item(1, TUNA, 2)], [{ productId: TUNA, foodId: null, packages: 2 }])).toEqual({ deleted: [1], updated: [] });
  });

  it("decreases an item when fewer packages are bought; a line without a count is one package", () => {
    expect(applyPurchases([item(1, TUNA, 3)], [{ productId: TUNA, foodId: null, packages: null }])).toEqual({ deleted: [], updated: [{ id: 1, packages: 2 }] });
  });

  it("adds up the lines of the same product on the receipt", () => {
    const bought = [
      { productId: TUNA, foodId: null, packages: 1 },
      { productId: TUNA, foodId: null, packages: 1 },
    ];
    expect(applyPurchases([item(1, TUNA, 2)], bought).deleted).toEqual([1]);
  });

  it("an item without a package count goes with any purchase", () => {
    expect(applyPurchases([item(1, TUNA, null)], [{ productId: TUNA, foodId: null, packages: 1 }]).deleted).toEqual([1]);
  });

  it("another brand in the same group satisfies the item; the same product comes first", () => {
    const list = [item(1, YOGURT_A, 1, GROUP_YOGURT), item(2, YOGURT_B, 1, GROUP_YOGURT)];
    // Bought 1 × brand B: brand B's own item goes, brand A's stays
    expect(applyPurchases(list, [{ productId: YOGURT_B, foodId: GROUP_YOGURT, packages: 1 }])).toEqual({ deleted: [2], updated: [] });
    // Bought 2 × brand B: both go (the leftover package covers brand A)
    expect(applyPurchases(list, [{ productId: YOGURT_B, foodId: GROUP_YOGURT, packages: 2 }]).deleted.sort()).toEqual([1, 2]);
  });

  it("never touches free-text items, other products, or products without a group", () => {
    const list = [item(1, null, 1), item(2, TUNA, 1), item(3, YOGURT_A, 1, null)];
    expect(applyPurchases(list, [{ productId: YOGURT_B, foodId: null, packages: 5 }])).toEqual({ deleted: [], updated: [] });
  });
});

describe("orderedSuggestions", () => {
  const item = (foodId: number, urgency: "soon" | "finished" | "week" | null, over: Partial<PantryItem> = {}) =>
    ({ foodId, suggested: true, inList: false, forecast: urgency ? { daysLeft: 0, runOutDate: "2026-10-13", urgency } : null, ...over }) as PantryItem;

  it("within 2 days, then finished, then within a week; turned down or already listed left out", () => {
    const items = [item(1, "week"), item(2, "finished"), item(3, "soon"), item(4, "finished", { suggested: false }), item(5, "soon", { inList: true }), item(6, null), item(7, "soon")];
    expect(orderedSuggestions(items).map((i) => i.foodId)).toEqual([3, 7, 2, 1]);
  });
});
