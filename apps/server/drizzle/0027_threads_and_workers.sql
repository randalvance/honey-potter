ALTER TABLE `chats` ADD `kind` text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
ALTER TABLE `chats` ADD `parent_thread_id` text REFERENCES chats(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `chats` ADD `worker_reported_at` text;--> statement-breakpoint
CREATE INDEX `chats_parent_thread` ON `chats` (`parent_thread_id`);