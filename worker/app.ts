import { Hono } from "hono";
import { toHttpError } from "./http";
import { accessAuth, remoteKeySet, sameOriginOnly, type AuthVariables, type KeySetFactory } from "./middleware/auth";
import { analysisRoutes } from "./routes/analysis";
import { chainRoutes } from "./routes/chains";
import { diaryRoutes } from "./routes/diary";
import { createFoodRoutes } from "./routes/foods";
import { meRoutes } from "./routes/me";
import { createOffRoutes } from "./routes/off";
import { portionRoutes, productPortionRoutes } from "./routes/portions";
import { productRoutes } from "./routes/products";
import { receiptRoutes } from "./routes/receipts";
import { createScanRoutes, type AiFactory } from "./routes/scan";
import { createGemini } from "./services/ai/gemini";
import { pantryRoutes, shoppingListRoutes } from "./routes/shopping";
import { statsRoutes } from "./routes/stats";
import { storeRoutes } from "./routes/stores";

export type AppEnv = { Bindings: Env; Variables: AuthVariables };

/** Production AI: Gemini when its key is configured, otherwise scanning is disabled (503). */
const geminiFromEnv: AiFactory = (env) =>
  env.GEMINI_API_KEY ? createGemini({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL }) : null;

export function createApp(options: { keySet?: KeySetFactory; ai?: AiFactory; offFetch?: typeof fetch } = {}) {
  const app = new Hono<AppEnv>().basePath("/api");

  // Must stay first: no cross-site writes, and every /api route is authenticated.
  app.use("*", sameOriginOnly());
  app.use("*", accessAuth(options.keySet ?? remoteKeySet));

  app.route("/me", meRoutes);
  app.route("/chains", chainRoutes);
  app.route("/stores", storeRoutes);
  app.route("/foods", createFoodRoutes(options.ai ?? geminiFromEnv));
  app.route("/products", productRoutes);
  app.route("/products", productPortionRoutes);
  app.route("/portions", portionRoutes);
  app.route("/diary", diaryRoutes);
  app.route("/analysis", analysisRoutes);
  app.route("/receipts/scan", createScanRoutes(options.ai ?? geminiFromEnv));
  app.route("/receipts", receiptRoutes);
  app.route("/stats", statsRoutes);
  app.route("/shopping-list", shoppingListRoutes);
  app.route("/pantry", pantryRoutes);
  app.route("/off", createOffRoutes(options.offFetch));

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    const httpError = toHttpError(err);
    if (httpError) return c.json(httpError.body, httpError.status);
    // Message only: the full error can carry SQL and bound values into Workers logs.
    console.error(`unhandled error on ${c.req.method} ${c.req.path}:`, err instanceof Error ? err.message.slice(0, 200) : "unknown");
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
