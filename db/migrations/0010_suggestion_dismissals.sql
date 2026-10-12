CREATE TABLE `suggestion_dismissals` (
	`product_id` integer PRIMARY KEY NOT NULL,
	`until` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "suggestion_dismissals_until_chk" CHECK("suggestion_dismissals"."until" GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]')
);
