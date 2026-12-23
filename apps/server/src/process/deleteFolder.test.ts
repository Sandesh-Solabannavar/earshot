import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import { afterEach, beforeEach } from 'vitest';
import { isWindows } from '../../test/programs.ts';
import { deleteFolder } from './deleteFolder.ts';

const { PATH } = process.env;
let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'delete-test-'));
});
afterEach(() => {
    process.env.PATH = PATH;
    rmSync(folder, { recursive: true });
});

/** What a program in the sandbox can leave: folders without permissions, and links to files of the user. */
const plant = () => {
    const target = join(folder, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'precious'), 'keep');
    chmodSync(target, 0o500);
    const planted = join(folder, 'planted');
    mkdirSync(join(planted, 'a', 'b', 'c'), { recursive: true });
    writeFileSync(join(planted, 'a', 'b', 'chat'), 'my question');
    symlinkSync(target, join(planted, 'link'));
    symlinkSync(target, join(planted, 'a', 'link'));
    symlinkSync(join(target, 'precious'), join(planted, 'a', 'b', 'c', 'link'));
    for (const name of ['a/b/c', 'a/b', 'a', '.']) chmodSync(join(planted, name), name === 'a/b' ? 0 : 0o500);
    return { planted, target };
};

const hasBwrap = spawnSync('bwrap', ['--version']).status === 0;
/** Puts only the given programs on the PATH. */
const withPrograms = (programs: Record<string, string>) => {
    const bin = join(folder, 'bin');
    mkdirSync(bin);
    for (const [name, script] of Object.entries(programs)) writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    for (const name of ['chmod', 'rm']) symlinkSync(`/usr/bin/${name}`, join(bin, name));
    process.env.PATH = bin;
};

// Windows has tests of its own, in windowsSandbox.test.ts.
it.live.each([
    ['in the sandbox', () => {}, hasBwrap],
    ['without bwrap', () => withPrograms({}), true],
    ['with a bwrap that cannot start', () => withPrograms({ bwrap: 'echo "bwrap: No permissions to create a new namespace" >&2; exit 1' }), true],
] as const)('deletes a folder without permissions, but never through a link: %s', ([, prepare, canRun]) =>
    Effect.gen(function* () {
        if (!canRun || isWindows) return;
        const { planted, target } = plant();
        prepare();
        yield* deleteFolder(planted);
        assert.isFalse(existsSync(planted));
        assert.deepStrictEqual(readdirSync(target), ['precious']);
        assert.strictEqual(readFileSync(join(target, 'precious'), 'utf8'), 'keep');
        assert.strictEqual(statSync(target).mode & 0o777, 0o500);
        chmodSync(target, 0o700);
    })
);

it.live.skipIf(isWindows)('says so when something is left', () =>
    Effect.gen(function* () {
        const { planted, target } = plant();
        chmodSync(folder, 0o500);
        yield* Effect.flip(deleteFolder(planted));
        chmodSync(folder, 0o700);
        chmodSync(target, 0o700);
    })
);
