import { useId, useMemo, useState } from "react";
import type { PantryVariant, Product } from "../../shared/api";
import { normalizeText, rankByQuery } from "../../shared/text";
import { leftText } from "../pantryText";

export function productLabel(p: Pick<Product, "name" | "brand">) {
  return p.brand ? `${p.name} · ${p.brand}` : p.name;
}

type Props = {
  products: Product[];
  value: Product | null;
  onSelect: (product: Product) => void;
  /** Omit to hide the "+ Crea" entry (e.g. when picking a merge target). */
  onCreate?: (name: string) => void;
  autoFocus?: boolean;
  label?: string;
  /** 0..1 ranking hint (default: how often it's bought). The diary passes how often and how recently it's eaten. */
  boost?: (product: Product) => number;
  /** Options grouped under their food (with its other products), searching the food's name too. */
  groupByFood?: boolean;
  /** Each product's stock, shown next to it instead of how often it was bought. */
  stockOf?: (productId: number) => PantryVariant | undefined;
};

/** Rows shown at most when grouping: matches and their foods' other products. */
const GROUPED_LIMIT = 14;
type Group = { foodId: number; foodName: string; products: Product[] };

/** Ranked matches grouped by food, in order of their best match; each food lists every product of it (matches first). */
function groupMatches(matches: Product[], products: readonly Product[]): Group[] {
  const groups: Group[] = [];
  let rows = 0;
  for (const m of matches) {
    if (rows >= GROUPED_LIMIT) break;
    if (groups.some((g) => g.foodId === m.foodId)) continue;
    const sameFood = [...matches.filter((p) => p.foodId === m.foodId), ...products.filter((p) => p.foodId === m.foodId && !matches.includes(p))];
    const take = sameFood.slice(0, Math.max(1, GROUPED_LIMIT - rows));
    groups.push({ foodId: m.foodId, foodName: m.foodName, products: take });
    rows += take.length;
  }
  return groups;
}

/** What sits on the right of an option: its stock ("Finito", "≈ 3 pz (195 g)"), else how often it was bought. */
function OptionDetail({ product, stockOf }: { product: Product; stockOf?: Props["stockOf"] }) {
  const v = stockOf?.(product.id);
  if (v?.stock) {
    return v.stock.amount <= 0 ? <span className="badge finished">Finito</span> : <span className="muted small nowrap">{leftText(v)}</span>;
  }
  return product.purchaseCount > 0 ? <span className="muted small">{product.purchaseCount}×</span> : null;
}

/** Combobox: fuzzy search over products (frequent ones first), with a "create" entry for new products. */
export function ProductPicker({ products, value, onSelect, onCreate, autoFocus, label = "Prodotto", boost, groupByFood, stockOf }: Props) {
  const [query, setQuery] = useState<string | null>(null); // null = showing the selected value
  const [active, setActive] = useState(0);
  const listId = useId();

  const maxCount = useMemo(() => Math.max(1, ...products.map((p) => p.purchaseCount)), [products]);
  const text = query ?? (value ? productLabel(value) : "");
  const open = query !== null;
  const ranked = useMemo(
    () =>
      open
        ? rankByQuery(
            query,
            products,
            groupByFood ? (p) => `${p.foodName} ${productLabel(p)}` : productLabel,
            boost ?? ((p) => p.purchaseCount / maxCount),
            8,
          )
        : [],
    [open, query, products, maxCount, boost, groupByFood],
  );
  const groups = useMemo(() => (groupByFood ? groupMatches(ranked, products) : null), [groupByFood, ranked, products]);
  // Options in display order (grouping adds the foods' other products): keyboard indexes follow it.
  const matches = groups ? groups.flatMap((g) => g.products) : ranked;
  // Only offer to create a name that has letters/digits ("%%" would normalize to nothing).
  // Not when a product with exactly this name already exists (that would only make a duplicate).
  const normalizedQuery = open ? normalizeText(query) : "";
  const canCreate =
    open && onCreate != null && normalizedQuery.length > 0 && !matches.some((p) => normalizeText(p.name) === normalizedQuery);
  const optionCount = matches.length + (canCreate ? 1 : 0);

  function choose(index: number) {
    const product = matches[index];
    if (product) onSelect(product);
    else if (canCreate) onCreate?.(query.trim());
    setQuery(null);
  }

  return (
    <div className="combobox">
      <input
        className="input"
        role="combobox"
        aria-label={label}
        aria-expanded={open && optionCount > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        autoFocus={autoFocus}
        placeholder={onCreate ? "Cerca o crea un prodotto…" : "Cerca un prodotto…"}
        value={text}
        onFocus={(e) => {
          // Empty: show suggestions right away. Already chosen (or focus restored after a dialog): keep the
          // value visible and select it, so typing replaces it.
          if (value) e.target.select();
          else setQuery((q) => q ?? "");
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onBlur={() => setTimeout(() => setQuery(null), 150)}
        onKeyDown={(e) => {
          if (!open) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, optionCount - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter" && optionCount > 0) {
            e.preventDefault();
            choose(active);
          } else if (e.key === "Escape") {
            setQuery(null);
          }
        }}
      />
      {open && optionCount > 0 && (
        <ul className="options" id={listId} role="listbox">
          {groups
            ? groups.map((g) => {
                const option = (p: Product) => {
                  const i = matches.indexOf(p);
                  return (
                    <li
                      key={p.id}
                      role="option"
                      aria-selected={i === active}
                      className={i === active ? "option active" : "option"}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => choose(i)}
                    >
                      <span>{productLabel(p)}</span>
                      <OptionDetail product={p} stockOf={stockOf} />
                    </li>
                  );
                };
                // A food with one product needs no heading: the option says it all.
                return g.products.length > 1 ? (
                  <li key={`food-${g.foodId}`} role="group" aria-label={g.foodName} className="option-group">
                    <div className="option-group-label" aria-hidden="true">
                      {g.foodName}
                    </div>
                    <ul role="presentation">{g.products.map(option)}</ul>
                  </li>
                ) : (
                  option(g.products[0]!)
                );
              })
            : matches.map((p, i) => (
                <li
                  key={p.id}
                  role="option"
                  aria-selected={i === active}
                  className={i === active ? "option active" : "option"}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(i)}
                >
                  <span>{productLabel(p)}</span>
                  <OptionDetail product={p} stockOf={stockOf} />
                </li>
              ))}
          {canCreate && (
            <li
              role="option"
              aria-selected={active === matches.length}
              className={active === matches.length ? "option create active" : "option create"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(matches.length)}
            >
              + Crea «{query.trim()}»
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
