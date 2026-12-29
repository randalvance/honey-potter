ALTER TABLE `projects` ADD `runs_can_install_packages` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `allow_npm_install_scripts` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `setup_command` text;