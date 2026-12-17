import { z } from "zod";
import { isValidIsoDate } from "../../../shared/dates";

// Model output is untrusted input: everything is validated and clamped here, never used raw.

const cents = z.number().int().min(0).max(100_000_00);

/** Amounts the model may print with their sign ("-0,89"): accepted here, made positive below. */
const signedCents = z.number().int().min(-100_000_00).max(100_000_00);

export const extractedLine = z
  .object({
    /**
     * "quantity": a printed "2 PZ x 1,99 EUR/PZ" row, attached to its product by the Worker (`attachQuantityLines`).
     * "discount": a discount or free gift printed away from its product ("OMAGGIO APP PISELL -0,89" at the bottom),
     * attached by the Worker (`attachDiscountLines`); priceCents is the discount.
     */
    kind: z.enum(["product", "quantity", "discount"]).nullish().transform((v) => v ?? "product"),
    rawText: z.string().trim().min(1).max(120),
    priceCents: signedCents,
    discountCents: signedCents.nullish().transform((v) => Math.abs(v ?? 0)),
  /** Units bought, when printed: a quantity row "2 PZ x 1,99 EUR/PZ", or "2 X 1,29" on the product line → 2. */
  quantity: z.number().int().positive().max(999).nullish().transform((v) => v ?? null),
  /** Unit price of that quantity ("1,99 EUR/PZ" → 199): lets the Worker check which product the quantity belongs to. */
  unitPriceCents: cents.nullish().transform((v) => v || null),
    amountGrams: z.number().int().positive().max(100_000).nullish().transform((v) => v ?? null),
  })
  // A negative amount is a discount, whatever kind the model gave it: it must never reject the whole receipt.
  .transform((l) => (l.priceCents < 0 ? { ...l, kind: "discount" as const, priceCents: -l.priceCents } : l));

export const extractedReceipt = z.object({
  store: z.object({
    name: z.string().trim().max(120).nullish().transform((v) => v || null),
    address: z.string().trim().max(200).nullish().transform((v) => v || null),
    vatNumber: z.string().trim().max(20).nullish().transform((v) => v?.replace(/\D/g, "") || null),
  }),
  date: z.string().nullish().transform((v) => (v && isValidIsoDate(v) ? v : null)),
  totalCents: cents.nullish().transform((v) => v ?? null),
  lines: z.array(extractedLine).max(300),
});
export type ExtractedReceipt = z.output<typeof extractedReceipt>;
export type ExtractedLine = z.output<typeof extractedLine>;

export const productChoices = z.object({
  choices: z.array(
    z.object({
      index: z.number().int().min(0),
      productId: z.number().int().positive().nullish().transform((v) => v ?? null),
      newName: z.string().trim().max(120).nullish().transform((v) => v || null),
      confidence: z.number().min(0).max(1),
    }),
  ),
});
export type ProductChoice = z.output<typeof productChoices>["choices"][number];

export type ChoiceRequest = {
  chain: string | null;
  lines: { index: number; rawText: string; candidates: { id: number; name: string }[] }[];
};

export const foodGroups = z.object({
  groups: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        foodIds: z.array(z.number().int().positive()).max(50),
      }),
    )
    .max(200),
});
export type FoodGroup = z.output<typeof foodGroups>["groups"][number];

/** A food of the catalog, as the model sees it to group the same ones: name, measure and its products' brands. */
export type FoodSummary = { id: number; name: string; measure: "g" | "ml"; products: string[] };

/** A vision-capable model provider. Implementations: Gemini (default); a fake in tests. */
export interface ReceiptAi {
  readonly name: string;
  extract(image: { data: ArrayBuffer; mimeType: string }): Promise<ExtractedReceipt>;
  /** Second pass, text only: pick the right product among fuzzy candidates, or propose a new product name. */
  chooseProducts(request: ChoiceRequest): Promise<ProductChoice[]>;
  /** Text only: groups of foods that are the same thing (brands, sizes, names in another language), each with a name. */
  groupFoods(foods: FoodSummary[]): Promise<FoodGroup[]>;
}

export class AiError extends Error {}
