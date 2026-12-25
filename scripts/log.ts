// Prints what the log of this computer says about the last calls: npm run log [days]
// Set EARSHOT_CONFIG_DIR to read that of another folder.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeReport } from '../apps/server/src/logSummary.ts';

const days = Number(process.argv[2] ?? 7);
if (!(days > 0)) {
    console.error('The number of days has to be above 0, such as: npm run log 30');
    process.exit(1);
}
console.log(makeReport(process.env.EARSHOT_CONFIG_DIR ?? join(homedir(), '.config', 'earshot'), days, Date.now()));
