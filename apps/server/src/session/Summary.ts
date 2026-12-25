import { AppError, type ModelChoice, type SessionRecord } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Stream from 'effect/Stream';
import { STOP_LIMIT } from '../process/lineProcess.ts';
import { ProviderError } from '../provider/Provider.ts';
import { Providers } from '../provider/Providers.ts';
import { History } from '../storage/History.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import { Settings } from '../storage/Settings.ts';
import { describeLines } from './Session.ts';
import { SUMMARY_REQUEST, summaryPrompt } from './prompts.ts';

export class Summary extends Context.Service<
    Summary,
    {
        /** Asks the default model, or the fallback when that one is out of usage, and saves the text with the call. An interrupt stops it. */
        readonly write: (id: string) => Effect.Effect<string, AppError>;
        /** For an erase: nothing is written any more. Returns after 2.5 s even if a provider does not stop. */
        readonly stop: Effect.Effect<void>;
    }
>()('earshot/session/Summary') {}

/** Everything that is saved of a call, in its order. */
function describeCall({ customPrompt, conversationHistory, screenAnalysisHistory, fullText }: SessionRecord): string {
    const parts = [
        ...conversationHistory.map(({ timestamp, transcription, ai_response }) => {
            return { timestamp, text: `Heard:\n${transcription}\n\nSuggested to the user:\n${ai_response}` };
        }),
        ...screenAnalysisHistory.map(({ timestamp, response }) => ({ timestamp, text: `Suggested about the screen of the user:\n${response}` })),
    ].toSorted((a, b) => a.timestamp - b.timestamp);
    const notes = customPrompt ? `Written by the user before the call:\n${customPrompt}\n\n-----\n\n` : '';
    const heard = fullText
        ? `Everything that was heard:\n${describeLines(fullText)}${parts.length > 0 ? '\n\n-----\n\nWhat was suggested during it. The words after "Heard" are in the text above too.\n\n-----\n\n' : ''}`
        : '';
    return notes + heard + parts.map(({ text }) => text).join('\n\n-----\n\n');
}

const make = Effect.gen(function* () {
    const settings = yield* Settings;
    const history = yield* History;
    const providers = yield* Providers;
    const { refusal } = yield* JsonFiles;
    const writing = yield* FiberSet.make<string, AppError>();

    const ask = ({ provider: id, model, effort }: ModelChoice, systemPrompt: string, text: string) => {
        const provider = providers.get(id);
        // What a process wrote before it stopped, or an unexpected exception, could quote the call.
        const stopped = new ProviderError({ kind: 'stopped', message: `${provider.name} stopped. Try again.` });
        return Effect.suspend(() => provider.open({ model, effort, systemPrompt })).pipe(
            Effect.flatMap(session => Stream.mkString(session.ask({ text }))),
            Effect.scoped,
            Effect.catchDefect(() => stopped),
            Effect.mapError(error => (error.kind === 'stopped' ? stopped : error)),
            Effect.filterOrFail(
                answer => answer.trim() !== '',
                () => new ProviderError({ kind: 'failed', message: `${provider.name} wrote nothing. Try again.` })
            ),
            Effect.timeoutOrElse({
                duration: '3 minutes',
                orElse: () => Effect.fail(new ProviderError({ kind: 'failed', message: `${provider.name} took too long. Try again.` })),
            })
        );
    };

    const writeNow = Effect.fn('Summary.write')(function* (id: string) {
        const { defaultModel, fallbackModel } = yield* settings.get;
        const call = yield* history.get(id);
        const prompt = summaryPrompt(call.profile);
        const text = `${describeCall(call)}\n\n-----\n\n${SUMMARY_REQUEST}`;
        const answer = yield* ask(defaultModel, prompt, text).pipe(
            Effect.catchIf(
                ({ kind }) => kind === 'usageLimit' && fallbackModel !== null,
                () => ask(fallbackModel!, prompt, text)
            ),
            Effect.mapError(({ message }) => new AppError({ message }))
        );
        yield* history.saveSummary(id, answer);
        return answer;
    });

    return Summary.of({
        // In a fiber that `stop` can end. Decided in there, so that either `stop` finds it or it finds the erase.
        write: Effect.fnUntraced(function* (id) {
            const exit = yield* Effect.uninterruptibleMask(restore =>
                Effect.flatMap(FiberSet.run(writing, restore(Effect.suspend(() => refusal() ?? writeNow(id)))), fiber =>
                    Effect.onInterrupt(restore(Fiber.await(fiber)), () => Fiber.interrupt(fiber))
                )
            );
            if (Exit.hasInterrupts(exit)) return yield* new AppError({ message: 'The summary was stopped.' });
            return yield* exit;
        }),
        stop: FiberSet.clear(writing).pipe(Effect.timeoutOption(STOP_LIMIT), Effect.asVoid),
    });
});

export const layer = Layer.effect(Summary, make);
