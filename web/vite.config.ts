import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // 端口被占时直接失败，不要顺延。默认行为会滑到 5174——也就是后端的端口，
    // 于是这个 Vite 抢下 [::1]:5174（比后端的 [::]:5174 更具体，优先级更高），
    // 浏览器打开 localhost:5174 看到的是前端、/api 代理又指回自己，
    // 形成一个自指的环，每个请求都要挂到超时。宁可起不来也别起成这样。
    strictPort: true,
    proxy: {
      '/api': {
        // 用 127.0.0.1 而不是 localhost：后者在 Windows 上优先解析到 ::1，
        // 一旦有别的进程占着那条地址，请求就会被它接走。
        target: 'http://127.0.0.1:5174',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
  },
})
