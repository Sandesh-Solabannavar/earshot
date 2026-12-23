import { askScreenshot } from '../client.ts';
import { getState, NOT_SHARED, setState } from '../store.ts';
import { startScreenCapture } from './screen.ts';

let capture: Awaited<ReturnType<typeof startScreenCapture>> | undefined;
/** The session can end while the picker is still open. */
let isWanted = false;

function turnOff(message = NOT_SHARED.message) {
    capture?.stop();
    capture = undefined;
    setState({ screen: { status: 'off', message } });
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

/** Sends the screen as a question. Without a shared one it asks for that instead. Does nothing while another one is on its way. */
export async function takeScreenshot() {
    const { screen, settings } = getState();
    if (!capture) return shareScreen();
    if (screen.status === 'taking' || !settings) return;
    const from = capture;
    setState({ screen: { status: 'taking', message: '' } });
    try {
        const jpeg = await from.jpeg(settings.imageQuality);
        // Not into the next session.
        if (capture === from) await askScreenshot(jpeg);
        if (capture === from) setState({ screen: { status: 'on', message: '' } });
    } catch {
        if (capture === from) turnOff('The shared screen gave no picture, so screenshots are off.');
    }
}
