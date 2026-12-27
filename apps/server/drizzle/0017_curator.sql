CREATE TABLE `curator_passes` (
	`id` text PRIMARY KEY NOT NULL,
	`factory_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`started_at` text NOT NULL,
	`ended_at` text,
	`state` text NOT NULL,
	`failure` text,
	`fingerprint` text NOT NULL,
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `factory_curators` (
	`factory_id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`every_minutes` integer NOT NULL,
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `factory_holds` (
	`factory_id` text NOT NULL,
	`task_id` text NOT NULL,
	`reason` text NOT NULL,
	`held_at` text NOT NULL,
	`released_at` text,
	PRIMARY KEY(`factory_id`, `task_id`),
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `factory_ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`factory_id` text NOT NULL,
	`at` text NOT NULL,
	`agent_id` text,
	`agent_name` text,
	`task_id` text,
	`change` text NOT NULL,
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `factory_task_sizes` (
	`factory_id` text NOT NULL,
	`task_id` text NOT NULL,
	`size` text NOT NULL,
	`reason` text NOT NULL,
	`at` text NOT NULL,
	PRIMARY KEY(`factory_id`, `task_id`),
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `factory_queue_ranks` ADD `by_owner` integer DEFAULT true NOT NULL;