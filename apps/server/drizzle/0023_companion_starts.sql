CREATE TABLE `factory_companion_starts` (
	`factory_id` text NOT NULL,
	`task_id` text NOT NULL,
	`at` text NOT NULL,
	PRIMARY KEY(`factory_id`, `task_id`),
	FOREIGN KEY (`factory_id`) REFERENCES `factories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
