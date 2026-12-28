CREATE TABLE `playbooks` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`fits` text NOT NULL,
	`workflow_id` text NOT NULL,
	`briefs` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `playbooks_name` ON `playbooks` (lower("name"));--> statement-breakpoint
ALTER TABLE `factories` ADD `default_playbook_id` text DEFAULT '1c7e4a2b-9d3f-4b8e-a1c5-6f2d8e4b9a10' NOT NULL;--> statement-breakpoint
ALTER TABLE `run_steps` ADD `playbook_brief` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `playbook_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `playbook_name` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `playbook_briefs` text;