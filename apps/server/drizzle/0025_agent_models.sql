CREATE TABLE `app_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`default_model` text,
	CONSTRAINT "app_settings_one_row" CHECK("app_settings"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE `agents` ADD `model` text;--> statement-breakpoint
ALTER TABLE `chat_messages` ADD `model` text;--> statement-breakpoint
ALTER TABLE `curator_passes` ADD `model` text;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `model` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `model` text;