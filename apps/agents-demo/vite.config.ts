import { defineConfig } from 'vite';

/** Caminhos relativos: no GitHub Pages a página mora em /ebb/, não na raiz. */
export default defineConfig({
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
});
