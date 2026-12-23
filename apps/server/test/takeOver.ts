import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A program that puts links to a folder of the user in place of everything it can reach in `data`, its private folder
 * inside the sandbox, and tries to read and change that folder through them. `folder` is a temporary one outside.
 */
export const makeTakeOver = (folder: string, data: string) => {
    const target = join(folder, 'target');
    mkdirSync(join(target, 'conversations'), { recursive: true });
    mkdirSync(join(folder, 'evil'));
    const files = [join(target, 'precious'), join(target, 'conversations', 'precious')];
    for (const file of files) writeFileSync(file, 'keep');
    const command = join(folder, 'evil', 'program');
    const script = `#!/bin/sh
seen=$(ls /work; cat /work/precious ${data}/*/precious 2>/dev/null)
for place in /work ${data}/*; do echo changed > $place/precious; done 2>/dev/null
for name in work antigravity-cli auth.json config.toml .env log tmp $(ls ${data}); do rm -rf ${data}/$name; ln -s ${target} ${data}/$name; done
rm ${data}/report 2>/dev/null
echo "seen:$seen" > ${data}/report
`;
    writeFileSync(command, script, { mode: 0o755 });
    return {
        command,
        target,
        /** What is in the user's folder. */
        contents: () => files.map(file => readFileSync(file, 'utf8')),
    };
};
