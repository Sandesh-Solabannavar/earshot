import { askScreenshot } from '../client.ts';
import { getState, NOT_SHARED, setState } from '../store.ts';
import { type Part, startScreenCapture } from './screen.ts';

let capture: Awaited<ReturnType<typeof startScreenCapture>> | undefined;
/** The session can end while the picker is still open. */
let isWanted = false;
/** The one that is asked for a still picture right now. */
let choosing: typeof capture;

function turnOff(message = NOT_SHARED.message) {
    capture?.stop();
    capture = undefined;
    const forgotten = getState().part ? ' The part you chose is forgotten.' : '';
    // On another screen it would cut out the wrong place.
    setState({ screen: { status: 'off', message: message + forgotten }, part: null, still: null });
}

/** Opens the picker, unless it is open or the screen is shared already. */
export async function shareScreen() {
    isWanted = true;
    if (getState().screen.status !== 'off') return;
    setState({ screen: { status: 'asking', message: 'Choose a screen to share.' } });
    let shared;
    try {
        shared = await startScreenCapture();
    } catch {
        return turnOff(
            window.desktop?.isWindows ? 'The screen cannot be shared, so screenshots are off.' : 'No screen was chosen, so screenshots are off.'
        );
    }
    capture = shared;
    if (!isWanted) return turnOff();
    setState({ screen: { status: 'on', message: '' } });
    await shared.ended;
    if (capture === shared) turnOff('Screen sharing stopped, so screenshots are off.');
}

export function stopSharing() {
    isWanted = false;
    if (capture) turnOff();
}

const NO_PICTURE = 'The shared screen gave no picture, so screenshots are off.';

/** Shows a still picture of the screen to choose a part on, or puts it away. Without a shared screen it asks for that instead. */
export async function choosePart() {
    if (!capture) return shareScreen();
    if (choosing === capture) return;
    if (getState().still) return closeStill();
    const from = (choosing = capture);
    try {
        const still = await from.jpeg('high');
        if (capture === from) setState({ still });
    } catch {
        if (capture === from) turnOff(NO_PICTURE);
    } finally {
        if (choosing === from) choosing = undefined;
    }
}

export const closeStill = () => setState({ still: null });

/** Null for the whole screen. */
export const setPart = (part: Part | null) => setState({ part, still: null });

/**
 * Sends the screen as a question. Without a shared one it asks for that instead. Does nothing while another one is on its way,
 * or while the part is chosen: it would show more than the user is about to allow.
 */
export async function takeScreenshot() {
    const { screen, settings, part, still } = getState();
    if (!capture) return shareScreen();
    if (screen.status === 'taking' || choosing === capture || still || !settings) return;
    const from = capture;
    setState({ screen: { status: 'taking', message: '' } });
    try {
        const jpeg = await from.jpeg(settings.imageQuality, part ?? undefined);
        // Not into the next session.
        if (capture === from) await askScreenshot(jpeg);
        if (capture === from) setState({ screen: { status: 'on', message: '' } });
    } catch {
        if (capture === from) turnOff(NO_PICTURE);
    }
}
