import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/** Compiles one C# file with the compiler that is part of Windows. */
export const compileWindows = (source: string, program: string) =>
    execFileSync(
        join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        ['-nologo', '-optimize+', '-warn:4', `-out:${program}`, source],
        { stdio: 'inherit' }
    );
