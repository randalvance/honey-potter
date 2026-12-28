CREATE TABLE `factory_task_playbooks` (
	`factory_id` text NOT NULL,
	`task_id` text NOT NULL,
	`playbook_id` text NOT NULL,
	`by_owner` integer NOT NULL,
	`reason` text,
	`at` text NOT NULL,
	PRIMARY KEY(`factory_id`, `task_id`),
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`playbook_id`) REFERENCES `playbooks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `factories` ADD `playbook_rules` text;