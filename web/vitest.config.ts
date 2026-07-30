import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

/**
 * 前端测试单独一份配置，不并进 vite.config.ts。
 *
 * 那份配置里带着开发服务器的端口和 /api 代理，跑测试时一样都用不上；
 * 混在一起之后，改代理会连带影响测试环境，而两者本来毫无关系。
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.tsx', 'test/**/*.test.ts'],
    css: false,
  },
})
