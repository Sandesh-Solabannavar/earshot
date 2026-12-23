#!/usr/bin/env node
// Stands in for `parec`. PULSE_FAKE_PAREC is a folder. `runs` in it says what each start does: how many bytes of warnings to write,
// how many bytes of sound, piece by piece, and whether to go on running then. The last one counts for all further starts. `log` gets a line for each start.
import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

// The only variables that reach it are those that parec needs.
const folder = process.env.PULSE_FAKE_PAREC;
appendFileSync(join(folder, 'log'), JSON.stringify({ args: process.argv.slice(2), pid: process.pid, env: Object.keys(process.env) }) + '\n');
const count = readFileSync(join(folder, 'log'), 'utf8').trim().split('\n').length;
const runs = JSON.parse(readFileSync(join(folder, 'runs'), 'utf8'));
const { warnings = 0, pieces = [], stays = false } = runs[Math.min(count, runs.length) - 1];

// Waits until somebody has read them, like parec does.
writeSync(2, 'w'.repeat(warnings));
let written = 0;
for (const size of pieces) {
    process.stdout.write(Uint8Array.from({ length: size }, () => written++ % 251));
    // So that the pieces arrive one by one.
    await setTimeout(5);
}
if (stays) setInterval(() => {}, 1000);
else {
    process.stderr.write('Connection failure: Connection refused\n');
    process.exitCode = 1;
}
