import { expect, test } from "@playwright/test";
import type { ReceiptDetail } from "../shared/api";

// A receipt split among 3 people, one line only mine. Dates 1935–1945 (other specs use other years); unique tag, cleaned up.
const uniqueTag = (project: string) => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}${project}`;
const euro = (s: string) => new RegExp(`${s}\\s€`);

test("spesa divisa: 3 persone, una riga solo mia → la mia parte nello scontrino e nell'elenco", async ({ page, request }, info) => {
  const tag = uniqueTag(info.project.name);
  const date = `19${35 + Math.floor(Math.random() * 11)}-0${1 + Math.floor(Math.random() * 9)}-1${Math.floor(Math.random() * 9)}`;
  const created = { receipts: [] as number[], products: [] as number[] };
  const post = async (path: string, data: unknown) => {
    const res = await request.post(path, { data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return ((await res.json()) as { id: number }).id;
  };

  try {
    const chain = `E2E Divisa ${tag}`;
    const chainId = await post("/api/chains", { name: chain });
    await post("/api/stores", { chainId, name: "Centro" });
    const pasta = `Pasta ${tag}`;
    const beer = `Birra ${tag}`;
    created.products.push(
      await post("/api/products", { name: pasta, unit: "g", packageAmount: 500 }),
      await post("/api/products", { name: beer, unit: "ml", packageAmount: 330 }),
    );

    await page.goto("/scontrini/nuovo");
    await page.getByLabel("Negozio", { exact: true }).selectOption({ label: `${chain} · Centro` });
    await page.getByLabel("Data", { exact: true }).fill(date);
    for (const [i, name, price] of [[1, pasta, "3,00"], [2, beer, "2,00"]] as const) {
      if (i > 1) await page.getByRole("button", { name: "+ Aggiungi prodotto" }).click();
      await page.getByRole("combobox", { name: `Prodotto riga ${i}` }).fill(name);
      await page.getByRole("option", { name: new RegExp(name) }).first().click();
      await page.getByLabel(`Prezzo riga ${i}`).fill(price);
    }
    // Not split: no share shown, no per-line choice
    await expect(page.getByTestId("receipt-my-share")).toHaveCount(0);
    await expect(page.getByLabel("Persone riga 1")).toHaveCount(0);

    await page.getByLabel("Persone che dividono la spesa").selectOption({ label: "3 persone" });
    await expect(page.getByLabel("Persone riga 1")).toHaveValue("3");
    await page.getByLabel("Persone riga 2").selectOption({ label: "Solo mio" });
    const line1 = page.getByTestId("receipt-line").nth(0);
    await expect(line1).toContainText(/la mia parte 1,00\s€ \(÷3\)/);
    // The price stays what was paid: 3,00 € = 6,00 €/kg
    await expect(line1).toContainText(/6,00\s€\/kg/);
    await expect(page.getByTestId("receipt-line").nth(1)).not.toContainText("la mia parte");
    // Total 5,00; mine 3,00 / 3 + 2,00 = 3,00
    await expect(page.getByTestId("receipt-total")).toHaveText(euro("5,00"));
    await expect(page.getByTestId("receipt-my-share")).toHaveText(/la mia parte 3,00\s€/);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, "no horizontal scroll").toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath("receipt-split.png"), fullPage: true });

    await page.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(page).toHaveURL(/\/spesa\/scontrini$/);

    const list = (await (await request.get(`/api/receipts?from=${date}&to=${date}`)).json()) as ReceiptDetail[];
    const saved = list.filter((r) => r.chainName === chain);
    expect(saved).toHaveLength(1);
    created.receipts.push(saved[0]!.id);
    expect([saved[0]!.totalCents, saved[0]!.myShareCents, saved[0]!.splitCount]).toEqual([500, 300, 3]);

    // Reopened: the split and the per-line choice are kept
    await page.goto(`/scontrini/${saved[0]!.id}`);
    await expect(page.getByLabel("Persone che dividono la spesa")).toHaveValue("3");
    await expect(page.getByLabel("Persone riga 1")).toHaveValue("3");
    await expect(page.getByLabel("Persone riga 2")).toHaveValue("1");
    await expect(page.getByTestId("receipt-my-share")).toHaveText(/la mia parte 3,00\s€/);
  } finally {
    for (const id of created.receipts) await request.delete(`/api/receipts/${id}`);
    for (const id of created.products) await request.delete(`/api/products/${id}`);
  }
});
