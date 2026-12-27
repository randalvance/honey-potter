ALTER TABLE `curator_passes` ADD `cost_usd` real;--> statement-breakpoint
ALTER TABLE `curator_passes` ADD `input_tokens` integer;--> statement-breakpoint
ALTER TABLE `curator_passes` ADD `output_tokens` integer;--> statement-breakpoint
ALTER TABLE `curator_passes` ADD `cache_read_tokens` integer;--> statement-breakpoint
ALTER TABLE `curator_passes` ADD `cache_creation_tokens` integer;--> statement-breakpoint
ALTER TABLE `factory_settings` ADD `daily_budget_usd` real;--> statement-breakpoint
ALTER TABLE `factory_settings` ADD `budget_override_day` text;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `cost_usd` real;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `input_tokens` integer;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `output_tokens` integer;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `cache_read_tokens` integer;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `cache_creation_tokens` integer;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `usage_at` text;