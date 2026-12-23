// Runs the new app with live reload: npm run dev [-- <Electron switches>]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createSocketServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build, createServer } from 'vite';

const folder = name => fileURLToPath(new URL(`../apps/${name}`, import.meta.url));

async function freePort() {
    const server = createSocketServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    server.close();
    return port;
}

const port = await freePort();
const web = await createServer({
    root: folder('web'),
    server: { host: '127.0.0.1', proxy: { '/ws': { target: `http://127.0.0.1:${port}`, ws: true } } },
});
await web.listen();

const env = { ...process.env, DEV_URL: web.resolvedUrls.local[0], PORT: String(port) };
// Set in terminals that run inside an Electron app. It would start Electron as plain Node.
delete env.ELECTRON_RUN_AS_NODE;

const isWindows = process.platform === 'win32';
let app;
let isEnding = false;

/** Closes Electron, which stops the server first. */
async function close() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return;
    const closed = once(app, 'exit');
    app.removeListener('exit', end);
    // Windows has no signal for it, so there the end of the channel tells it.
    if (!isWindows) app.kill();
    else if (app.connected) app.disconnect();
    // Longer than Electron needs: 3 s for a running erase and 3 s for the server to close.
    const timer = setTimeout(() => app.kill('SIGKILL'), 7000);
    await closed;
    clearTimeout(timer);
}

async function end() {
    isEnding = true;
    await close();
    process.exit();
}

async function restart() {
    await close();
    if (isEnding) return;
    app = spawn(electron, [folder('desktop'), ...process.argv.slice(2)], {
        stdio: isWindows ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
        env,
    });
    app.on('exit', end);
}

// Vite would exit at once, and Electron would be killed before the server has ended its session.
process.removeAllListeners('SIGTERM');
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, end);
process.on('exit', () => app?.kill('SIGKILL'));

// The sandbox for Windows lies there too, made once, and nobody can delete it while the app uses it.
const watcher = await build({ root: folder('desktop'), build: { watch: {}, emptyOutDir: !isWindows } });
let restarted = Promise.resolve();
watcher.on('event', event => {
    if (event.code === 'END') restarted = restarted.then(restart);
});
