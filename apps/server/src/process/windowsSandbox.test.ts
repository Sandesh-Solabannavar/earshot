import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { it as test, assert } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Stream from 'effect/Stream';
import { afterEach, beforeEach, vi } from 'vitest';
import { isWindows } from '../../test/programs.ts';
import { deleteFolder } from './deleteFolder.ts';
import { runCommand, startLineProcess } from './lineProcess.ts';
import { sandboxFailure } from './sandbox.ts';
import { deleteWindowsSandbox, windowsSandboxed } from './windowsSandbox.ts';

const it = test.live.skipIf(!isWindows);

let folder = '';
const own = () => join(folder, 'private');
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'sandbox-test-'));
    mkdirSync(own());
});
afterEach(() => {
    vi.unstubAllEnvs();
    if (isWindows) spawnSync(process.env.SANDBOX_PROGRAM ?? '', ['delete', own()]);
    // Windows keeps the folder until a program that was just stopped is gone.
    rmSync(folder, { recursive: true, maxRetries: 10 });
});

const box = (script: string, ...args: string[]) =>
    windowsSandboxed({ folder: own(), program: process.execPath, args: ['-e', script, ...args], env: { GIVEN: 'given' } });
/** Runs JavaScript inside. */
const run = (script: string, ...args: string[]) =>
    Effect.map(Effect.flatMap(box(script, ...args), runCommand), ({ stdout, stderr, exitCode }) => {
        assert.strictEqual(exitCode, 0, stderr);
        return stdout.trim();
    });
/** Tries each expression inside, and gives the names of those that worked. */
const working = (attempts: Record<string, string>) =>
    Effect.map(
        run(`
const fs = require('fs');
            // Without pipes: Node cannot make them in the sandbox, and tries for ever. And not 'ignore': Windows Server does not let it open NUL.
            const output = fs.openSync('output', 'w');
            const run = (...args) => { if (require('child_process').spawnSync(args[0], args.slice(1), { stdio: [0, output, output] }).status !== 0) throw Error(); };
            const attempts = { ${Object.entries(attempts)
                .map(([name, attempt]) => `${JSON.stringify(name)}: () => ${attempt}`)
                .join(', ')} };
            const works = attempt => { try { attempt(); return true; } catch { return false; } };
            console.log(JSON.stringify(Object.keys(attempts).filter(name => works(attempts[name]))));
        `),
        names => JSON.parse(names) as string[]
    );
const text = JSON.stringify;
const isRunning = (pid: number) => {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
};

it('a program inside can use its own folder and Windows, but no file of the user', () =>
    Effect.gen(function* () {
        const secret = join(folder, 'secret.txt');
        writeFileSync(secret, 'secret words');
        const works = yield* working({
            'write its own': `fs.writeFileSync('own', '')`,
            'temporary files': `fs.writeFileSync(require('os').tmpdir() + '/file', '')`,
            'run a program of Windows': `run('whoami')`,
            'read beside it': `fs.readFileSync(${text(secret)})`,
            'write beside it': `fs.writeFileSync(${text(join(folder, 'new'))}, '')`,
            'read the home folder': `fs.readdirSync(${text(homedir())})`,
            'read the usual temporary folder': `fs.readdirSync(${text(tmpdir())})`,
            'read this repository': `fs.readFileSync(${text(import.meta.filename)})`,
            'read C:': `fs.readdirSync('C:/')`,
            'write for everybody': `fs.writeFileSync('C:/Users/Public/sandbox-test', '')`,
            'read the registry of the user': `run('reg', 'query', 'HKCU\\\\Environment')`,
            'open up its own files': `run('icacls', 'own', '/grant', '*S-1-1-0:F')`,
        });
        assert.deepStrictEqual(works, ['write its own', 'temporary files', 'run a program of Windows']);
        assert.isTrue(existsSync(join(own(), 'own')));
    }));

it('a program inside cannot make a link or a second name for something outside', () =>
    Effect.gen(function* () {
        const target = join(folder, 'target');
        mkdirSync(target);
        writeFileSync(join(target, 'precious'), 'keep');
        const works = yield* working({
            junction: `fs.symlinkSync(${text(target)}, 'junction', 'junction')`,
            'junction to the home folder': `fs.symlinkSync(${text(homedir())}, 'home', 'junction')`,
            symlink: `fs.symlinkSync(${text(join(target, 'precious'))}, 'link')`,
            'hard link': `fs.linkSync(${text(join(target, 'precious'))}, 'name')`,
        });
        assert.deepStrictEqual(works, []);
    }));

it('a program inside reaches no server on this computer', () =>
    Effect.gen(function* () {
        const server = createServer((_request, response) => response.end('secret words')).listen(0, '127.0.0.1');
        yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
        yield* Effect.promise(() => new Promise(resolve => server.once('listening', resolve)));
        const { port } = server.address() as AddressInfo;
        const answer = yield* run(`
            const timer = setTimeout(() => { console.log('closed'); process.exit(); }, 3000);
            fetch('http://127.0.0.1:${port}').then(answer => answer.text()).catch(() => 'closed').then(text => { console.log(text); clearTimeout(timer); });
        `);
        assert.strictEqual(answer, 'closed');
    }));

it('passes on only the given variables and those of Windows, and the arguments as they are', () =>
    Effect.gen(function* () {
        vi.stubEnv('OPENAI_API_KEY', 'secret words');
        const args = ['', 'two words', '"quoted"', 'back\\slash\\', '%PATH%', 'é & | > ^'];
        const seen = JSON.parse(
            yield* run('console.log(JSON.stringify({ env: process.env, args: process.argv.slice(1), cwd: process.cwd() }))', ...args)
        );
        assert.deepStrictEqual(seen.args, args);
        assert.strictEqual(seen.env.GIVEN, 'given');
        assert.strictEqual(seen.env.USERPROFILE, own());
        assert.strictEqual(seen.cwd.toLowerCase(), own().toLowerCase());
        assert.notInclude(JSON.stringify(seen.env), 'secret words');
        assert.notInclude(seen.env.PATH, homedir());
    }));

it('ends everything the program has started, when the scope closes and when the program ends', () =>
    Effect.gen(function* () {
        // It can start only what it can see, and the programs of Windows that wait do not work inside.
        copyFileSync(process.execPath, join(own(), 'node.exe'));
        const start = `const output = require('fs').openSync('output', 'w'); const { pid } = require('child_process').spawn(process.cwd() + '/node.exe', ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: [0, output, output] }); console.log(pid);`;
        const pids = yield* Effect.scoped(
            Effect.gen(function* () {
                const { lines } = yield* startLineProcess(yield* box(`${start} console.log(process.pid); setInterval(() => {}, 1000)`));
                const pids = (yield* Stream.runCollect(Stream.take(lines, 2))).map(Number);
                for (const pid of pids) assert.isTrue(isRunning(pid));
                return pids;
            })
        );
        pids.push(Number(yield* run(`${start} process.exit()`)));
        // Windows ends them right after the launcher itself.
        yield* Effect.sleep('200 millis');
        assert.lengthOf(pids, 3);
        for (const pid of pids) assert.isFalse(isRunning(pid));
    }));

it('ends a program that does not listen when the server is killed', () =>
    Effect.gen(function* () {
        const command = yield* box(`fs.writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)`);
        // In place of the server. The input stays open for as long as it lives, and the program never reads it.
        const script = `const { command, ...options } = JSON.parse(process.argv[1]); require('child_process').spawn(command, options.args, { ...options, stdio: 'pipe' });`;
        const server = spawn(process.execPath, ['-e', script, JSON.stringify(command)], { stdio: 'ignore' });
        const file = join(own(), 'pid');
        while (!existsSync(file) || !readFileSync(file, 'utf8')) yield* Effect.sleep('20 millis');
        const pid = Number(readFileSync(file, 'utf8'));
        assert.isTrue(isRunning(pid));
        server.kill('SIGKILL');
        yield* Effect.sleep('500 millis');
        assert.isFalse(isRunning(pid));
    }));

it('deletes a single file that a program inside has locked', () =>
    Effect.gen(function* () {
        const file = join(own(), 'chat.db');
        writeFileSync(file, 'my question');
        spawnSync('icacls', [file, '/inheritance:r', '/deny', '*S-1-1-0:F']);
        spawnSync('icacls', [own(), '/deny', '*S-1-1-0:(DC)']);
        assert.throws(() => rmSync(file));
        yield* deleteFolder(file);
        assert.isFalse(existsSync(file));
    }));

it('deletes a folder that a program inside has locked, but never through a link', () =>
    Effect.gen(function* () {
        const target = join(folder, 'target');
        mkdirSync(target);
        writeFileSync(join(target, 'precious'), 'keep');
        yield* run(`require('fs').mkdirSync('a/b', { recursive: true }); require('fs').writeFileSync('a/b/chat', 'my question')`);
        // Only the user can make this one, but a later Windows could be less strict.
        symlinkSync(target, join(own(), 'a', 'link'), 'junction');
        spawnSync('icacls', [join(own(), 'a', 'b'), '/inheritance:r', '/deny', '*S-1-1-0:F']);
        assert.throws(() => rmSync(own(), { recursive: true }));
        yield* deleteFolder(own());
        assert.isFalse(existsSync(own()));
        assert.strictEqual(readFileSync(join(target, 'precious'), 'utf8'), 'keep');
    }));

it('leaves nothing of the sandbox in the folder where Windows keeps it, also when its own folder is gone', () =>
    Effect.gen(function* () {
        const packages = join(process.env.LOCALAPPDATA ?? '', 'Packages');
        const inside = yield* run(`console.log(process.env.LOCALAPPDATA)`);
        const name = inside.slice(packages.length + 1).split('\\')[0] ?? '';
        assert.include(name, 'earshot-');
        assert.include(readdirSync(packages), name);
        const temporary = join(packages, name, 'AC', 'Temp', 'locked');
        mkdirSync(temporary);
        writeFileSync(join(temporary, 'chat'), 'my question');
        spawnSync('icacls', [temporary, '/inheritance:r', '/deny', '*S-1-1-0:F']);
        rmSync(own(), { recursive: true });
        yield* deleteWindowsSandbox(own());
        assert.notInclude(readdirSync(packages), name);
    }));

it('says what to do when the sandbox is missing or cannot start', () =>
    Effect.gen(function* () {
        const { stderr, exitCode } = yield* runCommand({ ...(yield* box('')), args: ['run', join(folder, 'missing'), process.execPath] });
        assert.strictEqual(exitCode, 125);
        const failure = sandboxFailure(stderr);
        assert.strictEqual(failure?.kind, 'noSandbox');
        assert.include(failure?.message, 'Windows cannot start the sandbox (');
        vi.stubEnv('SANDBOX_PROGRAM', join(folder, 'missing.exe'));
        assert.strictEqual((yield* Effect.flip(box(''))).kind, 'noSandbox');
    }));
