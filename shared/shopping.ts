// Shopping list (phase 7): what a saved receipt takes off the list; which suggestions show, in what order.
import type { PantryItem } from "./api";

type Urgency = NonNullable<NonNullable<PantryItem["forecast"]>["urgency"]>;
/** About to run out comes first: finished products are often bought already, or not wanted again. */
export const SUGGESTION_ORDER: readonly Urgency[] = ["soon", "finished", "week"];
/** Suggestions shown before "Mostra tutti". */
export const FIRST_SUGGESTIONS = 5;

/** Suggestions in display order: worth suggesting, not on the list yet, by urgency (the pantry's order within each). */
export function orderedSuggestions(items: readonly PantryItem[]): PantryItem[] {
  return SUGGESTION_ORDER.flatMap((u) => items.filter((i) => i.suggested && !i.inList && i.forecast?.urgency === u));
}

export type ListEntry = { id: number; productId: number | null; foodId: number | null; packages: number | null };
export type BoughtLine = { productId: number; foodId: number | null; packages: number | null };

/**
 * Items a new receipt satisfies. Each bought product takes packages off the list items of the same product first, then
 * off items of another product of the same food (another brand of yogurt); what is left over moves on to the next item.
 * An item without a package count goes with any purchase. Free-text items are never touched.
 * Returns the items to delete and the new package counts of the ones partly bought.
 */
export function applyPurchases(list: readonly ListEntry[], bought: readonly BoughtLine[]) {
  const remaining = new Map(list.map((i) => [i.id, i.packages]));
  const done = new Set<number>();

  const perProduct = new Map<number, BoughtLine & { packages: number }>();
  for (const b of bought) {
    const prev = perProduct.get(b.productId);
    perProduct.set(b.productId, { ...b, packages: (prev?.packages ?? 0) + (b.packages ?? 1) });
  }

  for (const b of perProduct.values()) {
    const candidates = [
      ...list.filter((i) => i.productId === b.productId),
      ...list.filter((i) => i.productId != null && i.productId !== b.productId && b.foodId != null && i.foodId === b.foodId),
    ];
    let left = b.packages;
    for (const item of candidates) {
      if (left <= 0) break;
      if (done.has(item.id)) continue;
      const want = remaining.get(item.id) ?? null;
      if (want == null || want <= left) {
        done.add(item.id);
        left -= want ?? left;
      } else {
        remaining.set(item.id, want - left);
        left = 0;
      }
    }
  }

  return {
    deleted: [...done],
    updated: list.filter((i) => !done.has(i.id) && remaining.get(i.id) !== i.packages).map((i) => ({ id: i.id, packages: remaining.get(i.id)! })),
  };
}
