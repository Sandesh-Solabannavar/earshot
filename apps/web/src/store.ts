import { useSyncExternalStore } from 'react';
import type { UpdateState } from '@earshot/desktop';
import type { Part } from './capture/screen.ts';
import type {
    EditorState,
    ProviderId,
    ProviderInfo,
    SessionEvent,
    SessionState,
    SessionSummary,
    Settings,
    SpeechModel,
    Usage,
} from '@earshot/contracts';

interface State {
    readonly isConnected: boolean;
    readonly providers: ReadonlyArray<ProviderInfo>;
    /** What the default model has left when it was last asked for. `left` is null when nobody knows. Null while it is read. */
    readonly usage: { readonly provider: ProviderId; readonly model: string; readonly askedAt: number; readonly left: Usage | null } | null;
    /** Null until the first connection. */
    readonly settings: Settings | null;
    /** The speech model on this computer. Null until the first connection. */
    readonly speechModel: SpeechModel | null;
    /** The connection to VS Code. Null until the first connection to the server. */
    readonly editors: EditorState | null;
    readonly session: SessionState;
    /** The past calls. Undefined while they are loaded, null when that failed. */
    readonly history: ReadonlyArray<SessionSummary> | null | undefined;
    /** Why `history` is null. Apart from `error`: the list is loaded by itself, and must not hide why a session ended. */
    readonly historyError: string;
    /** Why the last call failed, until the server says something newer, or that the session was lost. */
    readonly error: string;
    /** The provider whose sign-in waits for the user in the browser. */
    readonly signingIn: ProviderId | null;
    /** The screen shared for screenshots. `message` says why there is none, or what to do. */
    readonly screen: { readonly status: 'off' | 'asking' | 'on' | 'taking'; readonly message: string };
    /** What screenshots show of the shared screen. Null for all of it. */
    readonly part: Part | null;
    /** A picture of the whole shared screen, while the part is chosen on it. It never leaves the page. */
    readonly still: Uint8Array<ArrayBuffer> | null;
    /** Why the microphone is not heard, or empty. */
    readonly microphone: string;
    /** Why the call is not heard at the moment, or empty. Only on Windows, where the page records it. */
    readonly callSound: string;
    /** Of the desktop app itself. Undefined for the first moment. */
    readonly update: UpdateState | undefined;
    /** The keybinds that another program uses. Some may be from an earlier set of shortcuts. */
    readonly takenKeys: ReadonlyArray<string>;
}

export const NOT_SHARED: State['screen'] = { status: 'off', message: 'The screen is not shared, so screenshots are off.' };

let state: State = {
    isConnected: false,
    providers: [],
    usage: null,
    settings: null,
    speechModel: null,
    editors: null,
    session: { status: 'idle', message: '', isError: false, startedAt: null, provider: null, model: null, asked: null, sound: null, answers: [] },
    history: undefined,
    historyError: '',
    error: '',
    signingIn: null,
    screen: NOT_SHARED,
    part: null,
    still: null,
    microphone: '',
    callSound: '',
    update: undefined,
    takenKeys: [],
};
const listeners = new Set<() => void>();

export function setState(change: Partial<State>) {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

const asked = { settings: 0, providers: 0, history: 0, usage: 0 };
/** For something that is about to be asked for or changed. The answer to it counts only while nothing newer was sent. */
export function expectNewest<Key extends keyof typeof asked>(key: Key) {
    const turn = ++asked[key];
    return (value: State[Key], more?: Partial<State>) => {
        if (turn === asked[key]) setState({ ...more, [key]: value });
    };
}

export const getState = () => state;
export const useStore = () => useSyncExternalStore(subscribe, getState);

export function reduce(state: SessionState, event: SessionEvent): SessionState {
    switch (event.type) {
        case 'snapshot':
            return event.state;
        case 'status':
            return { ...state, status: event.status, message: event.message, isError: event.isError, asked: event.asked };
        case 'answer': {
            const { answer, asked } = event;
            const isKnown = state.answers.some(({ id }) => id === answer.id);
            return {
                ...state,
                asked,
                answers: isKnown ? state.answers.map(old => (old.id === answer.id ? answer : old)) : [...state.answers, answer],
            };
        }
        case 'sound':
            return { ...state, sound: event.sound };
    }
}

/** Whether an open session is gone after a lost connection. One that ended in the meantime with a reason shows that instead. */
const isLost = (before: State, now: SessionState) => !before.isConnected && before.session.status !== 'idle' && now.status === 'idle' && !now.isError;

const LOST = "The app's server restarted, so the session ended. Finished answers are in your past calls.";

/** What the page itself had to say goes with newer words of the server, which it would hide. An answer and the sound have none. */
export function receive(event: SessionEvent) {
    const session = reduce(state.session, event);
    const mustStay = event.type === 'answer' || event.type === 'sound' || state.error === LOST;
    setState({ session, isConnected: true, error: isLost(state, session) ? LOST : mustStay ? state.error : '' });
}
