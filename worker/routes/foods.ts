import { Hono } from "hono";
import type { Food } from "../../shared/api";
import type { AppEnv } from "../app";

/** /api/foods — foods with their values and how many variants they have. Created, renamed and emptied through products. */
export const foodRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    `select f.id, f.name, count(p.id) as productCount, f.avg_piece_amount as avgPieceAmount,
            f.kcal_100 as kcal100, f.protein_100 as protein100, f.fat_100 as fat100, f.carbs_100 as carbs100,
            f.sugars_100 as sugars100, f.saturated_fat_100 as saturatedFat100, f.fiber_100 as fiber100,
            f.salt_100 as salt100, f.nutrition_source as nutritionSource
       from foods f left join products p on p.food_id = f.id
      group by f.id
      order by f.name collate nocase`,
  ).all<Food>();
  return c.json(results);
});
