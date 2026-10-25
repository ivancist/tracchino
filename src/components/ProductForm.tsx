import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { Food, OffLookup, Product } from "../../shared/api";
import { nutritionWarnings } from "../../shared/nutrition";
import type { OffPrefill } from "../../shared/off";
import { formatAmount, parseAmount } from "../../shared/quantity";
import { barcodeCode, productInput } from "../../shared/schemas";
import { PRODUCT_UNITS, UNIT_LABELS, type ProductUnit } from "../../shared/types";
import { ApiError, errorMessage } from "../api";
import { lookupBarcode, useFoods, useProducts, useSaveProduct } from "../queries";
import { BarcodeScanner } from "./BarcodeScanner";
import { ErrorText, Field } from "./ui";

const NUTRIENTS = [
  ["kcal100", "kcal"],
  ["protein100", "Proteine (g)"],
  ["fat100", "Grassi (g)"],
  ["saturatedFat100", "di cui saturi (g)"],
  ["carbs100", "Carboidrati (g)"],
  ["sugars100", "di cui zuccheri (g)"],
  ["fiber100", "Fibre (g)"],
  ["salt100", "Sale (g)"],
] as const;

type NutritionFields = Record<(typeof NUTRIENTS)[number][0], string>;
const decimalInput = (v: number | null | undefined) => (v != null ? String(v).replace(".", ",") : "");
const emptyNutrition = (n: NutritionFields) => NUTRIENTS.every(([k]) => !n[k].trim());
const nutritionFromPrefill = (p: OffPrefill) =>
  Object.fromEntries(NUTRIENTS.map(([k]) => [k, decimalInput(p.nutrition[k])])) as NutritionFields;
const hasNutrition = (p: OffPrefill) => NUTRIENTS.some(([k]) => p.nutrition[k] != null);
const nutritionOf = (v: Pick<Food, (typeof NUTRIENTS)[number][0]>) =>
  Object.fromEntries(NUTRIENTS.map(([k]) => [k, decimalInput(v[k])])) as NutritionFields;

/** Result of the last barcode lookup, shown under the barcode field. */
type Lookup =
  | { state: "loading" }
  | { state: "existing"; productId: number }
  | { state: "prefilled"; warnings: string[]; nutritionPending: OffPrefill | null }
  | { state: "error"; message: string };

/**
 * Whose values the fields hold when the food has other variants: the food's, inherited as they are; this product's own
 * (the default as soon as anything is typed or imported); or the food's, edited for every variant (explicit request only).
 */
type ValuesMode = "inherit" | "own" | "food";

/** What the form arrived with from a barcode scan elsewhere (products list). */
export type BarcodeStart = { barcode: string; lookup: OffLookup | null; message?: string };

function parseDecimal(s: string | undefined): number | null {
  if (s == null) return null;
  const t = s.trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

type Props = {
  product?: Product;
  initialName?: string;
  /** A barcode already scanned (and looked up) before opening the form. */
  start?: BarcodeStart;
  onSaved: (id: number) => void;
  /** New product whose barcode is already in the catalog: use that product instead. */
  onUseExisting?: (id: number) => void;
  onCancel?: () => void;
};

export function ProductForm({ product, initialName, start, onSaved, onUseExisting, onCancel }: Props) {
  const foods = useFoods();
  const products = useProducts();
  const saveProduct = useSaveProduct();
  const [error, setError] = useState<unknown>(null);
  const startPrefill = start?.lookup?.prefill ?? null;

  const [name, setName] = useState(product?.name ?? startPrefill?.name ?? initialName ?? "");
  const [brand, setBrand] = useState(product?.brand ?? startPrefill?.brand ?? "");
  const [unit, setUnit] = useState<ProductUnit>(product?.unit ?? startPrefill?.unit ?? "g");
  const [packageAmount, setPackageAmount] = useState(
    product?.packageAmount ? String(product.packageAmount) : startPrefill?.packageAmount ? String(startPrefill.packageAmount) : "",
  );
  const [avgPieceAmount, setAvgPieceAmount] = useState(product?.avgPieceAmount ? String(product.avgPieceAmount) : "");
  // Food: "" = a new one, named `foodName` (the product's name when empty).
  const [foodId, setFoodId] = useState(product ? String(product.foodId) : "");
  const [foodName, setFoodName] = useState(product?.foodName ?? "");
  const [valuesMode, setValuesMode] = useState<ValuesMode>(product?.ownValues ? "own" : "inherit");
  const [nutrition, setNutrition] = useState<NutritionFields>(() =>
    product
      ? nutritionOf(product)
      : startPrefill
        ? nutritionFromPrefill(startPrefill)
        : (Object.fromEntries(NUTRIENTS.map(([k]) => [k, ""])) as NutritionFields),
  );
  const [barcode, setBarcode] = useState(product?.barcode ?? start?.barcode ?? "");
  const [scanning, setScanning] = useState(false);
  const [lookup, setLookup] = useState<Lookup | null>(() => {
    if (!start) return null;
    if (start.lookup?.existingProductId != null) return { state: "existing", productId: start.lookup.existingProductId };
    if (startPrefill) return { state: "prefilled", warnings: startPrefill.warnings, nutritionPending: null };
    return start.message ? { state: "error", message: start.message } : null;
  });
  /** Nutrition exactly as imported from Open Food Facts: saved as source "off" only while unchanged. */
  const [offNutrition, setOffNutrition] = useState<NutritionFields | null>(() =>
    startPrefill && hasNutrition(startPrefill) ? nutritionFromPrefill(startPrefill) : null,
  );

  // The lookup resolves after an await: read the fields as they are then, not as they were when it started
  // (the user may have kept typing).
  const current = useRef({ name, brand, packageAmount, unit, nutrition, valuesMode });
  useEffect(() => {
    current.current = { name, brand, packageAmount, unit, nutrition, valuesMode };
  });

  /** Fills what's still empty (never overwrites typed values); nutrition only when none was entered. */
  function applyPrefill(p: OffPrefill) {
    const now = current.current;
    if (p.name && (!now.name.trim() || now.name === initialName)) setName(p.name);
    if (p.brand && !now.brand.trim()) setBrand(p.brand);
    if (p.packageAmount && !now.packageAmount.trim()) setPackageAmount(String(p.packageAmount));
    // Unit follows OFF for a new product (values per 100 ml vs 100 g), unless sold by the piece or a size was typed.
    if (!product && now.unit !== "pz" && !now.packageAmount.trim()) setUnit(p.unit);
    // Values inherited from the food weren't typed: the product's own label replaces them.
    const nutritionFree = emptyNutrition(now.nutrition) || now.valuesMode === "inherit";
    if (hasNutrition(p) && nutritionFree) {
      setNutrition(nutritionFromPrefill(p));
      setOffNutrition(nutritionFromPrefill(p));
      if (now.valuesMode === "inherit") setValuesMode("own");
    }
    setLookup({ state: "prefilled", warnings: p.warnings, nutritionPending: hasNutrition(p) && !nutritionFree ? p : null });
  }

  async function findBarcode(raw: string) {
    const parsed = barcodeCode.safeParse(raw);
    if (!parsed.success) return setLookup({ state: "error", message: parsed.error.issues[0]!.message });
    const code = parsed.data;
    setBarcode(code);
    setLookup({ state: "loading" });
    try {
      const result = await lookupBarcode(code);
      if (result.existingProductId != null) setLookup({ state: "existing", productId: result.existingProductId });
      else applyPrefill(result.prefill);
    } catch (err) {
      setLookup({ state: "error", message: err instanceof ApiError && err.status === 404 ? err.message : errorMessage(err) });
    }
  }

  const existing = lookup?.state === "existing" ? products.data?.find((p) => p.id === lookup.productId) : undefined;
  const parsedNutrition = Object.fromEntries(NUTRIENTS.map(([k]) => [k, parseDecimal(nutrition[k])])) as Record<
    (typeof NUTRIENTS)[number][0],
    number | null
  >;
  const plausibility = Object.values(parsedNutrition).some((v) => Number.isNaN(v)) ? [] : nutritionWarnings(parsedNutrition);

  // Package/piece sizes are always grams for "pz" products (used to estimate €/kg).
  const sizeUnit: ProductUnit = unit === "ml" ? "ml" : "g";
  const pkg = packageAmount ? parseAmount(packageAmount, sizeUnit) : null;
  const piece = avgPieceAmount ? parseAmount(avgPieceAmount, sizeUnit) : null;
  const busy = saveProduct.isPending;

  const food = foods.data?.find((f) => String(f.id) === foodId);
  // Other variants sharing the food's values: only then can this one have values of its own.
  const otherVariants = food ? food.productCount - (product?.foodId === food.id ? 1 : 0) : 0;

  /** The food's values fill the fields (piece weight and nutrition) when the variant takes them from it. */
  function loadFoodValues(f: Food) {
    setAvgPieceAmount(f.avgPieceAmount ? String(f.avgPieceAmount) : "");
    setNutrition(nutritionOf(f));
    setOffNutrition(f.nutritionSource === "off" ? nutritionOf(f) : null);
  }

  /** Values already in the fields (typed, imported, or the product's) stay this product's own; empty ones take the food's. */
  function chooseFood(id: string) {
    setFoodId(id);
    const f = foods.data?.find((x) => String(x.id) === id);
    setFoodName(f?.name ?? "");
    const others = f ? f.productCount - (product?.foodId === f.id ? 1 : 0) : 0;
    if (!f || others === 0) return;
    if (f.id === product?.foodId) {
      setValuesMode(product.ownValues ? "own" : "inherit");
      if (!product.ownValues) loadFoodValues(f);
    } else if (emptyNutrition(nutrition) && !avgPieceAmount.trim()) {
      setValuesMode("inherit");
      loadFoodValues(f);
    } else setValuesMode("own");
  }

  /** Typing over the food's values makes them this product's own. */
  const editValues = () => setValuesMode((m) => (m === "inherit" ? "own" : m));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (packageAmount && pkg == null) return setError("Formato confezione non valido (es. 500 g, 1 kg, 1,5 l)");
    if (avgPieceAmount && piece == null) return setError("Peso medio non valido (es. 120 g)");
    const nutritionValues = Object.fromEntries(NUTRIENTS.map(([k]) => [k, parseDecimal(nutrition[k] ?? "")]));
    if (Object.values(nutritionValues).some((v) => Number.isNaN(v))) return setError("Valori nutrizionali non validi");

    try {
      const fromOff = offNutrition != null && NUTRIENTS.every(([k]) => nutrition[k] === offNutrition[k]);
      const input = {
        name,
        brand,
        unit,
        barcode,
        packageAmount: pkg,
        avgPieceAmount: piece,
        foodId: foodId ? Number(foodId) : null,
        // A new food is named as typed, else like the product (an existing product would otherwise keep its food).
        foodName: foodName.trim() || (foodId ? null : name),
        // Alone in its food, a variant's values are the food's.
        ownValues: valuesMode === "own" && otherVariants > 0,
        updateFood: valuesMode === "food" && otherVariants > 0,
        ...nutritionValues,
        nutritionSource: fromOff ? ("off" as const) : null,
      };
      const parsed = productInput.safeParse(input);
      if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? "Dati non validi");
      const { id } = await saveProduct.mutateAsync({ ...input, id: product?.id });
      onSaved(id);
    } catch (err) {
      setError(err);
    }
  }

  return (
    <form className="form" onSubmit={submit}>
      <Field label="Codice a barre" hint="Facoltativo: precompila nome, formato e valori da Open Food Facts">
        <input
          className="input"
          inputMode="numeric"
          autoComplete="off"
          value={barcode}
          onChange={(e) => setBarcode(e.target.value)}
          placeholder="EAN, es. 8001234567897"
        />
      </Field>
      <div className="actions start">
        <button type="button" className="button" onClick={() => setScanning(true)}>
          📷 Scansiona
        </button>
        <button type="button" className="button" disabled={!barcode.trim() || lookup?.state === "loading"} onClick={() => findBarcode(barcode)}>
          {lookup?.state === "loading" ? "Ricerca…" : "Cerca su Open Food Facts"}
        </button>
      </div>
      {lookup?.state === "existing" && lookup.productId !== product?.id && (
        <div className="notice warn" data-testid="barcode-existing">
          Questo codice è già di «{existing?.name ?? "un altro prodotto"}».
          <div className="actions">
            {!product && onUseExisting ? (
              <button type="button" className="button" onClick={() => onUseExisting(lookup.productId)}>
                Usa «{existing?.name ?? "quel prodotto"}»
              </button>
            ) : (
              <Link to={`/prodotti/${lookup.productId}`} className="button">
                Apri il prodotto
              </Link>
            )}
          </div>
        </div>
      )}
      {lookup?.state === "prefilled" && (
        <div className="notice" data-testid="off-prefilled">
          Dati da Open Food Facts: controllali prima di salvare.
          {lookup.nutritionPending && (
            <div className="actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  const values = nutritionFromPrefill(lookup.nutritionPending!);
                  setNutrition(values);
                  setOffNutrition(values);
                  editValues();
                  setLookup({ ...lookup, nutritionPending: null });
                }}
              >
                Sostituisci i valori nutrizionali con quelli di Open Food Facts
              </button>
            </div>
          )}
        </div>
      )}
      {lookup?.state === "error" && <p className="notice warn">{lookup.message}</p>}
      <Field label="Nome">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} required autoFocus={!product} />
      </Field>
      <Field label="Marca">
        <input className="input" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="facoltativa" />
      </Field>
      <Field label="Alimento" hint="Le marche e le confezioni dello stesso alimento si confrontano e si contano insieme">
        <select className="input" value={foodId} onChange={(e) => chooseFood(e.target.value)}>
          <option value="">Nuovo alimento</option>
          {foods.data?.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </Field>
      <Field
        label="Nome dell'alimento"
        hint={food ? (food.productCount > 1 ? `Comune ai suoi ${food.productCount} prodotti` : undefined) : "Vuoto: il nome del prodotto"}
      >
        <input className="input" value={foodName} onChange={(e) => setFoodName(e.target.value)} placeholder={food ? undefined : name} required={!!food} />
      </Field>
      {otherVariants > 0 && food && (
        <fieldset className="value-scope" data-testid="values-scope">
          <legend className="field-label">Valori nutrizionali e peso a pezzo</legend>
          {valuesMode === "inherit" && (
            <p className="small">
              Quelli di «{food.name}». Se ne scrivi uno, valgono solo per questo prodotto.
            </p>
          )}
          {valuesMode === "own" && <p className="small">Solo per questo prodotto: gli altri prodotti «{food.name}» non cambiano.</p>}
          {valuesMode === "food" && (
            <p className="notice warn small">
              Stai modificando i valori di «{food.name}»: cambiano per tutti i prodotti che li usano ({otherVariants + 1} prodotti in tutto).
            </p>
          )}
          <div className="actions start">
            {valuesMode !== "inherit" && (
              <button
                type="button"
                className="button"
                onClick={() => {
                  setValuesMode("inherit");
                  loadFoodValues(food);
                }}
              >
                {valuesMode === "food" ? "Annulla" : "Usa quelli dell'alimento"}
              </button>
            )}
            {valuesMode === "inherit" && (
              <button type="button" className="button" onClick={() => setValuesMode("food")}>
                Modifica per tutti i prodotti
              </button>
            )}
          </div>
        </fieldset>
      )}
      <Field label="Come lo compri">
        <select className="input" value={unit} onChange={(e) => setUnit(e.target.value as ProductUnit)}>
          {PRODUCT_UNITS.map((u) => (
            <option key={u} value={u}>
              {UNIT_LABELS[u]}
            </option>
          ))}
        </select>
      </Field>
      <div className="row">
        <Field label="Confezione" hint={pkg ? formatAmount(pkg, sizeUnit) : "es. 500 g, 1 l"}>
          <input className="input" value={packageAmount} onChange={(e) => setPackageAmount(e.target.value)} inputMode="decimal" />
        </Field>
        <Field
          label="Peso medio a pezzo"
          hint={`${piece ? `${formatAmount(piece, sizeUnit)} · ` : "es. banana 120 g · "}per i prodotti contati a pezzi: nello scontrino scrivi i pezzi, nel diario usa la porzione «Pezzo»`}
        >
          <input
            className="input"
            value={avgPieceAmount}
            onChange={(e) => {
              setAvgPieceAmount(e.target.value);
              editValues();
            }}
            inputMode="decimal"
          />
        </Field>
      </div>
      <details className="details" open={NUTRIENTS.some(([k]) => nutrition[k])}>
        <summary>Valori nutrizionali (per 100 {sizeUnit})</summary>
        <div className="grid-2">
          {NUTRIENTS.map(([key, label]) => (
            <Field key={key} label={label}>
              <input
                className="input"
                inputMode="decimal"
                value={nutrition[key]}
                onChange={(e) => {
                  setNutrition((n) => ({ ...n, [key]: e.target.value }));
                  editValues();
                }}
              />
            </Field>
          ))}
        </div>
        {plausibility.length > 0 && (
          <ul className="notice warn small" data-testid="nutrition-warnings">
            {plausibility.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        {offNutrition && <p className="muted small">Fonte: {NUTRIENTS.every(([k]) => nutrition[k] === offNutrition[k]) ? "Open Food Facts" : "modificati a mano"}</p>}
      </details>
      <ErrorText error={error} />
      <div className="actions">
        {onCancel && (
          <button type="button" className="button" onClick={onCancel}>
            Annulla
          </button>
        )}
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Salvataggio…" : "Salva prodotto"}
        </button>
      </div>
      <BarcodeScanner
        open={scanning}
        onClose={() => setScanning(false)}
        onDetected={(code) => {
          setScanning(false);
          void findBarcode(code);
        }}
      />
    </form>
  );
}
