import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../src/App.tsx';
import { deleteHistory, eraseAll, restoreDefaults, searchCalls, setKey, updateSettings } from '../src/client.ts';
import { getState, setState } from '../src/store.ts';
import { idle, provider, settings } from './state.ts';

// For the tests of Home and of the settings pages. Each of them mocks client.ts itself.

export const quit = vi.fn();
export const minimize = vi.fn();
export const update = vi.fn();
export const setListed = vi.fn();
/** Whether the hotkeys are off, in the order the page asked for it. */
export const pauses: boolean[] = [];

export const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
export const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
/** As in the browser, the button has the focus then. */
export const click = (name: string | RegExp) =>
    act(async () => {
        const target = button(name);
        target.focus();
        fireEvent.click(target);
    });
export const choose = (name: string) => act(async () => void fireEvent.click(screen.getByRole('radio', { name })));
export const select = (name: string, value: string) => act(async () => void fireEvent.change(field(name), { target: { value } }));
export const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
/** Opens a menu of the sentence by keyboard. */
export const openMenu = (name: string) =>
    act(async () => {
        button(name).focus();
        fireEvent.keyDown(button(name), { key: 'Enter' });
    });
export const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role^=menuitem]')];
export const pick = (text: string) => act(async () => void fireEvent.click(menuItems().find(({ textContent }) => textContent === text)!));
/** The dialog and the menus look for clicks beside them, and give back the focus, only a moment later. */
export const aMoment = () => act(() => new Promise(resolve => setTimeout(resolve)));
/** Shows a page of the settings. */
export const open = async (page: string) => {
    render(<App />);
    await click('Settings');
    await click(page);
};

export function setUp() {
    vi.stubGlobal('desktop', {
        setLive: vi.fn(),
        setListed,
        setLiveHeight: vi.fn(),
        setKeybinds: vi.fn(),
        pauseHotkeys: (isPaused: boolean) => pauses.push(isPaused),
        onHotkey: () => () => {},
        onClickThrough: () => () => {},
        onUpdate: () => () => {},
        onTaken: () => () => {},
        update,
        quit,
        minimize,
    });
    vi.mocked(updateSettings).mockImplementation(async patch => (setState({ settings: { ...getState().settings!, ...patch } }), true));
    vi.mocked(setKey).mockImplementation(async (service, key) => {
        const { settings } = getState();
        setState({ settings: { ...settings!, hasKey: { ...settings!.hasKey, [service]: key !== '' } } });
        return true;
    });
    vi.mocked(eraseAll).mockResolvedValue(true);
    vi.mocked(restoreDefaults).mockResolvedValue(true);
    vi.mocked(deleteHistory).mockResolvedValue(true);
    vi.mocked(searchCalls).mockResolvedValue({ hits: [], error: '' });
    setState({
        isConnected: true,
        settings,
        speechModel: { status: 'missing', megabytes: 0, error: '' },
        editors: { computers: [], error: '' },
        providers: [provider],
        usage: null,
        session: idle,
        history: [],
        error: '',
        update: undefined,
        takenKeys: [],
    });
}

export function tearDown() {
    cleanup();
    pauses.length = 0;
    vi.unstubAllGlobals();
    vi.resetAllMocks();
}
