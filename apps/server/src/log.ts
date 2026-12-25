// What the app did and how long it took, to find out later why something was slow or went wrong. It stays on this computer.
// It never holds what was said, a question, an answer, a note, a key or the words of an error, which could quote one of them.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopEntry, ProviderId, Settings } from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { ServerConfig } from './config.ts';
import type { ProviderError } from './provider/Provider.ts';
import type { TranscriptionError } from './speech/transcribe.ts';
import { JsonFiles } from './storage/jsonFile.ts';

/** There are two files, and the older one goes when the new one is full. */
const MAX_BYTES = 1_000_000;
const CHECK_MS = 1000;
/** The server did nothing for this long. */
const FREEZE_MS = 2000;
/** Longer ones are a computer that slept. */
const SLEEP_MS = 60_000;

interface Answerer {
    readonly provider: ProviderId;
    readonly model: string;
}

/** All times are in milliseconds. */
export type LogEntry =
    | DesktopEntry
    /** The app ended as it should. */
    | { readonly event: 'end' }
    | { readonly event: 'freeze'; readonly ms: number }
    | ({
          readonly event: 'callStart';
          readonly effort: string | null;
          readonly isFallback: boolean;
          /** Until the AI was ready. */
          readonly ms: number;
      } & Answerer &
          Pick<Settings, 'answerTo' | 'audioMode' | 'language' | 'transcriptionProvider'>)
    | ({ readonly event: 'startFailed'; readonly reason: ProviderError['kind'] } & Answerer)
    | { readonly event: 'callEnd'; readonly ms: number; readonly answers: number; readonly isError: boolean }
    /** The sound of the call cannot be recorded, or no longer. */
    | { readonly event: 'soundFailed'; readonly hasBegun: boolean }
    | {
          readonly event: 'sentence';
          readonly isOwn: boolean;
          /** How long it is. */
          readonly soundMs: number;
          /** From its end until the text was there. */
          readonly textMs: number;
          /** From its end until it was used, which can be later: the speaker could go on. */
          readonly waitMs: number;
          readonly result: 'text' | 'empty' | TranscriptionError['reason'];
      }
    /** Too many sentences waited, so the oldest one was left out. */
    | { readonly event: 'sentenceDropped' }
    | ({
          readonly event: 'answer';
          readonly kind: 'question' | 'screen' | 'aside';
          readonly isManual: boolean;
          /** From the question until its first words, or null without any. */
          readonly firstMs: number | null;
          readonly ms: number;
          /** `silent`: nothing came for too long. `stopped`: the program of the AI ended. `cancelled`: the user stopped it. */
          readonly result: 'answered' | 'cancelled' | 'interrupted' | 'empty' | 'silent' | ProviderError['kind'];
      } & Answerer)
    /** The program of the AI was started again, or that of the fallback model. */
    | ({ readonly event: 'restart' | 'fallback'; readonly isOk: boolean } & Answerer)
    /** Speech to text on this computer. `device` is `cpu` or a kind of graphics card, and `none` when it did not start. */
    | { readonly event: 'speechStart'; readonly device: string; readonly isCpuOnly: boolean; readonly ms: number }
    /** Both had the same sentence, and this one was done first, so it goes on alone. */
    | { readonly event: 'speechFaster'; readonly device: string }
    /** The graphics card failed, and the processor goes on. */
    | { readonly event: 'speechCardFailed'; readonly reason: 'timeout' | 'failed' }
    /** An exception nobody expected: its kind, and the place in the code. */
    | { readonly event: 'unexpected'; readonly where: string; readonly error: string; readonly at: string };

/** A name, a version or a place in the code. A sentence is none, so it cannot get in by mistake. */
const WORD = /^[\w.:/[\]+-]{1,60}$/;

/** Writes at once, so that a crash loses nothing. Without `time` it happened now. */
type Write = (entry: LogEntry, time?: number) => void;
/** Does nothing where no log is provided, such as in most tests. */
export class Log extends Context.Reference<Write>('earshot/log/Log', { defaultValue: () => () => {} }) {}

/** Leaves out the message, which could quote anything. */
export function describeUnexpected(where: string, thrown: unknown): LogEntry {
    if (!(thrown instanceof Error)) return { event: 'unexpected', where, error: typeof thrown, at: '' };
    const { name, message, stack = '' } = thrown;
    const frames = stack.slice(stack.indexOf(message) + message.length);
    const [, at = ''] = /^ +at .*?([\w.-]+:\d+:\d+)\)?$/m.exec(frames) ?? [];
    return { event: 'unexpected', where, error: name, at };
}

export const make = ({ maxBytes = MAX_BYTES, freezeMs = FREEZE_MS } = {}) =>
    Effect.gen(function* () {
        const { configDir } = yield* ServerConfig;
        const { refusal } = yield* JsonFiles;
        const clock = yield* Clock.Clock;
        const folder = join(configDir, 'log');
        const path = join(folder, 'new.jsonl');
        let bytes: number | undefined;

        const log: Write = (entry, time = clock.currentTimeMillisUnsafe()) => {
            // It would bring the folder back.
            if (refusal()) return;
            const safe = Object.entries(entry).map(([name, value]) => [name, typeof value === 'string' && !WORD.test(value) ? '?' : value]);
            const line = `${JSON.stringify({ time: new Date(time).toISOString(), ...Object.fromEntries(safe) })}\n`;
            try {
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                bytes ??= statSync(path, { throwIfNoEntry: false })?.size ?? 0;
                if (bytes > 0 && bytes + line.length > maxBytes) {
                    bytes = 0;
                    renameSync(path, join(folder, 'old.jsonl'));
                }
                appendFileSync(path, line, { mode: 0o600 });
                bytes += line.length;
            } catch {
                // A full disk must not disturb a call.
            }
        };

        const watch = (error: unknown) => log(describeUnexpected('server', error));
        yield* Effect.acquireRelease(
            // Only looks: the exception still ends the server.
            Effect.sync(() => process.on('uncaughtExceptionMonitor', watch)),
            () => Effect.sync(() => (process.off('uncaughtExceptionMonitor', watch), log({ event: 'end' })))
        );
        yield* Effect.gen(function* () {
            const before = clock.currentTimeMillisUnsafe();
            yield* Effect.sleep(CHECK_MS);
            const ms = clock.currentTimeMillisUnsafe() - before - CHECK_MS;
            if (ms >= freezeMs && ms < SLEEP_MS) log({ event: 'freeze', ms });
        }).pipe(Effect.forever, Effect.forkScoped);
        return log;
    });

export const layer = Layer.effect(Log, make());
