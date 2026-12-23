import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
    plugins: [react(), tailwindcss()],
    resolve: { tsconfigPaths: true },
    // The desktop package ships the page, so it is built into its folder.
    // Nothing inline: the server's content policy refuses fonts as data: addresses.
    build: { outDir: '../desktop/dist/web', emptyOutDir: true, assetsInlineLimit: 0 },
});
