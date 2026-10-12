import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { PRODUCT_UNITS } from "../shared/types";

// Conventions: money in integer cents, quantities in integer grams/millilitres,
// dates as ISO `YYYY-MM-DD` text, unknown values NULL (never 0).

// SQLite has no date type: enforce the `YYYY-MM-DD` shape (calendar validity is checked by Zod).
const isoDateCheck = (name: string, column: AnySQLiteColumn) =>
  check(name, sql`${column} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'`);

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(cast(unixepoch('subsec') * 1000 as integer))`);

export const chains = sqliteTable("chains", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  createdAt: createdAt(),
});

export const stores = sqliteTable(
  "stores",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chainId: integer("chain_id")
      .notNull()
      .references(() => chains.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    address: text("address"),
    vatNumber: text("vat_number"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("stores_chain_name_uq").on(t.chainId, t.name),
    index("stores_vat_idx").on(t.vatNumber),
  ],
);

/**
 * A food ("Yogurt greco", "Banane"): its products are variants (brand, package). Nutrition and the average piece weight
 * are the food's, unless a variant has its own (`products.own_values`). Formerly `product_groups` (migration 0011).
 */
export const foods = sqliteTable("foods", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  createdAt: createdAt(),
  // Added by migration 0011 as plain nullable columns: validation is in Zod.
  avgPieceAmount: integer("avg_piece_amount"),
  kcal100: real("kcal_100"),
  protein100: real("protein_100"),
  fat100: real("fat_100"),
  carbs100: real("carbs_100"),
  sugars100: real("sugars_100"),
  saturatedFat100: real("saturated_fat_100"),
  fiber100: real("fiber_100"),
  salt100: real("salt_100"),
  nutritionSource: text("nutrition_source", { enum: ["off", "manual"] }),
});

export const NUTRITION_SOURCES = ["off", "manual"] as const;

export const products = sqliteTable(
  "products",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Never null in practice (every product is a variant of a food): nullable only because SQLite can't alter it. */
    foodId: integer("food_id").references(() => foods.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    brand: text("brand"),
    barcode: text("barcode").unique(),
    unit: text("unit", { enum: PRODUCT_UNITS }).notNull(),
    packageAmount: integer("package_amount"),
    /** This and the nutrition columns below are the variant's own values: read only when `own_values` (else the food's). */
    avgPieceAmount: integer("avg_piece_amount"),
    kcal100: real("kcal_100"),
    protein100: real("protein_100"),
    fat100: real("fat_100"),
    carbs100: real("carbs_100"),
    sugars100: real("sugars_100"),
    // Added later as plain nullable columns (no CHECK: that would rebuild a table other tables cascade from)
    saturatedFat100: real("saturated_fat_100"),
    fiber100: real("fiber_100"),
    salt100: real("salt_100"),
    nutritionSource: text("nutrition_source", { enum: NUTRITION_SOURCES }),
    createdAt: createdAt(),
    ownValues: integer("own_values", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("products_food_idx").on(t.foodId),
    check("products_unit_chk", sql`${t.unit} in ('g', 'ml', 'pz')`),
    check("products_package_amount_chk", sql`${t.packageAmount} is null or ${t.packageAmount} > 0`),
    check("products_avg_piece_chk", sql`${t.avgPieceAmount} is null or ${t.avgPieceAmount} > 0`),
    check("products_nutrition_source_chk", sql`${t.nutritionSource} is null or ${t.nutritionSource} in ('off', 'manual')`),
  ],
);

/** Each product with its effective values: its own (`own_values`) or its food's. Every read of nutrition or piece weight goes through it. */
export const productFacts = sqliteView("product_facts", {
  id: integer("id").notNull(),
  foodId: integer("food_id"),
  name: text("name").notNull(),
  brand: text("brand"),
  barcode: text("barcode"),
  unit: text("unit", { enum: PRODUCT_UNITS }).notNull(),
  packageAmount: integer("package_amount"),
  ownValues: integer("own_values", { mode: "boolean" }).notNull(),
  createdAt: integer("created_at").notNull(),
  avgPieceAmount: integer("avg_piece_amount"),
  kcal100: real("kcal_100"),
  protein100: real("protein_100"),
  fat100: real("fat_100"),
  carbs100: real("carbs_100"),
  sugars100: real("sugars_100"),
  saturatedFat100: real("saturated_fat_100"),
  fiber100: real("fiber_100"),
  salt100: real("salt_100"),
  nutritionSource: text("nutrition_source", { enum: ["off", "manual"] }),
}).as(
  sql`select p.id, p.food_id, p.name, p.brand, p.barcode, p.unit, p.package_amount, p.own_values, p.created_at,
             case when p.own_values then p.avg_piece_amount else f.avg_piece_amount end as avg_piece_amount,
             case when p.own_values then p.kcal_100 else f.kcal_100 end as kcal_100,
             case when p.own_values then p.protein_100 else f.protein_100 end as protein_100,
             case when p.own_values then p.fat_100 else f.fat_100 end as fat_100,
             case when p.own_values then p.carbs_100 else f.carbs_100 end as carbs_100,
             case when p.own_values then p.sugars_100 else f.sugars_100 end as sugars_100,
             case when p.own_values then p.saturated_fat_100 else f.saturated_fat_100 end as saturated_fat_100,
             case when p.own_values then p.fiber_100 else f.fiber_100 end as fiber_100,
             case when p.own_values then p.salt_100 else f.salt_100 end as salt_100,
             case when p.own_values then p.nutrition_source else f.nutrition_source end as nutrition_source
        from products p left join foods f on f.id = p.food_id`,
);

export const productAliases = sqliteTable(
  "product_aliases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chainId: integer("chain_id")
      .notNull()
      .references(() => chains.id, { onDelete: "cascade" }),
    rawTextNorm: text("raw_text_norm").notNull(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    confirmations: integer("confirmations").notNull().default(1),
    lastSeen: text("last_seen").notNull(),
  },
  (t) => [
    uniqueIndex("product_aliases_chain_raw_uq").on(t.chainId, t.rawTextNorm),
    index("product_aliases_product_idx").on(t.productId),
  ],
);

export const RECEIPT_SOURCES = ["manual", "scan"] as const;

export const receipts = sqliteTable(
  "receipts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "restrict" }),
    date: text("date").notNull(),
    totalPrintedCents: integer("total_printed_cents"),
    source: text("source", { enum: RECEIPT_SOURCES }).notNull().default("manual"),
    photoKey: text("photo_key"),
    notes: text("notes"),
    /** People the receipt is split among (1 = all mine). Validated 1–20 in Zod (migration 0009 is additive). */
    splitCount: integer("split_count").notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    index("receipts_date_idx").on(t.date),
    index("receipts_store_idx").on(t.storeId),
    check("receipts_source_chk", sql`${t.source} in ('manual', 'scan')`),
    isoDateCheck("receipts_date_chk", t.date),
    check("receipts_total_chk", sql`${t.totalPrintedCents} is null or ${t.totalPrintedCents} >= 0`),
  ],
);

export const receiptItems = sqliteTable(
  "receipt_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    receiptId: integer("receipt_id")
      .notNull()
      .references(() => receipts.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "restrict" }),
    rawText: text("raw_text"),
    /** Packages bought (2 jars of passata); null = not stated, assumed 1. Validated > 0 in Zod (migration 0005 is additive). */
    packages: integer("packages"),
    /** Pieces in each package (eggs 6P → 6), or loose pieces (6 bananas). Total pieces = packages × pieces. */
    pieces: integer("pieces"),
    amount: integer("amount"),
    priceFullCents: integer("price_full_cents").notNull(),
    discountCents: integer("discount_cents").notNull().default(0),
    pricePaidCents: integer("price_paid_cents").notNull(),
    /** People sharing this line, 1 to the receipt's split count; null = the receipt's. My share = paid / people. */
    splitCount: integer("split_count"),
  },
  (t) => [
    index("receipt_items_receipt_idx").on(t.receiptId),
    index("receipt_items_product_idx").on(t.productId),
    check("receipt_items_paid_chk", sql`${t.pricePaidCents} = ${t.priceFullCents} - ${t.discountCents}`),
    check("receipt_items_discount_chk", sql`${t.discountCents} >= 0`),
    check("receipt_items_full_chk", sql`${t.priceFullCents} >= 0`),
    check("receipt_items_paid_nonneg_chk", sql`${t.pricePaidCents} >= 0`),
    check("receipt_items_pieces_chk", sql`${t.pieces} is null or ${t.pieces} > 0`),
    check("receipt_items_amount_chk", sql`${t.amount} is null or ${t.amount} > 0`),
  ],
);

export const portions = sqliteTable(
  "portions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    amount: integer("amount").notNull(),
  },
  (t) => [
    index("portions_product_idx").on(t.productId),
    check("portions_amount_chk", sql`${t.amount} > 0`),
  ],
);

export const MEALS = ["colazione", "pranzo", "cena", "snack"] as const;

export const diaryEntries = sqliteTable(
  "diary_entries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    date: text("date").notNull(),
    meal: text("meal", { enum: MEALS }).notNull(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "restrict" }),
    // Resolved grams/ml eaten (from direct input or portion × qty)
    amount: integer("amount").notNull(),
    portionId: integer("portion_id").references(() => portions.id, { onDelete: "set null" }),
    portionQty: real("portion_qty"),
    createdAt: createdAt(),
  },
  (t) => [
    index("diary_entries_date_idx").on(t.date),
    index("diary_entries_product_idx").on(t.productId),
    check("diary_entries_meal_chk", sql`${t.meal} in ('colazione', 'pranzo', 'cena', 'snack')`),
    check("diary_entries_amount_chk", sql`${t.amount} > 0`),
    isoDateCheck("diary_entries_date_chk", t.date),
  ],
);

/** AI calls per day (Europe/Rome date): enforces a safety cap well below the provider's free tier. */
export const aiUsage = sqliteTable("ai_usage", {
  day: text("day").primaryKey(),
  scans: integer("scans").notNull().default(0),
  aiCalls: integer("ai_calls").notNull().default(0),
  /** Merge proposals asked (migration 0012): capped on their own, so they never eat into scans. */
  proposals: integer("proposals").notNull().default(0),
});

/** Shopping list (phase 7): a product (with packages to buy, if stated) or a free-text item ("candele"). */
export const shoppingListItems = sqliteTable(
  "shopping_list_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    name: text("name"),
    packages: integer("packages"),
    createdAt: createdAt(),
  },
  (t) => [
    index("shopping_list_items_product_idx").on(t.productId),
    check("shopping_list_items_what_chk", sql`${t.productId} is not null or ${t.name} is not null`),
    check("shopping_list_items_packages_chk", sql`${t.packages} is null or ${t.packages} > 0`),
  ],
);

/**
 * Stock corrections (the owner shares meals and logs only their own portions): "on `date` I have `amount` g/ml left".
 * Only the latest counts; purchases and diary entries recorded after it (same day: created after it) apply on top.
 */
export const stockAdjustments = sqliteTable(
  "stock_adjustments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    amount: integer("amount").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("stock_adjustments_product_idx").on(t.productId),
    isoDateCheck("stock_adjustments_date_chk", t.date),
    check("stock_adjustments_amount_chk", sql`${t.amount} >= 0`),
  ],
);

/**
 * Suggestions the owner turned down: hidden until `until` included ("Non ora": a week), or until bought again (`until`
 * null: "Non suggerire"). Saving a receipt that buys the product drops its row, whatever the kind.
 */
export const suggestionDismissals = sqliteTable(
  "suggestion_dismissals",
  {
    productId: integer("product_id")
      .primaryKey()
      .references(() => products.id, { onDelete: "cascade" }),
    until: text("until"),
    createdAt: createdAt(),
  },
  (t) => [isoDateCheck("suggestion_dismissals_until_chk", t.until)],
);

/**
 * Foods the owner said are not the same (a merge proposal turned down, or left out of a merge): never proposed together
 * again. One row per pair, the smaller id first; gone with either food.
 */
export const foodMergeRejections = sqliteTable(
  "food_merge_rejections",
  {
    foodA: integer("food_a")
      .notNull()
      .references(() => foods.id, { onDelete: "cascade" }),
    foodB: integer("food_b")
      .notNull()
      .references(() => foods.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.foodA, t.foodB] }),
    index("food_merge_rejections_b_idx").on(t.foodB),
    check("food_merge_rejections_order_chk", sql`${t.foodA} < ${t.foodB}`),
  ],
);
