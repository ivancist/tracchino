-- Foods and variants (PLAN phase 8): every product becomes a variant of a food. Nutrition and the average piece weight
-- move to the food; a variant keeps its own only when they differ (`own_values`). Hand-written: renames instead of
-- rebuilding `products` (a rebuild would cascade-delete portions, aliases and list items on D1).

-- Groups become foods; the reference follows the rename.
ALTER TABLE `product_groups` RENAME TO `foods`;--> statement-breakpoint
ALTER TABLE `products` RENAME COLUMN `group_id` TO `food_id`;--> statement-breakpoint
DROP INDEX `products_group_idx`;--> statement-breakpoint
CREATE INDEX `products_food_idx` ON `products` (`food_id`);--> statement-breakpoint
ALTER TABLE `foods` ADD `avg_piece_amount` integer;--> statement-breakpoint
ALTER TABLE `foods` ADD `kcal_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `protein_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `fat_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `carbs_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `sugars_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `saturated_fat_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `fiber_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `salt_100` real;--> statement-breakpoint
ALTER TABLE `foods` ADD `nutrition_source` text;--> statement-breakpoint
ALTER TABLE `products` ADD `own_values` integer DEFAULT false NOT NULL;--> statement-breakpoint

-- A product without a group gets a food of its own name (an existing food of exactly that name: that one).
INSERT OR IGNORE INTO `foods` (`name`) SELECT `name` FROM `products` WHERE `food_id` IS NULL ORDER BY `id`;--> statement-breakpoint
UPDATE `products` SET `food_id` = (SELECT `id` FROM `foods` WHERE `foods`.`name` = `products`.`name`) WHERE `food_id` IS NULL;--> statement-breakpoint

-- The food's values come from one reference variant: the first with nutrition (else the first); the piece weight from
-- the first variant that has one (bananas: the loose ones' 120 g also serve the Chiquita ones).
UPDATE `foods` SET
  (`kcal_100`, `protein_100`, `fat_100`, `carbs_100`, `sugars_100`, `saturated_fat_100`, `fiber_100`, `salt_100`, `nutrition_source`) =
  (SELECT p.`kcal_100`, p.`protein_100`, p.`fat_100`, p.`carbs_100`, p.`sugars_100`, p.`saturated_fat_100`, p.`fiber_100`, p.`salt_100`, p.`nutrition_source`
     FROM `products` p WHERE p.`food_id` = `foods`.`id` ORDER BY p.`nutrition_source` IS NULL, p.`id` LIMIT 1),
  `avg_piece_amount` =
  (SELECT p.`avg_piece_amount` FROM `products` p WHERE p.`food_id` = `foods`.`id` AND p.`avg_piece_amount` IS NOT NULL ORDER BY p.`id` LIMIT 1);--> statement-breakpoint

-- A variant keeps its own values when it has some that differ from the food's (eggs M vs XL); one without values inherits.
UPDATE `products` SET `own_values` = true
 WHERE EXISTS (
   SELECT 1 FROM `foods` f WHERE f.`id` = `products`.`food_id` AND (
     (`products`.`nutrition_source` IS NOT NULL AND (
        `products`.`kcal_100` IS NOT f.`kcal_100` OR `products`.`protein_100` IS NOT f.`protein_100` OR `products`.`fat_100` IS NOT f.`fat_100`
        OR `products`.`carbs_100` IS NOT f.`carbs_100` OR `products`.`sugars_100` IS NOT f.`sugars_100`
        OR `products`.`saturated_fat_100` IS NOT f.`saturated_fat_100` OR `products`.`fiber_100` IS NOT f.`fiber_100`
        OR `products`.`salt_100` IS NOT f.`salt_100`))
     OR (`products`.`avg_piece_amount` IS NOT NULL AND `products`.`avg_piece_amount` IS NOT f.`avg_piece_amount`)));--> statement-breakpoint
-- An own variant keeps the food's piece weight if it had none, and the food's values if it had none.
UPDATE `products` SET `avg_piece_amount` = (SELECT f.`avg_piece_amount` FROM `foods` f WHERE f.`id` = `products`.`food_id`)
 WHERE `own_values` AND `avg_piece_amount` IS NULL;--> statement-breakpoint
UPDATE `products` SET
  (`kcal_100`, `protein_100`, `fat_100`, `carbs_100`, `sugars_100`, `saturated_fat_100`, `fiber_100`, `salt_100`, `nutrition_source`) =
  (SELECT f.`kcal_100`, f.`protein_100`, f.`fat_100`, f.`carbs_100`, f.`sugars_100`, f.`saturated_fat_100`, f.`fiber_100`, f.`salt_100`, f.`nutrition_source`
     FROM `foods` f WHERE f.`id` = `products`.`food_id`)
 WHERE `own_values` AND `nutrition_source` IS NULL;--> statement-breakpoint
-- Inheriting variants: their own columns are unused, cleared so nothing reads stale copies.
UPDATE `products` SET `avg_piece_amount` = NULL, `kcal_100` = NULL, `protein_100` = NULL, `fat_100` = NULL, `carbs_100` = NULL,
  `sugars_100` = NULL, `saturated_fat_100` = NULL, `fiber_100` = NULL, `salt_100` = NULL, `nutrition_source` = NULL
 WHERE NOT `own_values`;--> statement-breakpoint

-- Foods left without variants (an empty group) go.
DELETE FROM `foods` WHERE `id` NOT IN (SELECT `food_id` FROM `products` WHERE `food_id` IS NOT NULL);--> statement-breakpoint

CREATE VIEW `product_facts` AS select p.id, p.food_id, p.name, p.brand, p.barcode, p.unit, p.package_amount, p.own_values, p.created_at,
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
        from products p left join foods f on f.id = p.food_id;
