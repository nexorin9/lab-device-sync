import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  // 使用代码式路由（createRouter/createRoute 在 main.tsx 中显式声明），不需要文件路由生成器。
  // TanStack router-vite-plugin 仍作为 devDependency 保留，便于 T17–T21 切换到文件路由时启用。
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
    },
  },
});
