import { expect, test } from "@playwright/test";
import type { Product } from "../shared/api";
import { addDays, todayRome } from "../shared/dates";

// Foods and variants (phase 8): the product form picks the food, shows its shared values and can give a variant its own.
// Everything carries a unique tag and is deleted afterwards (deleting the last variant deletes the food).
const uniqueTag = (project: string) => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}${project}`;

test("alimento: varianti con i valori dell'alimento, una con valori propri; nuova variante dall'elenco", async ({ page, request }, info) => {
  const tag = uniqueTag(info.project.name);
  const food = `Yogurt greco ${tag}`;
  const created: number[] = [];
  const post = async (data: unknown) => {
    const res = await request.post("/api/products", { data });
    expect(res.ok(), await res.text()).toBe(true);
    const { id } = (await res.json()) as { id: number };
    created.push(id);
    return id;
  };
  const get = async (id: number) => (await (await request.get(`/api/products/${id}`)).json()) as Product;

  try {
    const neogal = await post({ name: `Yogurt ${tag}`, brand: "Neogal", unit: "g", packageAmount: 1000, foodName: food, kcal100: 97, protein100: 9 });
    const fage = await post({ name: `Yogurt ${tag}`, brand: "Fage", unit: "g", packageAmount: 500, foodName: food });

    // The Fage variant shows the food's values, shared with the other variant
    await page.goto(`/prodotti/${fage}`);
    await expect(page.getByLabel("Alimento", { exact: true })).toHaveValue(String((await get(fage)).foodId));
    await expect(page.getByLabel("Nome dell'alimento")).toHaveValue(food);
    const scope = page.getByTestId("values-scope");
    await expect(scope).toContainText(`Quelli di «${food}». Se ne scrivi uno, valgono solo per questo prodotto.`);
    await expect(page.getByLabel("kcal")).toHaveValue("97");

    // Typing a value makes it the Fage's own: the other variant keeps the food's
    await page.getByLabel("kcal").fill("57");
    await expect(scope).toContainText(`Solo per questo prodotto: gli altri prodotti «${food}» non cambiano.`);
    await page.getByRole("button", { name: "Salva prodotto" }).click();
    await expect.poll(async () => (await get(fage)).kcal100).toBe(57);
    expect(await get(fage)).toMatchObject({ ownValues: true, protein100: 9 });
    expect(await get(neogal)).toMatchObject({ ownValues: false, kcal100: 97 });

    // The food's values change only on request: back to them, then "Modifica per tutti"
    await page.goto(`/prodotti/${fage}`);
    await expect(page.getByLabel("kcal")).toHaveValue("57");
    await scope.getByRole("button", { name: "Usa quelli dell'alimento" }).click();
    await expect(page.getByLabel("kcal")).toHaveValue("97");
    await scope.getByRole("button", { name: "Modifica per tutti i prodotti" }).click();
    await expect(scope).toContainText(`Stai modificando i valori di «${food}»`);
    await page.getByLabel("kcal").fill("98");
    await page.getByRole("button", { name: "Salva prodotto" }).click();
    await expect.poll(async () => (await get(neogal)).kcal100).toBe(98);
    expect(await get(fage)).toMatchObject({ ownValues: false, kcal100: 98 });

    // A new product picks the food from the list: its values fill the form
    await page.goto("/prodotti/nuovo");
    await page.getByLabel("Nome", { exact: true }).fill(`Yogurt ${tag}`);
    await page.getByLabel("Marca").fill("Lidl");
    await page.getByLabel("Alimento", { exact: true }).selectOption({ label: food });
    await expect(page.getByLabel("Nome dell'alimento")).toHaveValue(food);
    await expect(page.getByLabel("kcal")).toHaveValue("98");
    if (info.project.name === "mobile") {
      await page.setViewportSize({ width: 360, height: 780 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, "no horizontal scroll at 360 px").toBeLessThanOrEqual(0);
    }
    await page.screenshot({ path: info.outputPath("new-variant.png"), fullPage: true });
    await page.getByRole("button", { name: "Salva prodotto" }).click();
    await expect(page).not.toHaveURL(/\/nuovo$/);
    const lidl = (await (await request.get("/api/products")).json() as Product[]).find((p) => p.brand === "Lidl" && p.name === `Yogurt ${tag}`)!;
    created.push(lidl.id);
    expect(lidl).toMatchObject({ foodName: food, variantCount: 3, ownValues: false, kcal100: 98 });

    // A new product of the food found on Open Food Facts (faked): its label is its own, the food's stay
    const code = "4006381333931";
    await page.route("**/api/off/*", (route) =>
      route.fulfill({
        json: {
          existingProductId: null,
          prefill: {
            barcode: code,
            name: `Yogurt ${tag} OFF`,
            brand: "Coop",
            unit: "g",
            packageAmount: 500,
            nutrition: { kcal100: 60, protein100: 10, fat100: 0.5, saturatedFat100: null, carbs100: 4, sugars100: 4, fiber100: null, salt100: 0.1 },
            warnings: [],
          },
        },
      }),
    );
    await page.goto("/prodotti/nuovo");
    await page.getByLabel("Nome", { exact: true }).fill(`Yogurt ${tag} OFF`);
    await page.getByLabel("Alimento", { exact: true }).selectOption({ label: food });
    await expect(page.getByLabel("kcal")).toHaveValue("98");
    await page.getByLabel("Codice a barre", { exact: true }).fill(code);
    await page.getByRole("button", { name: "Cerca su Open Food Facts" }).click();
    await expect(page.getByLabel("kcal")).toHaveValue("60");
    await expect(scope).toContainText("Solo per questo prodotto");
    await page.getByRole("button", { name: "Salva prodotto" }).click();
    await expect(page).not.toHaveURL(/\/nuovo$/);
    const coop = (await (await request.get("/api/products")).json() as Product[]).find((p) => p.name === `Yogurt ${tag} OFF`)!;
    created.push(coop.id);
    expect(coop).toMatchObject({ foodName: food, ownValues: true, kcal100: 60, protein100: 10, nutritionSource: "off" });
    expect(await get(neogal)).toMatchObject({ kcal100: 98, protein100: 9 });
  } finally {
    for (const id of created) await request.delete(`/api/products/${id}`);
  }
});

test("prodotti uguali: proposta dell'AI (finta) → unione con un escluso; un'altra rifiutata", async ({ page, request }, info) => {
  const tag = uniqueTag(info.project.name);
  const created: number[] = [];
  const post = async (data: Record<string, unknown>) => {
    const res = await request.post("/api/products", { data });
    expect(res.ok(), await res.text()).toBe(true);
    const { id } = (await res.json()) as { id: number };
    created.push(id);
    return (await (await request.get(`/api/products/${id}`)).json()) as Product;
  };

  try {
    const pb = await post({ name: `Peanut butter ${tag}`, brand: "Lidl", unit: "g", kcal100: 658 });
    const crema = await post({ name: `Crema di arachidi ${tag}`, brand: "rossotono", unit: "g", kcal100: 614 });
    const nutella = await post({ name: `Nutella ${tag}`, unit: "g", kcal100: 539 });
    const fiocchi = await post({ name: `Fiocchi d'avena ${tag}`, unit: "g" });
    const avena = await post({ name: `Avena ${tag}`, unit: "g" });
    const proposals = [
      {
        name: `Crema di arachidi ${tag}`,
        foods: [pb, crema, nutella].map((p) => ({ id: p.foodId, name: p.foodName, products: [{ id: p.id, name: p.name, brand: p.brand }] })),
      },
      {
        name: `Avena ${tag}`,
        foods: [fiocchi, avena].map((p) => ({ id: p.foodId, name: p.foodName, products: [{ id: p.id, name: p.name, brand: p.brand }] })),
      },
    ];
    // The model is faked: what it would propose, for this run's foods only
    await page.route("**/api/foods/proposals", (route) => route.fulfill({ json: proposals }));

    await page.goto("/prodotti");
    const section = page.getByTestId("food-proposals");
    await section.getByRole("button", { name: "Cerca prodotti da unire" }).click();
    const first = section.getByTestId("food-proposal").filter({ hasText: `Peanut butter ${tag}` });
    await expect(first.getByLabel("Nome dell'alimento")).toHaveValue(`Crema di arachidi ${tag}`);
    await expect(first).toContainText(`Peanut butter ${tag} · Lidl`);
    // Nutella is not the same: left out
    await first.getByLabel(new RegExp(`^Nutella ${tag}`)).uncheck();
    await expect(first.getByRole("button", { name: "Unisci 2" })).toBeEnabled();
    if (info.project.name === "mobile") {
      await page.setViewportSize({ width: 360, height: 780 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, "no horizontal scroll at 360 px").toBeLessThanOrEqual(0);
    }
    await section.screenshot({ path: info.outputPath("proposals.png") });
    await first.getByRole("button", { name: "Unisci 2" }).click();
    await expect(first).toHaveCount(0);

    const after = async (p: Product) => (await (await request.get(`/api/products/${p.id}`)).json()) as Product;
    // One food, each keeping its own label values; Nutella untouched
    expect(await after(pb)).toMatchObject({ foodName: `Crema di arachidi ${tag}`, variantCount: 2, kcal100: 658 });
    expect(await after(crema)).toMatchObject({ foodName: `Crema di arachidi ${tag}`, variantCount: 2, kcal100: 614 });
    expect(await after(nutella)).toMatchObject({ foodName: `Nutella ${tag}`, variantCount: 1 });

    // The other proposal turned down: gone, and the foods stay apart
    const second = section.getByTestId("food-proposal").filter({ hasText: `Fiocchi d'avena ${tag}` });
    await second.getByRole("button", { name: "Non sono lo stesso alimento" }).click();
    await expect(second).toHaveCount(0);
    expect((await after(fiocchi)).foodId).not.toBe((await after(avena)).foodId);
  } finally {
    for (const id of created) await request.delete(`/api/products/${id}`);
  }
});

test("diario e scontrino: prodotti raggruppati per alimento, con la scorta; avviso se finito, con l'altra marca da usare", async ({ page, request }, info) => {
  const tag = uniqueTag(info.project.name);
  const food = `Yogurt greco ${tag}`;
  const today = todayRome();
  const created = { products: [] as number[], receipts: [] as number[], diary: [] as number[] };
  const post = async (path: string, data: unknown) => {
    const res = await request.post(path, { data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return ((await res.json()) as { id: number }).id;
  };

  try {
    const a = await post("/api/products", { name: `Yogurt ${tag}`, brand: "Marca A", unit: "g", packageAmount: 500, foodName: food });
    const b = await post("/api/products", { name: `Yogurt ${tag}`, brand: "Marca B", unit: "g", packageAmount: 500, foodName: food });
    created.products.push(a, b);
    const chainId = await post("/api/chains", { name: `E2E Alimenti ${tag}` });
    const storeId = await post("/api/stores", { chainId, name: "Centro" });
    created.receipts.push(await post("/api/receipts", { storeId, date: addDays(today, -3), items: [{ productId: a, priceFullCents: 250, packages: 1 }] }));
    created.receipts.push(await post("/api/receipts", { storeId, date: addDays(today, -1), items: [{ productId: b, priceFullCents: 230, packages: 1 }] }));
    // Brand A eaten up: finished; brand B untouched: 500 g
    created.diary.push(await post("/api/diary", { date: addDays(today, -2), meal: "colazione", productId: a, amount: 500 }));

    await page.goto(`/diario?data=${today}`);
    await page.getByRole("button", { name: "+ Aggiungi a colazione" }).click();
    const dialog = page.getByRole("dialog", { name: "Aggiungi a colazione" });
    await dialog.getByLabel("Alimento").fill(food);
    const group = dialog.getByRole("group", { name: food });
    await expect(group.getByRole("option")).toHaveCount(2);
    await expect(group.getByRole("option", { name: /Marca A/ })).toContainText("Finito");
    await expect(group.getByRole("option", { name: /Marca B/ })).toContainText("500 g");
    await page.screenshot({ path: info.outputPath("grouped-picker.png") });

    // Picking the finished one: a warning (not blocking) offers brand B
    await group.getByRole("option", { name: /Marca A/ }).click();
    const warning = dialog.getByTestId("finished-warning");
    await expect(warning).toContainText(`«Yogurt ${tag} (Marca A)» risulta finito`);
    await warning.getByRole("button", { name: `Usa Yogurt ${tag} (Marca B) (500 g)` }).click();
    await expect(dialog.getByLabel("Alimento")).toHaveValue(`Yogurt ${tag} · Marca B`);
    await expect(warning).toHaveCount(0);

    // Receipt: grouped too
    await page.goto("/scontrini/nuovo");
    await page.getByRole("combobox", { name: "Prodotto riga 1" }).fill(food);
    const receiptGroup = page.getByRole("group", { name: food });
    await expect(receiptGroup.getByRole("option")).toHaveCount(2);
    await expect(receiptGroup.getByText(food, { exact: true })).toBeVisible(); // the food's heading
    // Grouping only: no stock next to the products, how often they were bought instead
    await expect(receiptGroup).not.toContainText("Finito");
    await expect(receiptGroup).not.toContainText("500 g");
    await expect(receiptGroup.getByRole("option", { name: /Marca A/ })).toContainText("1×");
  } finally {
    for (const id of created.receipts) await request.delete(`/api/receipts/${id}`);
    for (const id of created.diary) await request.delete(`/api/diary/${id}`);
    for (const id of created.products) await request.delete(`/api/products/${id}`);
  }
});
