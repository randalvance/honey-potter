set -eu
sudo chown node:node node_modules apps/server/node_modules apps/web/node_modules apps/prototype/node_modules libs/ui/node_modules
git config --global credential.helper '!gh auth git-credential'
pnpm install --frozen-lockfile
