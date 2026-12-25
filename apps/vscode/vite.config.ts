import { defineConfig } from 'vite';

export default defineConfig({
    ssr: { noExternal: true },
    build: {
        ssr: 'src/extension.ts',
        // VS Code itself provides it. The extension brings everything else along.
        rolldownOptions: { external: ['vscode'], output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
});
