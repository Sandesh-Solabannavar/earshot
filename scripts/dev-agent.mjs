// Runs the new app for an AI agent, on a screen nobody sees: npm run dev:agent
// It has a home folder, AI programs and a sound of its own, so it reaches no real settings, calls or accounts. Linux only.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'linux') {
    console.error('This works only on Linux.');
    process.exit(1);
}

const path = name => fileURLToPath(new URL(name, import.meta.url));

const home = mkdtempSync(join(tmpdir(), 'earshot-agent-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
const bin = join(home, 'bin');
const runtimeDir = join(home, 'run');
mkdirSync(bin);
mkdirSync(runtimeDir, { mode: 0o700 });
symlinkSync(process.execPath, join(bin, 'node'));
for (const name of ['claude', 'codex', 'agy']) symlinkSync(path(`../apps/server/test/fake-${name}.mjs`), join(bin, name));
// Silence, as fast as real sound. Without any sound the app ends the session.
writeFileSync(join(bin, 'parec'), '#!/bin/sh\nwhile head -c 4800 /dev/zero; do sleep 0.1; done\n', { mode: 0o755 });

const display = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1400x1000x24'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
display.on('error', () => {
    console.error('Install Xvfb first. The package is "xvfb" on Debian and Ubuntu, and "xorg-server-xvfb" on Arch.');
    process.exit(1);
});
process.on('exit', () => display.kill());
const [number] = await once(display.stdio[3], 'data');

// So that agents in several worktrees do not get the app of another one.
const server = createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();
server.close();

const app = spawn(process.execPath, [path('dev.mjs'), `--remote-debugging-port=${port}`], {
    stdio: 'inherit',
    // Nothing else of the user's own, such as keys, Hyprland or the sound server.
    env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        LANG: 'C.UTF-8',
        DISPLAY: `:${String(number).trim()}`,
        XDG_RUNTIME_DIR: runtimeDir,
        // Without it programs look for the real one.
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(runtimeDir, 'none')}`,
    },
});
app.on('exit', code => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => app.kill('SIGTERM'));

const isOpen = () =>
    fetch(`http://127.0.0.1:${port}/json/version`).then(
        ({ ok }) => ok,
        () => false
    );
while (!(await isOpen())) await setTimeout(500);
console.log(`\nReady. Connect with: agent-browser connect ${port}\n`);
