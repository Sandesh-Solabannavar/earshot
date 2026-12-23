import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, rename, rm } from 'node:fs/promises';
import { promisify } from 'node:util';

/** The old file stays until the new one is complete. */
export async function replaceAppImage(appImage: string, file: string) {
    const next = `${appImage}.new`;
    try {
        await copyFile(file, next);
        await chmod(next, 0o755);
        await rename(next, appImage);
    } catch (error) {
        await rm(next, { force: true });
        throw error;
    }
}

/** Asks for the password of an administrator, or fails when no window can ask for it. apt also installs what the new version needs. */
export const installDeb = (file: string, run: (command: string, args: string[]) => Promise<unknown> = promisify(execFile)) =>
    run('pkexec', ['--disable-internal-agent', 'apt-get', 'install', '-y', file]);

// Two instances cannot run at the same time. What Electron leaves open would keep the old AppImage mounted, and only bash can close it all.
const START = `
for fd in /proc/self/fd/*; do fd=\${fd##*/}; [ "$fd" -gt 2 ] && eval "exec $fd>&-"; done 2>/dev/null
for ((i = 0; i < 100; i++)); do kill -0 "$1" 2>/dev/null || break; sleep 0.1; done
shift
exec "$@"`;

export const startArguments = (pid: number, program: string) => ['-p', '-c', START, 'bash', String(pid), program];

/** Starts the new version as soon as the process has ended, after 10 s in any case. */
export function startAfter(pid: number, program: string) {
    spawn('bash', startArguments(pid, program), { detached: true, stdio: 'ignore' }).unref();
}
