CREATE TABLE `food_merge_rejections` (
	`food_a` integer NOT NULL,
	`food_b` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`food_a`, `food_b`),
	FOREIGN KEY (`food_a`) REFERENCES `foods`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`food_b`) REFERENCES `foods`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "food_merge_rejections_order_chk" CHECK("food_merge_rejections"."food_a" < "food_merge_rejections"."food_b")
);
--> statement-breakpoint
CREATE INDEX `food_merge_rejections_b_idx` ON `food_merge_rejections` (`food_b`);--> statement-breakpoint
ALTER TABLE `ai_usage` ADD `proposals` integer DEFAULT 0 NOT NULL;