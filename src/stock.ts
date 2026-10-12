import { useMemo, useState } from "react";
import type { PantryItem, PantryVariant } from "../shared/api";
import { storedCost } from "./costPreference";
import { usePantry } from "./queries";

export type StockLookup = {
  /** A product's own stock and price (undefined: not in the pantry, e.g. never bought nor eaten lately). */
  variantOf: (productId: number) => PantryVariant | undefined;
  /** The pantry food a product belongs to, with its other variants. */
  foodOf: (productId: number) => PantryItem | undefined;
};

/** Stock of every product, from the pantry (per food); shared by the pickers and the "finished" warning. */
export function useStockLookup(): StockLookup {
  const [cost] = useState(storedCost);
  const pantry = usePantry(cost.mode, cost.windowDays);
  return useMemo(() => {
    const variants = new Map<number, PantryVariant>();
    const foods = new Map<number, PantryItem>();
    for (const item of pantry.data ?? []) {
      for (const v of item.variants) {
        variants.set(v.productId, v);
        foods.set(v.productId, item);
      }
    }
    return { variantOf: (id) => variants.get(id), foodOf: (id) => foods.get(id) };
  }, [pantry.data]);
}

export const isOut = (v: PantryVariant | undefined) => v?.stock != null && v.stock.amount <= 0;
