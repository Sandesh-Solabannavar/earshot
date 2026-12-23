import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import * as Effect from 'effect/Effect';
import { ProviderError } from '../provider/Provider.ts';

/** Opens a link in the browser of the user. Not hidden: Windows would hand that on to the browser. */
const openLink = (link: string) => {
    const opener = spawn(`${process.env.SystemRoot}\\System32\\rundll32.exe`, ['url.dll,FileProtocolHandler', link], { stdio: 'ignore' });
    // Then no browser opens, and the user can cancel.
    opener.once('error', () => {});
};

/**
 * Runs the sign-in of a CLI, outside of the sandbox and without a terminal. It opens the browser, waits for the user there, and leaves the
 * sign-in in `dataDir`. An interrupt ends it, and only it: the browser can be a program that it has started.
 *
 * `link` finds the address in what it writes, for one that cannot open the browser itself. The address is a secret: never log it.
 */
export const windowsSignIn = (input: {
    readonly name: string;
    readonly program: string;
    readonly args: ReadonlyArray<string>;
    readonly dataDir: string;
    readonly env: Readonly<Record<string, string>>;
    readonly link?: RegExp;
}) =>
    Effect.callback<void, ProviderError>(resume => {
        const failed = new ProviderError({ kind: 'failed', message: `The ${input.name} sign-in did not work. Try again.` });
        mkdirSync(input.dataDir, { recursive: true });
        const child = spawn(input.program, input.args, {
            // Not `dataDir`: a browser that it starts would keep that folder in use.
            cwd: `${process.env.SystemRoot}\\`,
            env: { ...process.env, ...input.env },
            stdio: ['ignore', input.link ? 'pipe' : 'ignore', 'ignore'],
            windowsHide: true,
        });
        const { link } = input;
        /** Undefined when no link is wanted any more. */
        let text: string | undefined = '';
        child.stdout?.setEncoding('utf8').on('data', (piece: string) => {
            if (text === undefined || !link) return;
            text += piece;
            const found = link.exec(text)?.[0];
            if (!found) return;
            text = undefined;
            openLink(found);
        });
        child.once('error', () => resume(Effect.fail(failed)));
        child.once('exit', code => {
            if (code !== 0) text = undefined;
            resume(code === 0 ? Effect.void : Effect.fail(failed));
        });
        return Effect.callback<void>(done => {
            text = undefined;
            if (child.pid === undefined || child.exitCode !== null) return done(Effect.void);
            child.once('exit', () => done(Effect.void));
            child.kill();
        });
    });
