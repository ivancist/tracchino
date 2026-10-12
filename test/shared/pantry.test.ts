import { describe, expect, it } from "vitest";
import { eachDay } from "../../shared/dates";
import type { UnitCost } from "../../shared/diary";
import {
  consumptionRate,
  estimateStock,
  finishedForecast,
  foodStock,
  forecast,
  isReliable,
  monthlyUse,
  suggestedPackages,
  weightedMedian,
  worthSuggesting,
  type PantryConsumption,
  type Rate,
} from "../../shared/pantry";

// The owner's real data (2026-09-29 → 2026-10-03): one Eurospin receipt on 29/9, breakfasts from 30/9.
const TODAY = "2026-10-03";
const LOGGED = eachDay("2026-09-29", TODAY); // diary logged every day
const pkg = (packageAmount: number) => ({ unit: "g" as const, packageAmount, avgPieceAmount: null });
const buy = (date: string, packages: number | null = 1) => ({ date, packages, pieces: null, amount: null });
const daily = (amount: number, from = "2026-09-30", to = TODAY): PantryConsumption[] => eachDay(from, to).map((date) => ({ date, amount }));
const cost = (paidCents: number, amount: number): UnitCost => ({ paidCents, amount, source: "average", purchases: 1, estimated: false });

describe("estimateStock", () => {
  it("yogurt: 1 kg bought, 4 × 200 g eaten → 200 g left", () => {
    expect(estimateStock([buy("2026-09-29")], daily(200), pkg(1000), TODAY)).toEqual({
      amount: 200,
      estimated: false,
      since: "2026-09-29",
      corrected: false,
      markedFinished: false,
    });
  });

  it("chia 150 − 4 × 15 = 90 g; oats 500 − 4 × 50 = 300 g", () => {
    expect(estimateStock([buy("2026-09-29")], daily(15), pkg(150), TODAY)?.amount).toBe(90);
    expect(estimateStock([buy("2026-09-29")], daily(50), pkg(500), TODAY)?.amount).toBe(300);
  });

  it("tuna: 2 cans of 112 g bought and eaten the same day → 0 (purchase first)", () => {
    const s = estimateStock([buy("2026-09-29"), buy("2026-09-29")], [{ date: "2026-09-29", amount: 224 }], pkg(112), TODAY);
    expect(s?.amount).toBe(0);
  });

  it("never goes below 0: eating more than bought means unknown older stock", () => {
    // 100 g bought, 150 g eaten (→ 0, not −50), then 100 g bought → 100 g
    const s = estimateStock([buy("2026-09-01"), buy("2026-09-03")], [{ date: "2026-09-02", amount: 150 }], pkg(100), TODAY);
    expect(s?.amount).toBe(100);
  });

  it("ignores consumption before the first purchase in the app, and anything after today", () => {
    const eaten = [{ date: "2026-09-20", amount: 400 }, { date: "2026-09-30", amount: 100 }, { date: "2026-10-04", amount: 100 }];
    expect(estimateStock([buy("2026-09-29")], eaten, pkg(500), TODAY)?.amount).toBe(400);
  });

  it("is unknown when never bought or when a purchase has no known quantity", () => {
    expect(estimateStock([], daily(50), pkg(454), TODAY)).toBeNull(); // peanut butter: never bought in the app
    const loose = { unit: "g" as const, packageAmount: null, avgPieceAmount: null };
    expect(estimateStock([buy("2026-09-29")], [], loose, TODAY)).toBeNull(); // bananas without weight
  });

  it("a correction restarts the count: yogurt shared, 400 g left on 1/10 after breakfast → 400 − 200 − 200 = 0", () => {
    const eaten = daily(200).map((c, i) => ({ ...c, createdAt: i })); // createdAt order within the day
    // Correction made on 1/10 after that day's breakfast (createdAt 1 < 5): only 2/10 and 3/10 count
    expect(estimateStock([buy("2026-09-29")], eaten, pkg(1000), TODAY, { date: "2026-10-01", amount: 400, createdAt: 5 })).toEqual({
      amount: 0,
      estimated: false,
      since: "2026-10-01",
      corrected: true,
      markedFinished: false,
    });
    // Made before that breakfast (createdAt 0 < 1): 1/10 counts too → 400 − 600, never below 0
    expect(estimateStock([buy("2026-09-29")], eaten, pkg(1000), TODAY, { date: "2026-10-01", amount: 400, createdAt: 0.5 })?.amount).toBe(0);
    expect(estimateStock([buy("2026-09-29")], eaten, pkg(1000), TODAY, { date: "2026-10-01", amount: 700, createdAt: 0.5 })?.amount).toBe(100);
  });

  it("a correction works without purchases in the app, and later purchases add up", () => {
    // Peanut butter never bought here: "I have 300 g" on 30/9, 50 g eaten on each of 4 days, then a 454 g jar on 2/10
    const eaten = daily(50).map((c) => ({ ...c, createdAt: 10 }));
    const adj = { date: "2026-09-30", amount: 300, createdAt: 1 };
    expect(estimateStock([], eaten, pkg(454), TODAY, adj)?.amount).toBe(100);
    expect(estimateStock([{ ...buy("2026-10-02"), createdAt: 20 }], eaten, pkg(454), TODAY, adj)?.amount).toBe(554);
    // A purchase before the correction is already in the corrected amount, even with an unknown quantity
    const loose = { unit: "g" as const, packageAmount: null, avgPieceAmount: null };
    expect(estimateStock([buy("2026-09-29")], [], loose, TODAY, { date: "2026-09-30", amount: 80, createdAt: 1 })?.amount).toBe(80);
  });

  it("flags an assumed package count as estimated", () => {
    expect(estimateStock([buy("2026-09-29", null)], [], pkg(500), TODAY)).toMatchObject({ amount: 500, estimated: true });
  });
});

describe("consumptionRate", () => {
  it("divides by the logged days since the product was first eaten (yogurt 800 g / 4 days = 200, not 800 / 5)", () => {
    expect(consumptionRate(daily(200), LOGGED, TODAY)).toEqual({ perDay: 200, typicalDay: 200, typicalMeal: 200, days: 4, eatenDays: 4, lastEaten: TODAY });
  });

  it("days without a diary don't count", () => {
    // Eaten 100 g on 1/10 and 3/10; 2/10 not logged → 200 g / 2 days
    const r = consumptionRate([{ date: "2026-10-01", amount: 100 }, { date: "2026-10-03", amount: 100 }], ["2026-10-01", "2026-10-03"], TODAY);
    expect(r?.perDay).toBe(100);
    // A logged day without the product does count: 200 g / 3 days
    expect(consumptionRate([{ date: "2026-10-01", amount: 100 }, { date: "2026-10-03", amount: 100 }], LOGGED, TODAY)?.perDay).toBeCloseTo(66.667, 3);
  });

  it("typical day is the median of the days it was eaten (several entries on a day add up)", () => {
    const r = consumptionRate(
      [
        { date: "2026-10-01", amount: 112 },
        { date: "2026-10-01", amount: 112 },
        { date: "2026-10-02", amount: 112 },
        { date: "2026-10-03", amount: 336 },
      ],
      LOGGED,
      TODAY,
    );
    expect(r?.typicalDay).toBe(224); // days: 224, 112, 336 → median 224
  });

  it("needs at least 3 logged days to be reliable (one meal of tuna today is not 224 g a day)", () => {
    expect(isReliable(consumptionRate([{ date: TODAY, amount: 224 }], LOGGED, TODAY)!)).toBe(false); // 1 day
    expect(isReliable(consumptionRate([{ date: "2026-10-01", amount: 224 }], LOGGED, TODAY)!)).toBe(false); // 1/10, 2/10 (today not over)
    expect(isReliable(consumptionRate([{ date: "2026-09-30", amount: 224 }], LOGGED, TODAY)!)).toBe(true); // 30/9, 1/10, 2/10
    // The owner's tuna, eaten on 29/9, over 29/9…2/10 (today, not over yet and without tuna, doesn't count). Weights: 29/9 = 10,
    // 30/9 = 11, 1/10 = 12, 2/10 = 13 (today = 14) → 10 × 224 / 46 = 48.70 g/day
    const tuna = consumptionRate([{ date: "2026-09-29", amount: 224 }], LOGGED, TODAY)!;
    expect(tuna).toMatchObject({ typicalDay: 224, typicalMeal: 224, days: 4, eatenDays: 1, lastEaten: "2026-09-29" });
    expect(tuna.perDay).toBeCloseTo(2240 / 46, 9);
    // Once today's main meals are logged it counts: 2240 / 60 = 37.33
    expect(consumptionRate([{ date: "2026-09-29", amount: 224 }], LOGGED, TODAY, 14, true)?.perDay).toBeCloseTo(2240 / 60, 9);
  });

  it("rice: 100 g at a meal on 3 of the 4 finished days → 100 g a meal; today counts only when over or when eaten", () => {
    const rice = [
      { date: "2026-09-29", amount: 100, meal: "pranzo" },
      { date: "2026-10-01", amount: 100, meal: "cena" },
      { date: "2026-10-02", amount: 100, meal: "pranzo" },
    ];
    // Before dinner today: 29/9…2/10 (weights 10, 11, 12, 13 = 46) → 100 × (10 + 12 + 13) / 46 = 76.09; each meal 100 g
    const before = consumptionRate(rice, LOGGED, TODAY)!;
    expect(before).toMatchObject({ typicalMeal: 100, days: 4, eatenDays: 3 });
    expect(before.perDay).toBeCloseTo(3500 / 46, 9);
    // Rice at dinner: today counts (eaten, weight 14) → 4900 / 60 = 81.67, 4 days of 5
    const dinner = consumptionRate([...rice, { date: TODAY, amount: 100, meal: "cena" }], LOGGED, TODAY)!;
    expect(dinner).toMatchObject({ typicalMeal: 100, days: 5, eatenDays: 4 });
    expect(dinner.perDay).toBeCloseTo(4900 / 60, 9);
    // Day over without rice (breakfast, lunch, dinner logged): today counts at 0 g → 3500 / 60 = 58.33
    const over = consumptionRate(rice, LOGGED, TODAY, 14, true)!;
    expect(over).toMatchObject({ days: 5, eatenDays: 3 });
    expect(over.perDay).toBeCloseTo(3500 / 60, 9);
  });

  it("a meal sums its entries; the typical meal is the median of meals that had the product", () => {
    const r = consumptionRate(
      [
        { date: "2026-10-01", amount: 50, meal: "pranzo" },
        { date: "2026-10-01", amount: 50, meal: "pranzo" }, // same lunch: 100 g
        { date: "2026-10-01", amount: 30, meal: "cena" },
        { date: "2026-10-02", amount: 120, meal: "pranzo" },
      ],
      LOGGED,
      TODAY,
    );
    expect(r?.typicalMeal).toBe(100); // meals: 30 (w 12), 100 (w 12), 120 (w 13) → half of 37 reached at 100
    expect(r?.typicalDay).toBe(120); // days: 120 on 2/10 (w 13) outweighs 130 on 1/10 (w 12)
  });

  it("only the last 14 days count; nothing eaten in them → null", () => {
    const old = [{ date: "2026-09-19", amount: 500 }]; // 14 days before 3/10: outside (window is 20/9…3/10)
    expect(consumptionRate(old, LOGGED, TODAY)).toBeNull();
    expect(consumptionRate([{ date: "2026-09-20", amount: 300 }], ["2026-09-20", TODAY], TODAY)?.perDay).toBe(300); // today not over: 1 day
    // Today over: 20/9 weighs 1, today 14 → 300 / 15
    expect(consumptionRate([{ date: "2026-09-20", amount: 300 }], ["2026-09-20", TODAY], TODAY, 14, true)?.perDay).toBe(20);
  });

  it("recent days weigh more: the owner's peanut butter, 50 g a day then 30 g for 6 days → 36.2 g a day, 30 g a meal", () => {
    // Today 13/10 (not over, none eaten yet): 30/9…6/10 at 50 g (weights 1…7), 7/10…12/10 at 30 g (weights 8…13)
    const pb = [...eachDay("2026-09-30", "2026-10-06").map((date) => ({ date, amount: 50, meal: "colazione" })), ...eachDay("2026-10-07", "2026-10-12").map((date) => ({ date, amount: 30, meal: "colazione" }))];
    const r = consumptionRate(pb, eachDay("2026-09-30", "2026-10-12"), "2026-10-13")!;
    // (50 × 28 + 30 × 63) / 91 = 3290 / 91; unweighted it was 530 / 13 = 40.8 with 50 g a meal
    expect(r.perDay).toBeCloseTo(3290 / 91, 9);
    expect(r).toMatchObject({ typicalMeal: 30, typicalDay: 30, days: 13, eatenDays: 13 });
    // 200 g left: 5.5 days (was 4.9)
    expect(forecast(200, r, "2026-10-13")).toMatchObject({ runOutDate: "2026-10-18", urgency: "week" });
  });
});

describe("weightedMedian", () => {
  it("is the plain median with equal weights; otherwise where half the weight is reached", () => {
    expect(weightedMedian([1, 2, 3].map((value) => ({ value, weight: 1 })))).toBe(2);
    expect(weightedMedian([100, 200].map((value) => ({ value, weight: 1 })))).toBe(150);
    expect(weightedMedian([{ value: 50, weight: 28 }, { value: 30, weight: 63 }])).toBe(30);
    expect(weightedMedian([{ value: 50, weight: 3 }, { value: 30, weight: 1 }])).toBe(50);
  });
});

describe("forecast and suggestions", () => {
  const rate = (perDay: number, typicalDay = perDay) => ({ perDay, typicalDay, typicalMeal: typicalDay, days: 4, eatenDays: 4, lastEaten: TODAY });

  it("yogurt 200 g at 200 g/day runs out tomorrow: urgent", () => {
    expect(forecast(200, rate(200), TODAY)).toEqual({ daysLeft: 1, runOutDate: "2026-10-04", urgency: "soon" });
  });

  it("chia 90 g at 15 g/day and oats 300 g at 50 g/day: 6 days, this week (5 days after the yogurt)", () => {
    expect(forecast(90, rate(15), TODAY)).toEqual({ daysLeft: 6, runOutDate: "2026-10-09", urgency: "week" });
    expect(forecast(300, rate(50), TODAY)).toEqual({ daysLeft: 6, runOutDate: "2026-10-09", urgency: "week" });
  });

  it("finished at 0; nothing to suggest beyond 7 days; boundaries", () => {
    expect(forecast(0, rate(44.8), TODAY).urgency).toBe("finished");
    expect(forecast(1700, rate(60), TODAY).urgency).toBeNull(); // rice: 28.3 days
    expect(forecast(100, rate(50), TODAY).urgency).toBe("soon"); // exactly 2 days
    expect(forecast(350, rate(50), TODAY).urgency).toBe("week"); // exactly 7 days
    expect(forecast(351, rate(50), TODAY).urgency).toBeNull();
  });

  it("suggests the packages of a typical day: tuna 224 g / 112 g → 2; yogurt → 1; none without a package size", () => {
    expect(suggestedPackages(rate(44.8, 224), 112)).toBe(2);
    expect(suggestedPackages(rate(200), 1000)).toBe(1);
    expect(suggestedPackages(rate(150, 225), 112)).toBe(3); // 2.01 cans → 3
    expect(suggestedPackages(rate(120), null)).toBeNull();
  });
});

describe("monthlyUse", () => {
  it("yogurt: 1 package every 5 days, 6 a month, 6 kg × 4,40 €/kg = 26,40 €", () => {
    expect(monthlyUse({ perDay: 200, typicalDay: 200, typicalMeal: 200, days: 4, eatenDays: 4, lastEaten: TODAY }, 1000, cost(440, 1000))).toEqual({
      packageEveryDays: 5,
      packagesPerMonth: 6,
      costPerMonthCents: 2640,
    });
  });

  it("chia: every 10 days, 3 a month, 450 g × 1,99 € / 150 g = 5,97 €", () => {
    expect(monthlyUse({ perDay: 15, typicalDay: 15, typicalMeal: 15, days: 4, eatenDays: 4, lastEaten: TODAY }, 150, cost(199, 150))).toEqual({
      packageEveryDays: 10,
      packagesPerMonth: 3,
      costPerMonthCents: 597,
    });
  });

  it("unknown cost stays null (never bought), never 0; no package → only the cost", () => {
    expect(monthlyUse({ perDay: 50, typicalDay: 50, typicalMeal: 50, days: 4, eatenDays: 4, lastEaten: TODAY }, 454, null)).toMatchObject({ costPerMonthCents: null, packagesPerMonth: 3.303964757709251 });
    expect(monthlyUse({ perDay: 120, typicalDay: 120, typicalMeal: 120, days: 2, eatenDays: 2, lastEaten: TODAY }, null, cost(47, 480))).toEqual({
      packageEveryDays: null,
      packagesPerMonth: null,
      costPerMonthCents: 353, // 3600 g × 47 / 480 = 352.5 → 353
    });
  });
});

describe("estimateStock with split purchases", () => {
  it("counts only my share: 1 kg yogurt split in 2 → 500 g, minus 200 g eaten → 300 g", () => {
    const s = estimateStock(
      [{ date: "2026-09-01", packages: 1, pieces: null, amount: null, people: 2 }],
      [{ date: "2026-09-02", amount: 200 }],
      { unit: "g", packageAmount: 1000, avgPieceAmount: null },
      "2026-09-03",
    );
    expect(s).toMatchObject({ amount: 300, estimated: false });
  });

  it("rounds once at the end: 3 × (100 g ÷ 3) = 100 g, not 99", () => {
    const line = { pieces: null, packages: null, amount: 100, people: 3 };
    const s = estimateStock(
      [1, 2, 3].map((d) => ({ ...line, date: `2026-09-0${d}` })),
      [],
      { unit: "g", packageAmount: null, avgPieceAmount: null },
      "2026-09-03",
    );
    expect(s!.amount).toBe(100);
  });
});

describe("worthSuggesting", () => {
  const rate = (eatenDays: number, lastEaten: string): Rate => ({ perDay: 50, typicalDay: 50, typicalMeal: 50, days: 10, eatenDays, lastEaten });
  const stock = (markedFinished = false) => ({ amount: 0, estimated: false, since: "2026-09-29", corrected: markedFinished, markedFinished });
  const finished = finishedForecast(TODAY);

  it("running out within a week is always suggested; later or unknown never", () => {
    const left = { amount: 100, estimated: false, since: "2026-09-29", corrected: false, markedFinished: false };
    expect(worthSuggesting(forecast(100, rate(1, "2026-09-01"), TODAY), rate(1, "2026-09-01"), left, TODAY)).toBe(true); // 2 days: soon
    expect(worthSuggesting(forecast(350, rate(1, "2026-09-01"), TODAY), rate(1, "2026-09-01"), left, TODAY)).toBe(true); // 7 days: week
    expect(worthSuggesting(forecast(351, rate(1, "2026-09-01"), TODAY), rate(1, "2026-09-01"), left, TODAY)).toBe(false);
    expect(worthSuggesting(null, null, null, TODAY)).toBe(false);
  });

  it("finished: only if eaten on 3+ days of the window and last within 14 days (today included)", () => {
    expect(worthSuggesting(finished, rate(3, TODAY), stock(), TODAY)).toBe(true); // jam, eaten every day
    expect(worthSuggesting(finished, rate(2, TODAY), stock(), TODAY)).toBe(false); // avocado: 2 days
    expect(worthSuggesting(finished, rate(1, TODAY), stock(), TODAY)).toBe(false); // tuna once, bought and eaten the same day
    // 14 days back from 3/10 is 20/9 (3/10 included): eaten on 20/9 still counts, 19/9 doesn't (oats of the old brand)
    expect(worthSuggesting(finished, rate(5, "2026-09-20"), stock(), TODAY)).toBe(true);
    expect(worthSuggesting(finished, rate(5, "2026-09-19"), stock(), TODAY)).toBe(false);
    expect(worthSuggesting(finished, null, stock(), TODAY)).toBe(false); // not eaten in the window
  });

  it("finished by the owner's correction: suggested, eaten often or not", () => {
    expect(worthSuggesting(finished, null, stock(true), TODAY)).toBe(true);
    expect(worthSuggesting(finished, rate(1, "2026-09-01"), stock(true), TODAY)).toBe(true);
  });

  it("marked finished only while nothing was bought after the correction", () => {
    const adj = { date: "2026-10-01", amount: 0, createdAt: 10 };
    expect(estimateStock([], [], pkg(112), TODAY, adj)?.markedFinished).toBe(true);
    // Eaten after the correction: still nothing bought, still marked
    expect(estimateStock([], [{ date: "2026-10-02", amount: 50 }], pkg(112), TODAY, adj)?.markedFinished).toBe(true);
    // Bought (and eaten up) after it: finished by the count, no longer by the owner
    const after = estimateStock([buy("2026-10-02")], [{ date: "2026-10-02", amount: 112, createdAt: 20 }], pkg(112), TODAY, adj);
    expect(after).toMatchObject({ amount: 0, markedFinished: false });
    // A correction that is not "finished"
    expect(estimateStock([], [], pkg(112), TODAY, { ...adj, amount: 50 })?.markedFinished).toBe(false);
  });
});

describe("foodStock", () => {
  const s = (amount: number, over: Partial<{ estimated: boolean; since: string; corrected: boolean; markedFinished: boolean }> = {}) => ({
    amount,
    estimated: false,
    since: "2026-10-01",
    corrected: false,
    markedFinished: false,
    ...over,
  });

  it("adds up the variants the count covers: 400 + 300 = 700, estimated if any is, from the earliest", () => {
    expect(foodStock([{ stock: s(400), counted: true }, { stock: s(300, { estimated: true, since: "2026-09-29" }), counted: true }])).toEqual(
      s(700, { estimated: true, since: "2026-09-29" }),
    );
  });

  it("ignores a variant never bought nor corrected; unknown if a counted one is; null if none counts", () => {
    expect(foodStock([{ stock: s(400), counted: true }, { stock: null, counted: false }])?.amount).toBe(400);
    expect(foodStock([{ stock: s(400), counted: true }, { stock: null, counted: true }])).toBeNull();
    expect(foodStock([{ stock: null, counted: false }])).toBeNull();
  });

  it("marked finished only when nothing is left and a variant was marked so", () => {
    expect(foodStock([{ stock: s(0, { corrected: true, markedFinished: true }), counted: true }, { stock: s(0), counted: true }])?.markedFinished).toBe(true);
    expect(foodStock([{ stock: s(0, { corrected: true, markedFinished: true }), counted: true }, { stock: s(500), counted: true }])?.markedFinished).toBe(false);
  });
});
