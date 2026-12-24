// Cuts the sound into pieces that end at a pause, so that each can be turned into text on its own.
// One frame is 0.1 s.
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';

const LOUD_ENOUGH = 0.01;
/** So many loud frames in a row are speech. Fewer are a click or a cough. */
const LOUD_TO_BEGIN = 3;
const QUIET_TO_END = 7;
/** After so many the speaker is done. Fewer can be a pause in the middle of a question. */
const QUIET_TO_BE_DONE = 12;
const LONGEST = 300;
/** Speech without a pause is cut in the longest gap of this many last frames. */
const GAP_SEARCH = 100;
/** Kept from before the speech, so that its first word is not cut off. */
const LEAD_IN = 2;

export interface Piece {
    /** 16 kHz PCM16. */
    readonly pcm: Uint8Array;
    /** Whether the speaker goes on without a real pause. Known a moment after the piece, and never when the sound breaks off. */
    readonly goesOn: Deferred.Deferred<boolean>;
}

interface Frame {
    readonly pcm: Buffer;
    readonly level: number;
}

/** From 24 kHz to 16 kHz: two samples for every three. */
function makeResampler() {
    let rest: Uint8Array = Buffer.alloc(0);

    return (chunk: Uint8Array): Buffer => {
        // A copy, because the caller uses the chunk again.
        const input = Buffer.concat([rest, chunk]);
        const groups = Math.floor(input.length / 6);
        const output = Buffer.alloc(groups * 4);
        for (let group = 0; group < groups; group++) {
            const at = group * 6;
            input.copy(output, group * 4, at, at + 2);
            // The second one lies in the middle between the other two.
            output.writeInt16LE((input.readInt16LE(at + 2) + input.readInt16LE(at + 4)) >> 1, group * 4 + 2);
        }
        rest = input.subarray(groups * 6);
        return output;
    };
}

/** From 0 to 1. */
function loudness(pcm: Buffer): number {
    let energy = 0;
    for (let at = 0; at < pcm.length; at += 2) energy += pcm.readInt16LE(at) ** 2;
    return Math.sqrt(energy / (pcm.length / 2)) / 32768;
}

/** How many frames to cut off, so that the cut lies in the middle of the longest gap and not in a word. */
function findGap(frames: ReadonlyArray<Frame>): number {
    const levelAt = (index: number) => frames[Math.min(index, frames.length - 1)]!.level;
    let best = { level: Infinity, count: frames.length };
    for (let index = frames.length - GAP_SEARCH; index < frames.length; index++) {
        const level = levelAt(index - 1) + levelAt(index) + levelAt(index + 1);
        if (level <= best.level) best = { level, count: index + 1 };
    }
    return best.count;
}

/**
 * Takes 0.1 s chunks of 24 kHz mono PCM16 and returns a piece after each pause.
 * Without a chunk it returns what was said so far and does not wait for the pause.
 * Use one per audio source: two sources in one segmenter would be spliced together.
 * `onChunk` learns with every chunk whether it is part of speech, and how loud it is.
 */
export function makeSegmenter(onChunk?: (isSpeech: boolean, loudness: number) => void): (chunk24k?: Uint8Array) => Piece | null {
    const resample = makeResampler();
    let kept: Frame[] = [];
    let hasBegun = false;
    /** How many frames in a row were like the last one. */
    let run = { isLoud: false, length: 0 };

    /** Of the last piece, until it is known. */
    let goesOn: Piece['goesOn'] | undefined;
    const decide = (value: boolean) => {
        if (goesOn) Deferred.doneUnsafe(goesOn, Effect.succeed(value));
        goesOn = undefined;
    };

    const cut = (count = kept.length): Piece => {
        const pcm = Buffer.concat(kept.slice(0, count).map(frame => frame.pcm));
        kept = kept.slice(count);
        // What is left after a gap can be only the pause.
        hasBegun = kept.filter(({ level }) => level > LOUD_ENOUGH).length >= LOUD_TO_BEGIN;
        const piece = { pcm, goesOn: Deferred.makeUnsafe<boolean>() };
        goesOn = piece.goesOn;
        if (hasBegun) decide(true);
        return piece;
    };

    return chunk24k => {
        if (!chunk24k) {
            const piece = hasBegun ? cut() : null;
            decide(false);
            if (piece) run = { isLoud: false, length: 0 };
            return piece;
        }
        const frame = resample(chunk24k);
        if (frame.length === 0) return null;
        const level = loudness(frame);
        kept.push({ pcm: frame, level });
        const isLoud = level > LOUD_ENOUGH;
        run = { isLoud, length: isLoud === run.isLoud ? run.length + 1 : 1 };

        hasBegun ||= isLoud && run.length >= LOUD_TO_BEGIN;
        if (hasBegun) decide(true);
        else if (!isLoud && run.length >= QUIET_TO_BE_DONE) decide(false);
        onChunk?.(hasBegun, level);
        if (!hasBegun) {
            kept = kept.slice(-(LEAD_IN + LOUD_TO_BEGIN - 1));
            return null;
        }
        const hasPaused = !isLoud && run.length >= QUIET_TO_END;
        if (hasPaused) return cut();
        return kept.length >= LONGEST ? cut(findGap(kept)) : null;
    };
}
