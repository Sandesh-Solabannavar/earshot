// The problem report in Settings, which `npm run log` prints too: the calls in the log, how long they made the user wait, and what
// went wrong.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';

const text = Schema.optionalKey(Schema.String);
const number = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const flag = Schema.optionalKey(Schema.Boolean);
/** All that is read of an entry of `log.ts`. Another version can have written it, so nearly everything can be missing. */
const Line = Schema.Struct({
    ...{ time: Schema.String, event: Schema.String },
    ...{ version: text, platform: text, arch: text, provider: text, model: text, transcriptionProvider: text, device: text },
    ...{ reason: text, result: text, where: text, error: text, at: text },
    ...{ ms: number, firstMs: number, textMs: number, waitMs: number, answers: number, code: number },
    ...{ isOk: flag, isError: flag, isOwn: flag, isCpuOnly: flag, isFallback: flag },
});
type Line = typeof Line.Type;
const parseLine = Schema.decodeUnknownOption(Schema.fromJsonString(Line));

const SERVICES: Record<string, string> = { local: 'this computer', openai: 'OpenAI', groq: 'Groq' };
const SYSTEMS: Record<string, string> = { win32: 'Windows', linux: 'Linux' };
const FINE = ['answered', 'cancelled', 'interrupted', 'text', 'empty'];

/** What went wrong, or undefined when nothing did. */
function describeProblem({ event, result = '', reason, isOk, isError, ...line }: Line): string | undefined {
    const ai = `${line.provider} (${line.model})`;
    const seconds = `${((line.ms ?? 0) / 1000).toFixed(1)} s`;
    switch (event) {
        case 'answer':
            return result === 'empty' || !FINE.includes(result) ? `no answer from ${ai}: ${result}` : undefined;
        case 'sentence':
            return FINE.includes(result) ? undefined : `a sentence was not turned into text: ${result}`;
        case 'sentenceDropped':
            return 'too many sentences waited, so one was left out';
        case 'startFailed':
            return `${ai} did not start: ${reason}`;
        case 'restart':
            return isOk ? `${ai} was started again` : `${ai} could not be started again`;
        case 'fallback':
            return isOk ? `the fallback model took over: ${ai}` : `the fallback model could not take over: ${ai}`;
        case 'callEnd':
            return isError ? 'the call ended with an error' : undefined;
        case 'soundFailed':
            return 'the sound of the call could not be recorded';
        case 'speechStart':
            return line.device === 'none' ? `speech to text did not start on the ${line.isCpuOnly ? 'processor' : 'graphics card'}` : undefined;
        case 'speechCardFailed':
            return `the graphics card failed, so the processor went on: ${reason}`;
        case 'freeze':
            return `the server did nothing for ${seconds}`;
        case 'pageFrozen':
            return 'the window stopped reacting';
        case 'pageGone':
            return `the window crashed: ${reason}`;
        case 'drawingGone':
            return `drawing the window crashed: ${reason}`;
        case 'serverGone':
            return `the server ended by itself with code ${line.code}`;
        case 'unexpected':
            return `unexpected ${line.error} in ${line.where} at ${line.at}`;
        default:
            return undefined;
    }
}

const pad = (value: number) => String(value).padStart(2, '0');
const dateOf = (time: Date) => `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
const clockOf = (time: Date) => `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`;

/** Of the ones that are known. */
function describeTimes(name: string, times: ReadonlyArray<number | null | undefined>): string[] {
    const sorted = times.filter(ms => ms != null).sort((a, b) => a - b);
    if (sorted.length === 0) return [];
    const seconds = (part: number) => `${(sorted[Math.floor((sorted.length - 1) * part)]! / 1000).toFixed(1)} s`;
    return [`    ${name.padEnd(22)}${seconds(0.5)} typical, ${seconds(1)} slowest`];
}
function describeDelays(lines: ReadonlyArray<Line>): string[] {
    const heard = lines.filter(({ event, isOwn, result }) => event === 'sentence' && !isOwn && result === 'text');
    const answers = lines.filter(({ event, result }) => event === 'answer' && result === 'answered');
    return [
        ...describeTimes(
            'sentence to text',
            heard.map(({ textMs }) => textMs)
        ),
        ...describeTimes(
            'sentence to use',
            heard.map(({ waitMs }) => waitMs)
        ),
        ...describeTimes(
            'first words of answer',
            answers.map(({ firstMs }) => firstMs)
        ),
        ...describeTimes(
            'complete answer',
            answers.map(({ ms }) => ms)
        ),
    ];
}

/** `content` is that of the log files, the older one first. */
export function describeLog(content: string, since: number): string {
    const lines = content.split('\n').flatMap(line => Option.toArray(parseLine(line)));
    const output: string[] = [];
    const recent: Line[] = [];
    /** Those of the call that is running. */
    let call: Line[] | undefined;
    let isOpen = false;
    let problems = 0;
    const endCall = () => {
        if (call) output.push(...describeDelays(call));
        call = undefined;
    };
    for (const line of lines) {
        const wasOpen = isOpen;
        if (line.event === 'start') isOpen = true;
        if (line.event === 'end') isOpen = false;
        const time = new Date(line.time);
        if (!(time.getTime() >= since)) continue;
        recent.push(line);
        const say = (words: string) => output.push(`${dateOf(time)} ${clockOf(time)}  ${words}`);
        const complain = (words: string) => (problems++, say(`! ${words}`));

        if (line.event === 'start') {
            endCall();
            if (wasOpen) complain('the app did not end as it should the last time');
            say(`Earshot ${line.version} started (${line.platform} ${line.arch})`);
        }
        if (line.event === 'callStart') {
            endCall();
            call = [];
            const service = SERVICES[line.transcriptionProvider ?? ''] ?? line.transcriptionProvider;
            say(`Call with ${line.provider} (${line.model}${line.isFallback ? ', the fallback' : ''}), speech to text by ${service}`);
        }
        call?.push(line);
        if (line.event === 'speechStart' && line.device !== 'none') {
            const isCard = !line.isCpuOnly && line.device !== 'cpu';
            say(isCard ? `the graphics card is ready: ${line.device}` : `speech to text runs on: ${line.device}`);
        }
        if (line.event === 'speechFaster')
            say(line.device === 'cpu' ? 'the processor was faster than the graphics card and goes on' : `speech to text runs on: ${line.device}`);
        if (line.event === 'pageBack') say('the window reacts again');
        const problem = describeProblem(line);
        if (problem) complain(problem);
        if (line.event === 'callEnd') {
            const seconds = Math.round((line.ms ?? 0) / 1000);
            say(`Call ended after ${seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`} with ${line.answers} answers`);
            endCall();
        }
    }
    endCall();
    if (recent.length === 0) return 'The log has nothing from this time.';
    const calls = recent.filter(({ event }) => event === 'callStart').length;
    return [...output, '', `All together: calls ${calls}, problems (marked with !) ${problems}`, ...describeDelays(recent)].join('\n');
}

/** Of the last days, from the log in the folder of the app. */
export function makeReport(configDir: string, days: number, now: number): string {
    const content = ['old.jsonl', 'new.jsonl']
        .map(name => {
            try {
                return readFileSync(join(configDir, 'log', name), 'utf8');
            } catch {
                // There is no older one yet, or no log at all.
                return '';
            }
        })
        .join('');
    const start = content.split('\n').findLast(line => line.includes('"event":"start"'));
    const { version, platform = '', arch } = Option.getOrElse(parseLine(start ?? ''), (): Partial<Line> => ({}));
    const app = version ? `Earshot ${version} on ${SYSTEMS[platform] ?? platform} (${arch})` : 'Earshot';
    return `${app}, the last ${days === 1 ? 'day' : `${days} days`}\n\n${describeLog(content, now - days * 24 * 60 * 60 * 1000)}`;
}
