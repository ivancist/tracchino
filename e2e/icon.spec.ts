import { expect, test } from "@playwright/test";

// The app icon: favicon, Apple home-screen icon and the PWA manifest with its icons are served as files (not the SPA page).
test("icona dell'app: favicon, icona iOS e manifest con le sue icone", async ({ page, request }) => {
  await page.goto("/");
  const href = (sel: string) => page.locator(sel).getAttribute("href");
  for (const path of [await href('link[rel="icon"]'), await href('link[rel="apple-touch-icon"]')]) {
    const res = await request.get(path!);
    expect(res.status(), path!).toBe(200);
    expect(res.headers()["content-type"]).toContain("image/png");
  }
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("crossorigin", "use-credentials");
  const manifest = await (await request.get((await href('link[rel="manifest"]'))!)).json();
  expect(manifest).toMatchObject({ name: "Tracchino", display: "standalone", start_url: "/" });
  expect(manifest.icons.map((i: { sizes: string; purpose: string }) => `${i.sizes} ${i.purpose}`)).toEqual(["192x192 any", "512x512 any", "512x512 maskable"]);
  for (const icon of manifest.icons as { src: string }[]) {
    const res = await request.get(icon.src);
    expect(res.status(), icon.src).toBe(200);
    expect(res.headers()["content-type"]).toContain("image/png");
  }
});
