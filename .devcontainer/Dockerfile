FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

ARG TARGETARCH
ARG PNPM_VERSION=10.34.5
ARG PLAYWRIGHT_VERSION=1.65.2
ARG GH_VERSION=2.108.0

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
	XDG_CACHE_HOME=/tmp/.cache \
	XDG_CONFIG_HOME=/tmp/.config \
	XDG_DATA_HOME=/tmp/.local/share \
	XDG_STATE_HOME=/tmp/.local/state \
	npm_config_cache=/tmp/.npm \
	npm_config_store_dir=/tmp/.pnpm-store

RUN set -eu; \
	apt-get update; \
	apt-get install --yes --no-install-recommends \
		bubblewrap \
		build-essential \
		ca-certificates \
		curl \
		git \
		python3 \
		socat \
		sudo; \
	arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
	case "${arch}" in \
		amd64) gh_sha='76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f' ;; \
		arm64) gh_sha='dc79baf37de1cd59e48ea51176ab2e2f86822da14fc1f7aec7a9c5f6792843ac' ;; \
		*) echo "Unsupported architecture: ${arch}" >&2; exit 1 ;; \
	esac; \
	deb="/tmp/gh_${GH_VERSION}_linux_${arch}.deb"; \
	curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.deb" -o "${deb}"; \
	echo "${gh_sha}  ${deb}" | sha256sum -c -; \
	dpkg -i "${deb}"; \
	rm -f "${deb}"; \
	echo 'node ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/node; \
	chmod 0440 /etc/sudoers.d/node; \
	git config --system --add safe.directory '*'; \
	rm -rf /var/lib/apt/lists/*

RUN set -eu; \
	npm install --global --no-audit --no-fund "pnpm@${PNPM_VERSION}"; \
	npm cache clean --force; \
	mkdir -p /tmp/pw; \
	printf '{}\n' > /tmp/pw/package.json; \
	printf 'minimumReleaseAge: 10080\n' > /tmp/pw/pnpm-workspace.yaml; \
	pnpm --dir /tmp/pw add --save-exact "playwright-core@${PLAYWRIGHT_VERSION}"; \
	/tmp/pw/node_modules/.bin/playwright-core install --with-deps chromium; \
	chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}"; \
	rm -rf /tmp/pw /tmp/.cache /tmp/.config /tmp/.local /tmp/.npm /tmp/.pnpm-store /root/.cache /root/.local /root/.npm /var/lib/apt/lists/*

USER node
