import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globals: true,
    testTimeout: 30000,
    environment: 'node',
    // worker.test.ts 的 beforeAll 会调 wrangler 打包，并行跑时与 vitest 的 ssr 临时缓存写冲突（EPERM），故串行。
    fileParallelism: false,
  },
})
