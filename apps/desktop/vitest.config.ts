import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'build-desktop.test.mjs'],
    environment: 'node',
    // 每个数据库测试文件都加载独立的 PGlite WASM 实例。
    maxWorkers: 2,
    testTimeout: 15_000,
  },
})
