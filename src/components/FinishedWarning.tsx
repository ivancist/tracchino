import type { Product } from "../../shared/api";
import { leftText, productTitle } from "../pantryText";
import { isOut, type StockLookup } from "../stock";

/**
 * The chosen product is finished (by the pantry): say so, and offer the food's variants still in stock. Never blocks:
 * the stock may be wrong, or it was just bought again.
 */
export function FinishedWarning({ product, stock, onUse }: { product: Product; stock: StockLookup; onUse: (productId: number) => void }) {
  if (!isOut(stock.variantOf(product.id))) return null;
  const others = (stock.foodOf(product.id)?.variants ?? []).filter((v) => v.productId !== product.id && v.stock != null && v.stock.amount > 0);
  return (
    <div className="notice warn" data-testid="finished-warning">
      «{productTitle(product)}» risulta finito{others.length ? ". Ne hai ancora di un'altra marca:" : ": puoi segnarlo lo stesso."}
      {others.length > 0 && (
        <div className="actions start">
          {others.map((v) => (
            <button key={v.productId} type="button" className="button" onClick={() => onUse(v.productId)}>
              Usa {productTitle(v)} ({leftText(v)})
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
