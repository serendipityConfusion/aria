# Keep the build steps in package.json. Compatible with macOS GNU Make 3.81.
.DEFAULT_GOAL := build
# Several pnpm scripts regenerate the same desktop runtime and dist directories.
.NOTPARALLEL:

.PHONY: help install build web server registry dev start desktop-prepare desktop-debug desktop desktop-build
.PHONY: lint typecheck test docs-check check test-e2e desktop-test desktop-integration

help: ## 列出可用命令
	@awk -F ':.*## ' '/^[a-z-]+:.*## / { printf "  make %-21s %s\n", $$1, $$2 }' Makefile

install: ## 按锁文件安装工作区依赖
	pnpm install --frozen-lockfile

build: ## 编译整个 pnpm 工作区（默认，不打包 Mac 应用）
	pnpm run build

web: ## 编译 Web 前端及依赖
server: ## 编译服务端及依赖
registry: ## 编译资源中心及依赖
web server registry:
	pnpm --filter "@aria/$@..." run build

dev: ## 编译并启动 Web 服务
	pnpm run dev

start: ## 使用已有构建启动 Web 服务
	pnpm run start

desktop-prepare: ## 编译桌面前端和宿主，准备本机运行环境
	pnpm run desktop:prepare

desktop-debug: desktop-prepare ## 编译 Mac 调试版，不启动
	cd apps/desktop/src-tauri && cargo build --locked

desktop: ## 编译并运行 Mac 调试版
	pnpm run desktop

desktop-build: ## 打包并校验 Mac 版 Aria.app，默认替换项目中的旧包
	pnpm run desktop:build

lint: ## 运行代码规范检查
	pnpm run lint

typecheck: ## 检查工作区和测试代码的类型
	pnpm run typecheck

test: ## 运行工作区单元测试
	pnpm run test

docs-check: ## 检查文档链接、锚点、废弃引用、基线与版本一致
	node docs/check-links.mjs
	node docs/check-consistency.mjs

check: docs-check lint typecheck test ## 依次运行文档检查、代码规范检查、类型检查和单元测试

test-e2e: ## 编译并运行 Playwright 端到端测试
	pnpm run test:e2e

desktop-test: ## 运行 Mac 原生测试
	pnpm run desktop:test

desktop-integration: ## 运行桌面端与服务端的集成测试
	pnpm run test:desktop
