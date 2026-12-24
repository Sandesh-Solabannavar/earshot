import { ERASE_AGAIN_MS, type HotkeyAction, type SessionRecord } from '@earshot/contracts';
import { CircleAlert } from 'lucide-react';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { closeCallSound, openCallSound } from './capture/callSound.ts';
import { closeMicrophone, openMicrophone } from './capture/microphone.ts';
import { shareScreen, stopSharing, takeScreenshot } from './capture/screenshot.ts';
import { answerNow, loadHistory, startSession } from './client.ts';
import { EraseAgain } from './screens/EraseAgain.tsx';
import { FirstStart } from './screens/FirstStart.tsx';
import { Home } from './screens/home/Home.tsx';
import { Live } from './screens/live/Live.tsx';
import { type Dragged, MIN_OPACITY } from './screens/settings/General.tsx';
import { SettingsDialog, type SettingsTarget } from './screens/settings/SettingsDialog.tsx';
import { getState, setState, useStore } from './store.ts';
import { canStart, themeOf } from './view.ts';

// Longer than the pause before a held key begins to repeat.
const HOLD_MS = 1000;

/** Both can open again after a reload during a session. They need no picker, unlike the screen. */
function openSound() {
    const audioMode = getState().settings?.audioMode;
    if (audioMode !== 'speaker_only') void openMicrophone();
    if (audioMode !== 'mic_only' && window.desktop?.isWindows) openCallSound();
}

function stopCapture() {
    stopSharing();
    closeMicrophone();
    closeCallSound();
}

let isStarting = false;

/** Does nothing while another start is under way, also before the page hears of its session: the second one would fail and take the screen away. */
async function start() {
    if (isStarting) return;
    isStarting = true;
    // At once: the start can take seconds, and choosing a screen does too.
    void shareScreen();
    openSound();
    // Refused because a session is running already: that one keeps its screen and sound.
    if (!(await startSession()) && getState().session.status === 'idle') stopCapture();
    isStarting = false;
}

export function App() {
    const { isConnected, providers, settings, session, history, update } = useStore();
    const [pastCall, setPastCall] = useState<SessionRecord | null>(null);
    /** The page of the settings that lies over Home or a past call. */
    const [target, setTarget] = useState<SettingsTarget | null>(null);
    /** Kept here, so that it is still there after the settings were closed. Null when nothing is unsaved. */
    const [contextDraft, setContextDraft] = useState<string | null>(null);
    /** Here, because the opacity counts for the whole window. */
    const [dragged, setDragged] = useState<Dragged>({});
    const [isClickThrough, setClickThrough] = useState(false);
    /** Which press of the erase hotkey waits for a second one, or 0. */
    const [erasePress, setErasePress] = useState(0);
    const lastPress = useRef<{ action?: HotkeyAction; at: number }>({ at: -Infinity });
    const { desktop } = window;
    const isIdle = session.status === 'idle';
    /** Also while it starts: the bar is there already. */
    const isLive = !isIdle;
    const isFirstStart = settings?.onboarded === false;
    const isRunning = session.status === 'listening' || session.status === 'answering';
    const hasKey = settings?.hasKey[settings.transcriptionProvider] === true;
    // The app restarts as soon as the new version is installed.
    const isInstalling = update?.status === 'installing';
    const canStartNow =
        isConnected && isIdle && !isInstalling && canStart(providers.find(({ id }) => id === settings?.defaultModel.provider)?.state, hasKey);

    // The settings over it can delete all calls. Not in an effect: no frame may show a deleted one.
    if (pastCall && history?.every(({ id }) => id !== pastCall.sessionId)) setPastCall(null);

    useLayoutEffect(() => {
        document.documentElement.dataset.theme = themeOf(settings?.theme ?? 'dark');
    }, [settings?.theme]);

    // Not before the state is known: a reload during a session would drop the overlay for a moment.
    useEffect(() => {
        if (isConnected) desktop?.setLive(isLive);
    }, [desktop, isConnected, isLive]);

    useEffect(() => {
        if (settings) desktop?.setKeybinds(settings.keybinds);
    }, [desktop, settings?.keybinds]);

    useEffect(() => {
        if (isIdle) stopCapture();
        else {
            setPastCall(null);
            setTarget(null);
        }
    }, [isIdle]);

    useEffect(() => {
        if (isConnected && isIdle) void loadHistory();
    }, [isConnected, isIdle]);

    useEffect(() => {
        if (isRunning) openSound();
    }, [isRunning]);

    const onHotkey = useEffectEvent((action: HotkeyAction) => {
        if (action === 'emergencyErase') setErasePress(press => press + 1);
        if (action !== 'nextStep' && action !== 'answerNow') return;
        // Nobody tells when the key is released. Until it was quiet for a moment, it is the same press, which must not interrupt its own answer.
        const now = performance.now();
        const isHeld = action === lastPress.current.action && now - lastPress.current.at < HOLD_MS;
        lastPress.current = { action, at: now };
        if (isHeld) return;
        if (action === 'answerNow') return void (isRunning && answerNow());
        if (isRunning) void takeScreenshot();
        else if (!isFirstStart && !pastCall && !target && canStartNow) void start();
    });
    useEffect(() => desktop?.onHotkey(action => onHotkey(action)), [desktop]);
    useEffect(() => desktop?.onClickThrough(setClickThrough), [desktop]);
    useEffect(() => desktop?.onUpdate(update => setState({ update })), [desktop]);
    useEffect(() => desktop?.onTaken(takenKeys => setState({ takenKeys })), [desktop]);

    useEffect(() => {
        if (!erasePress) return;
        const timer = setTimeout(() => setErasePress(0), ERASE_AGAIN_MS);
        return () => clearTimeout(timer);
    }, [erasePress]);

    function showSettings(target: SettingsTarget | null) {
        setTarget(target);
        setState({ error: '' });
    }

    return (
        <main
            // Takes the focus when the settings close and what opened them is gone.
            tabIndex={-1}
            // During a session everything around bar and card is transparent, and nothing may scroll the bar away.
            className={`h-screen text-foreground outline-none ${isLive ? 'overflow-clip' : 'bg-background'}`}
            style={{ opacity: Math.max(MIN_OPACITY, dragged.opacity ?? settings?.opacity ?? 1) }}
        >
            {!settings && (
                <p role="status" className="p-6">
                    Connecting...
                </p>
            )}
            {settings && isLive && <Live settings={settings} isClickThrough={isClickThrough} isEraseAsked={erasePress > 0} />}
            {settings && isIdle && isFirstStart && (
                <FirstStart settings={settings} onSettings={showSettings} draft={contextDraft} onDraft={setContextDraft} />
            )}
            {settings && isIdle && !isFirstStart && (
                <Home
                    settings={settings}
                    pastCall={pastCall}
                    onPastCall={setPastCall}
                    canStart={canStartNow}
                    onStart={start}
                    onSettings={showSettings}
                />
            )}
            {settings && isIdle && target && (
                <SettingsDialog
                    settings={settings}
                    target={target}
                    onNavigate={showSettings}
                    onClose={() => showSettings(null)}
                    dragged={dragged}
                    onDrag={setDragged}
                    draft={contextDraft}
                    onDraft={setContextDraft}
                />
            )}
            {settings &&
                isIdle &&
                erasePress > 0 &&
                // Not in the page, which an open dialog covers and hides from screen readers.
                createPortal(
                    <div className="fixed bottom-6 left-1/2 z-60 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2.5 rounded-xl border bg-popover px-4 py-2.5 text-[15px] text-popover-foreground shadow-lg">
                        <CircleAlert aria-hidden className="size-4.5 shrink-0 text-warn" />
                        <EraseAgain keybind={settings.keybinds.emergencyErase} />
                    </div>,
                    document.body
                )}
        </main>
    );
}
