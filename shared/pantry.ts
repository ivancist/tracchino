// Pantry forecast (phase 7): stock = purchases recorded in the app − diary consumption; how fast it goes; when to buy.
import { addDays } from "./dates";
import { costCents, type UnitCost } from "./diary";
import { resolveAmount, type ItemQuantity, type ProductQuantityInfo } from "./pricing";

/** Consumption rate window, in days up to today included. */
export const CONSUMPTION_WINDOW_DAYS = 30;
/** "Per month" means 30 days. */
export const DAYS_PER_MONTH = 30;
/** Suggest a product when it runs out within this many days. */
export const SUGGEST_WITHIN_DAYS = 7;
export const URGENT_WITHIN_DAYS = 2;
/** A rate from fewer logged days is too unreliable to forecast or project a month (one meal of tuna ≠ 224 g a day). */
export const MIN_RATE_DAYS = 3;
/** A finished product is worth suggesting when eaten on at least this many days of the window… */
export const FREQUENT_EATEN_DAYS = 3;
/** …and last eaten within this many days (today included): one avocado, or a brand left for another, is not. */
export const RECENT_EATEN_DAYS = 14;

/** `createdAt` (ms) orders same-day records against a stock correction made that day. */
/** `people`: the purchase was split among them, so only 1/people of it is mine (1 or absent: all mine). */
export type PantryPurchase = ItemQuantity & { date: string; createdAt?: number; people?: number };
export type PantryConsumption = { date: string; amount: number; createdAt?: number; meal?: string };
/** "On `date` I have `amount` g/ml left" (the owner shares meals and logs only their own portions). */
export type StockAdjustment = { date: string; amount: number; createdAt: number };

export type Stock = {
  /** Grams/ml left. */
  amount: number;
  /** Some purchase quantity was estimated (no package count, or pieces × average weight). */
  estimated: boolean;
  /** Start of the count: the latest correction, else the first purchase recorded in the app. */
  since: string;
  /** The count starts from a correction made by the owner. */
  corrected: boolean;
  /** The latest correction says "finished" and nothing was bought since. */
  markedFinished: boolean;
};

/**
 * Stock on `today` (only my share of split purchases). From the latest correction if there is one (records of that day count only if created after it),
 * else from the first purchase recorded in the app (consumption before it came from older, unknown stock). Purchases
 * come before consumption on the same day. Stock never goes below 0: eating more than was bought means there was other,
 * unknown stock. null with neither a correction nor a purchase, or when a counted purchase has an unknown quantity.
 */
export function estimateStock(
  purchases: readonly PantryPurchase[],
  consumption: readonly PantryConsumption[],
  product: ProductQuantityInfo,
  today: string,
  adjustment: StockAdjustment | null = null,
): Stock | null {
  const after = (r: { date: string; createdAt?: number }) =>
    r.date <= today && (!adjustment || r.date > adjustment.date || (r.date === adjustment.date && (r.createdAt ?? 0) > adjustment.createdAt));
  const bought = purchases.filter(after).map((p) => ({ date: p.date, q: resolveAmount(p, product), people: p.people ?? 1 }));
  if (bought.some((b) => b.q == null)) return null;
  if (!adjustment && bought.length === 0) return null;
  const since = adjustment?.date ?? bought.reduce((min, b) => (b.date < min ? b.date : min), bought[0]!.date);

  const events = [
    ...bought.map((b) => ({ date: b.date, order: 0, delta: b.q!.amount / b.people })),
    ...consumption.filter((c) => after(c) && c.date >= since).map((c) => ({ date: c.date, order: 1, delta: -c.amount })),
  ].sort((x, y) => x.date.localeCompare(y.date) || x.order - y.order);
  let amount = adjustment?.amount ?? 0;
  for (const e of events) amount = Math.max(0, amount + e.delta);
  // A split purchase leaves fractions of a gram: rounded once, at the end.
  return {
    amount: Math.round(amount),
    estimated: bought.some((b) => b.q!.source === "estimated"),
    since,
    corrected: adjustment != null,
    markedFinished: adjustment?.amount === 0 && bought.length === 0,
  };
}

/**
 * A food's stock: the sum of its variants' (yogurt of two brands). Only variants the count covers take part (bought in the
 * app or corrected); if one of them is unknown (a purchase without quantity), so is the food's. null when none takes part.
 * "Marked finished" when nothing is left and a variant was marked so.
 */
export function foodStock(variants: readonly { stock: Stock | null; counted: boolean }[]): Stock | null {
  const counted = variants.filter((v) => v.counted);
  if (counted.length === 0 || counted.some((v) => v.stock == null)) return null;
  const stocks = counted.map((v) => v.stock!);
  const amount = stocks.reduce((s, x) => s + x.amount, 0);
  return {
    amount,
    estimated: stocks.some((x) => x.estimated),
    since: stocks.reduce((min, x) => (x.since < min ? x.since : min), stocks[0]!.since),
    corrected: stocks.some((x) => x.corrected),
    markedFinished: amount <= 0 && stocks.some((x) => x.markedFinished),
  };
}

export type Rate = {
  /** Grams/ml eaten per logged day. */
  perDay: number;
  /** Median grams/ml eaten on a day the product was eaten (e.g. tuna: 2 cans at a time). */
  typicalDay: number;
  /** Median grams/ml eaten in one meal that has it (rice: 100 g each time, however many days pass in between). */
  typicalMeal: number;
  /** Logged days the rate is computed on. */
  days: number;
  /** Days the product was eaten in the window (frequency: eaten on `eatenDays` of `days` logged days). */
  eatenDays: number;
  /** Latest day it was eaten in the window. */
  lastEaten: string;
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/**
 * Consumption over the last CONSUMPTION_WINDOW_DAYS: grams eaten / diary days logged since the product was first eaten
 * in the window (yogurt 4 × 200 g on 4 logged days → 200 g/day). Days without a diary don't count, as in the diet
 * analysis. Today counts only once it is over in the diary (`todayComplete`: its main meals are logged) or if the
 * product was already eaten today: rice before dinner is not "not eaten today". null when not eaten in the window.
 */
export function consumptionRate(
  consumption: readonly PantryConsumption[],
  loggedDays: readonly string[],
  today: string,
  windowDays: number = CONSUMPTION_WINDOW_DAYS,
  todayComplete = false,
): Rate | null {
  const from = addDays(today, -(windowDays - 1));
  const eaten = consumption.filter((c) => c.date >= from && c.date <= today);
  if (eaten.length === 0) return null;
  const first = eaten.reduce((min, c) => (c.date < min ? c.date : min), eaten[0]!.date);
  const eatenToday = eaten.some((c) => c.date === today);
  const counted = (d: string) => d >= first && (d < today || (d === today && (todayComplete || eatenToday)));
  const days = new Set([...loggedDays.filter(counted), ...eaten.map((c) => c.date)]).size;

  const byDay = new Map<string, number>();
  const byMeal = new Map<string, number>();
  for (const c of eaten) {
    byDay.set(c.date, (byDay.get(c.date) ?? 0) + c.amount);
    const meal = `${c.date}|${c.meal ?? ""}`;
    byMeal.set(meal, (byMeal.get(meal) ?? 0) + c.amount);
  }

  return {
    perDay: eaten.reduce((s, c) => s + c.amount, 0) / days,
    typicalDay: median([...byDay.values()]),
    typicalMeal: median([...byMeal.values()]),
    days,
    eatenDays: byDay.size,
    lastEaten: [...byDay.keys()].reduce((max, d) => (d > max ? d : max)),
  };
}

/** Meals that close a diary day: once all are logged, today counts as a full day. */
export const MAIN_MEALS = ["colazione", "pranzo", "cena"] as const;

export const isReliable = (rate: Rate) => rate.days >= MIN_RATE_DAYS;

export type Urgency = "finished" | "soon" | "week";

export type Forecast = {
  /** Days the stock lasts at the current rate (fractional). */
  daysLeft: number;
  /** Day it runs out: today + whole days left (200 g at 200 g/day → tomorrow). */
  runOutDate: string;
  /** finished: no stock; soon: within URGENT_WITHIN_DAYS; week: within SUGGEST_WITHIN_DAYS; null: later. */
  urgency: Urgency | null;
};

export function forecast(stock: number, rate: Rate, today: string): Forecast {
  const daysLeft = stock / rate.perDay;
  const urgency: Urgency | null =
    stock <= 0 ? "finished" : daysLeft <= URGENT_WITHIN_DAYS ? "soon" : daysLeft <= SUGGEST_WITHIN_DAYS ? "week" : null;
  return { daysLeft, runOutDate: addDays(today, Math.floor(daysLeft)), urgency };
}

/**
 * Whether a forecast belongs in the suggestions. Running out within a week always does. Finished does only if the owner
 * marked it so, or eats it often (FREQUENT_EATEN_DAYS in the window, last within RECENT_EATEN_DAYS): every product ever
 * bought once and eaten up would otherwise be suggested forever.
 */
export function worthSuggesting(forecast: Forecast | null, rate: Rate | null, stock: Stock | null, today: string): boolean {
  if (forecast?.urgency == null) return false;
  if (forecast.urgency !== "finished") return true;
  if (stock?.markedFinished) return true;
  return rate != null && rate.eatenDays >= FREQUENT_EATEN_DAYS && rate.lastEaten >= addDays(today, -(RECENT_EATEN_DAYS - 1));
}

/** No stock left: finished today, whatever the rate (or without one: a product marked finished, not eaten lately). */
export function finishedForecast(today: string): Forecast {
  return { daysLeft: 0, runOutDate: today, urgency: "finished" };
}

/** Packages to suggest: enough for a typical day of eating it (tuna 224 g / 112 g → 2), at least 1. null without a package size. */
export function suggestedPackages(rate: Rate, packageAmount: number | null): number | null {
  return packageAmount ? Math.max(1, Math.ceil(rate.typicalDay / packageAmount)) : null;
}

export type MonthlyUse = {
  /** "1 package every N days". null without a package size. */
  packageEveryDays: number | null;
  packagesPerMonth: number | null;
  /** Rate × 30 days at the diary's cost per gram, rounded once. null when the cost is unknown (never bought). */
  costPerMonthCents: number | null;
};

export function monthlyUse(rate: Rate, packageAmount: number | null, cost: UnitCost | null): MonthlyUse {
  return {
    packageEveryDays: packageAmount ? packageAmount / rate.perDay : null,
    packagesPerMonth: packageAmount ? (rate.perDay * DAYS_PER_MONTH) / packageAmount : null,
    costPerMonthCents: costCents(cost, rate.perDay * DAYS_PER_MONTH),
  };
}
