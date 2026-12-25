// Prints what the log of this computer says about the last calls: npm run log [days]
// Set EARSHOT_CONFIG_DIR to read that of another folder.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeLog } from '../apps/server/src/logSummary.ts';

const days = Number(process.argv[2] ?? 7);
if (!(days > 0)) {
    console.error('The number of days has to be above 0, such as: npm run log 30');
    process.exit(1);
}
const folder = join(process.env.EARSHOT_CONFIG_DIR ?? join(homedir(), '.config', 'earshot'), 'log');
const content = ['old.jsonl', 'new.jsonl'].map(name => {
    try {
        return readFileSync(join(folder, name), 'utf8');
    } catch {
        // There is no older one yet, or no log at all.
        return '';
    }
});
console.log(describeLog(content.join(''), Date.now() - days * 24 * 60 * 60 * 1000));
