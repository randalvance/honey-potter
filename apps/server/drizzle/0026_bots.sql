-- Hand-written migration (replacing drizzle-kit's table rebuilds) so every existing row,
-- foreign key child (chat_messages, run_parts, factory children), and model choice survives intact.
ALTER TABLE `agents` RENAME TO `bots`;--> statement-breakpoint
DROP INDEX `agents_name`;--> statement-breakpoint
CREATE UNIQUE INDEX `bots_name` ON `bots` (lower("name"));--> statement-breakpoint
ALTER TABLE `bots` ADD COLUMN `soul` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `bots` ADD COLUMN `home_project_id` text REFERENCES `projects`(`id`) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `bots` ADD COLUMN `avatar_file` text;--> statement-breakpoint
ALTER TABLE `bots` ADD COLUMN `avatar_media_type` text;--> statement-breakpoint
ALTER TABLE `companion` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
DROP INDEX `memory_notes_name`;--> statement-breakpoint
ALTER TABLE `memory_notes` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `memory_notes` ADD COLUMN `source` text DEFAULT 'user' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `memory_notes_name` ON `memory_notes` (`bot_id`, lower("name"));--> statement-breakpoint
ALTER TABLE `tasks` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
UPDATE `task_events` SET `data` = json_set(json_remove(`data`, '$.agent'), '$.bot', json_extract(`data`, '$.agent')) WHERE `kind` IN ('assigned', 'unassigned') AND json_extract(`data`, '$.agent') IS NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `runs` RENAME COLUMN "agent_name" TO "bot_name";--> statement-breakpoint
ALTER TABLE `run_steps` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `run_steps` RENAME COLUMN "agent_name" TO "bot_name";--> statement-breakpoint
CREATE TABLE `__new_chats` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`bot_kind` text NOT NULL,
	`bot_id` text,
	`bot_name` text,
	`project_id` text,
	`repo_kind` text,
	`repo_key` text,
	`repo_default_branch` text,
	`claude_session_id` text,
	`status` text NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "chat_bot_columns" CHECK((bot_kind = 'companion' and bot_id is null and bot_name is null)
			or (bot_kind = 'bot' and bot_id is not null and bot_name is not null)),
	CONSTRAINT "chat_repo_columns" CHECK((repo_kind is null and repo_key is null and repo_default_branch is null)
			or (repo_kind is not null and repo_key is not null and repo_default_branch is not null))
);--> statement-breakpoint
INSERT INTO `__new_chats`("id", "title", "bot_kind", "bot_id", "bot_name", "project_id", "repo_kind", "repo_key", "repo_default_branch", "claude_session_id", "status", "error", "created_at", "updated_at") SELECT "id", "title", CASE "agent_kind" WHEN 'agent' THEN 'bot' ELSE "agent_kind" END, "agent_id", "agent_name", "project_id", "repo_kind", "repo_key", "repo_default_branch", "claude_session_id", "status", "error", "created_at", "updated_at" FROM `chats`;--> statement-breakpoint
CREATE TABLE `__kept_chat_messages` AS SELECT rowid AS "kept_rowid", * FROM `chat_messages`;--> statement-breakpoint
DROP TABLE `chats`;--> statement-breakpoint
ALTER TABLE `__new_chats` RENAME TO `chats`;--> statement-breakpoint
INSERT INTO `chat_messages`(rowid, "id", "chat_id", "role", "parts", "status", "model", "created_at") SELECT "kept_rowid", "id", "chat_id", "role", "parts", "status", "model", "created_at" FROM `__kept_chat_messages`;--> statement-breakpoint
DROP TABLE `__kept_chat_messages`;--> statement-breakpoint
CREATE INDEX `chats_running` ON `chats` (`status`) WHERE status = 'running';--> statement-breakpoint
CREATE INDEX `chats_updated` ON `chats` (`updated_at`);--> statement-breakpoint
UPDATE `factories` SET `trust_profile` = 'bot' WHERE `trust_profile` = 'agent';--> statement-breakpoint
ALTER TABLE `factory_step_agents` RENAME TO `factory_step_bots`;--> statement-breakpoint
ALTER TABLE `factory_step_bots` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `factory_curators` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `curator_passes` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `factory_ledger` RENAME COLUMN "agent_id" TO "bot_id";--> statement-breakpoint
ALTER TABLE `factory_ledger` RENAME COLUMN "agent_name" TO "bot_name";--> statement-breakpoint
ALTER TABLE `permission_requests` RENAME COLUMN "agent_name" TO "bot_name";--> statement-breakpoint
ALTER TABLE `permission_decisions` RENAME COLUMN "agent_name" TO "bot_name";--> statement-breakpoint
ALTER TABLE `questions` RENAME COLUMN "agent_name" TO "bot_name";--> statement-breakpoint
UPDATE `events` SET `type` = 'bot.changed', `data` = json_object('botId', json_extract(`data`, '$.agentId')) WHERE `type` = 'agent.changed';--> statement-breakpoint
UPDATE `events` SET `data` = json_set(json_remove(`data`, '$.agentId'), '$.botId', json_extract(`data`, '$.agentId')) WHERE `type` IN ('run.step.started', 'task.assigned') AND json_extract(`data`, '$.agentId') IS NOT NULL;
