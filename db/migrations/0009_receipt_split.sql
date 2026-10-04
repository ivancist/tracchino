ALTER TABLE `receipt_items` ADD `split_count` integer;--> statement-breakpoint
ALTER TABLE `receipts` ADD `split_count` integer DEFAULT 1 NOT NULL;