import { expect, test } from "@playwright/test";
import type { Product } from "../shared/api";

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
    await expect(scope.getByLabel(`Uguali per tutti i prodotti «${food}» (2)`)).toBeChecked();
    await expect(scope).toContainText(`Se li modifichi, cambiano per tutti e 2 i prodotti «${food}».`);
    await expect(page.getByLabel("kcal")).toHaveValue("97");

    // Own values for Fage: the other variant keeps the food's
    await scope.getByLabel("Solo per questo prodotto").check();
    await expect(scope).toContainText(`Gli altri prodotti «${food}» non cambiano.`);
    await page.getByLabel("kcal").fill("57");
    await page.getByRole("button", { name: "Salva prodotto" }).click();
    await expect.poll(async () => (await get(fage)).kcal100).toBe(57);
    expect(await get(fage)).toMatchObject({ ownValues: true, protein100: 9 });
    expect(await get(neogal)).toMatchObject({ ownValues: false, kcal100: 97 });

    // A new product picks the food from the list: its values fill the form
    await page.goto("/prodotti/nuovo");
    await page.getByLabel("Nome", { exact: true }).fill(`Yogurt ${tag}`);
    await page.getByLabel("Marca").fill("Lidl");
    await page.getByLabel("Alimento", { exact: true }).selectOption({ label: food });
    await expect(page.getByLabel("Nome dell'alimento")).toHaveValue(food);
    await expect(page.getByLabel("kcal")).toHaveValue("97");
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
    expect(lidl).toMatchObject({ foodName: food, variantCount: 3, ownValues: false, kcal100: 97 });
  } finally {
    for (const id of created) await request.delete(`/api/products/${id}`);
  }
});
