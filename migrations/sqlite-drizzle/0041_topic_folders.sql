CREATE TABLE `topic_folder` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `topic_folder_name_unique` ON `topic_folder` (`name`);--> statement-breakpoint
ALTER TABLE `topic` ADD `folder_id` text REFERENCES topic_folder(id);--> statement-breakpoint
CREATE INDEX `topic_folder_id_idx` ON `topic` (`folder_id`);