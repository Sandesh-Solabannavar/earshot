// Cuts the sound into pieces that end at a pause, so that each can be turned into text on its own.
// One frame is 0.1 s.

const LOUD_ENOUGH = 0.01;
/** So many loud frames in a row are speech. Fewer are a click or a cough. */
const LOUD_TO_BEGIN = 3;
const QUIET_TO_END = 7;
const LONGEST = 300;
/** Kept from before the speech, so that its first word is not cut off. */
const LEAD_IN = 2;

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

/**
 * Takes 0.1 s chunks of 24 kHz mono PCM16 and returns 16 kHz PCM16 after each pause.
 * Without a chunk it returns what was said so far and does not wait for the pause.
 * Use one per audio source: two sources in one segmenter would be spliced together.
 * `onChunk` learns with every chunk whether it is part of speech, and how loud it is.
 */
export function makeSegmenter(onChunk?: (isSpeech: boolean, loudness: number) => void): (chunk24k?: Uint8Array) => Uint8Array | null {
    const resample = makeResampler();
    let kept: Buffer[] = [];
    let hasBegun = false;
    /** How many frames in a row were like the last one. */
    let run = { isLoud: false, length: 0 };

    const cut = () => {
        const segment = Buffer.concat(kept);
        kept = [];
        hasBegun = false;
        run = { isLoud: false, length: 0 };
        return segment;
    };

    return chunk24k => {
        if (!chunk24k) return hasBegun ? cut() : null;
        const frame = resample(chunk24k);
        if (frame.length === 0) return null;
        kept.push(frame);
        const level = loudness(frame);
        const isLoud = level > LOUD_ENOUGH;
        run = { isLoud, length: isLoud === run.isLoud ? run.length + 1 : 1 };

        hasBegun ||= isLoud && run.length >= LOUD_TO_BEGIN;
        onChunk?.(hasBegun, level);
        if (!hasBegun) {
            kept = kept.slice(-(LEAD_IN + LOUD_TO_BEGIN - 1));
            return null;
        }
        const hasPaused = !isLoud && run.length >= QUIET_TO_END;
        return hasPaused || kept.length >= LONGEST ? cut() : null;
    };
}
