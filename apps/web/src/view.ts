import {
    type Answer,
    type ModelChoice,
    type Profile,
    type ProviderInfo,
    type SessionSummary,
    type Settings,
    type SpeechModel,
    type SpeechService,
    type Usage,
    worksOnComputer,
} from '@earshot/contracts';

export const PROFILES: Record<Profile, string> = {
    interview: 'Job interview',
    sales: 'Sales call',
    meeting: 'Business meeting',
    presentation: 'Presentation',
    negotiation: 'Negotiation',
    exam: 'Exam',
};

/** A history file can name any profile, or none. */
export const profileName = (profile: string | null) =>
    profile && Object.hasOwn(PROFILES, profile) ? PROFILES[profile as Profile] : profile || 'Call';

export const articleOf = (word: string) => (/^[aeiou]/.test(word) ? 'an' : 'a');

/** What is listened to. */
export const ANSWERS: Record<Settings['answerTo'], string> = { everything: 'Every sentence', questions: 'Only questions', asked: 'Only when I ask' };
export const AUDIO_MODES: Record<Settings['audioMode'], string> = { speaker_only: 'The call', mic_only: 'Only me', both: 'The call and me' };

/** What the state of a provider is called. */
export const PROVIDER_STATES: Record<ProviderInfo['state'], string> = {
    checking: 'Checking',
    ready: 'Ready',
    notInstalled: 'Not installed',
    signedOut: 'Not signed in',
    noSandbox: 'No sandbox',
    failed: 'Not ready',
};

/** "Claude Sonnet 5.6". A model that is not in the list, or a provider that is unknown, is named by its id. */
export function answererName(providers: ReadonlyArray<ProviderInfo>, id: string, model: string): string {
    const provider = providers.find(provider => provider.id === id);
    return `${provider?.name ?? id} ${provider?.models.find(({ id }) => id === model)?.label ?? model}`.trim();
}

const EFFORTS: Record<string, string> = {
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra High',
    max: 'Max',
    ultra: 'Ultra',
    persistent: 'Persistent',
};

/** A provider can add levels at any time. */
export const effortName = (effort: string) => (Object.hasOwn(EFFORTS, effort) ? EFFORTS[effort]! : effort);

/** "Claude Sonnet 5.6 (Medium)" */
export function choiceName(providers: ReadonlyArray<ProviderInfo>, { provider, model, effort }: ModelChoice) {
    const listed = providers.find(({ id }) => id === provider)?.models.find(({ id }) => id === model);
    // An old setting can have an effort for a model without levels.
    const hasEffort = effort && listed?.efforts.length !== 0;
    return `${answererName(providers, provider, model)}${hasEffort ? ` (${effortName(effort)})` : ''}`;
}

/** What turns speech into text over the internet. */
export const SERVICES: Record<SpeechService, { readonly name: string; readonly key: string }> = {
    openai: { name: 'OpenAI', key: 'an OpenAI key' },
    groq: { name: 'Groq', key: 'a Groq key' },
};

/** What turns speech into text. */
export const SERVICE_NAMES: Record<Settings['transcriptionProvider'], string> = {
    local: 'On this computer',
    openai: SERVICES.openai.name,
    groq: SERVICES.groq.name,
};

/** Whether speech can be turned into text. */
export const canListen = ({ transcriptionProvider: service, hasKey, language }: Settings, speechModel: SpeechModel | null) =>
    service === 'local' ? speechModel?.status === 'ready' && worksOnComputer(language) : hasKey[service];

/** `viewed` is the id of an older answer. With null the newest one is shown, also when another one arrives. */
export function answerIndex(answers: ReadonlyArray<Answer>, viewed: string | null): number {
    const index = answers.findIndex(({ id }) => id === viewed);
    return index === -1 ? answers.length - 1 : index;
}

/** The next value of `viewed` after a step to an older (-1) or a newer (1) answer. */
export function stepAnswer(answers: ReadonlyArray<Answer>, viewed: string | null, step: -1 | 1): string | null {
    const index = Math.max(0, answerIndex(answers, viewed) + step);
    return index >= answers.length - 1 ? null : answers[index]!.id;
}

/** The card below the bar during a session. */
export interface CardState {
    readonly isOpen: boolean;
    /** Id of an older answer, null for the newest. */
    readonly viewed: string | null;
}
/** `arrived` is a new answer, not a longer text of one. `aside` is one that the user asked for on the card. */
export type CardEvent = 'arrived' | 'aside' | 'typing' | 'problem' | 'previous' | 'next' | 'close';

const CLOSED: CardState = { isOpen: false, viewed: null };
const ON_NEWEST: CardState = { isOpen: true, viewed: null };

export function cardAfter(state: CardState, event: CardEvent, answers: ReadonlyArray<Answer>): CardState {
    const { isOpen, viewed } = state;
    switch (event) {
        case 'close':
            return CLOSED;
        case 'aside':
            return ON_NEWEST;
        case 'next':
            if (!isOpen || answerIndex(answers, viewed) === answers.length - 1) return CLOSED;
            return { isOpen, viewed: stepAnswer(answers, viewed, 1) };
        case 'previous':
            if (answers.length === 0) return state;
            return isOpen ? { isOpen, viewed: stepAnswer(answers, viewed, -1) } : ON_NEWEST;
        default:
            return isOpen ? state : ON_NEWEST;
    }
}

/** For the button and the hotkey. Starting tells the same problems as the check, so nobody has to wait for the check. */
export const canStart = (state: ProviderInfo['state'] | undefined, canListen: boolean) => canListen && (state === 'ready' || state === 'checking');

export function elapsed(startedAt: number, now: number): string {
    const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
    const pad = (value: number) => value.toString().padStart(2, '0');
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`;
}

export const formatDate = (time: number) => new Date(time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
export const formatTime = (time: number) => new Date(time).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const count = (value: number, word: string) => `${value} ${word}${value === 1 ? '' : 's'}`;

/** "1 hour 5 minutes" */
export function formatLength(ms: number): string {
    if (ms < 60_000) return 'under a minute';
    const minutes = Math.round(ms / 60_000);
    const parts = [minutes >= 60 && count(Math.floor(minutes / 60), 'hour'), minutes % 60 > 0 && count(minutes % 60, 'minute')];
    return parts.filter(Boolean).join(' ');
}

/** Counts days of the calendar. In local time some have 23 or 25 hours. */
function dayNumber(time: number) {
    const date = new Date(time);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/** "62% of usage left, renews at 16:40", or "renews Dec 28, 09:00" on another day. */
export function describeUsage({ percentLeft, resetsAt }: Usage, now: number): string {
    const left = percentLeft === 0 ? 'no usage left' : `${percentLeft}% of usage left`;
    if (resetsAt === null) return left;
    const day = new Date(resetsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    return `${left}, renews ${dayNumber(resetsAt) === dayNumber(now) ? 'at' : `${day},`} ${formatTime(resetsAt)}`;
}

/** Today, Yesterday, the weekday for the five days before, then the date. */
export function dayLabel(time: number, now: number): string {
    const daysAgo = dayNumber(now) - dayNumber(time);
    if (daysAgo === 0) return 'Today';
    if (daysAgo === 1) return 'Yesterday';
    return daysAgo > 1 && daysAgo < 7 ? new Date(time).toLocaleDateString('en-US', { weekday: 'long' }) : formatDate(time);
}

/** Newest first. By calendar days, not by 24 hours. */
export function groupByDay(
    sessions: ReadonlyArray<SessionSummary>,
    now: number
): ReadonlyArray<{ readonly label: string; readonly sessions: ReadonlyArray<SessionSummary> }> {
    const sorted = sessions.toSorted((a, b) => b.createdAt - a.createdAt);
    return Array.from(
        Map.groupBy(sorted, ({ createdAt }) => dayLabel(createdAt, now)),
        ([label, sessions]) => ({ label, sessions })
    );
}

/** "11:20, 5 answers, 1 screenshot" */
export function describeSession({ createdAt, messageCount, screenCount, hasFullText }: SessionSummary): string {
    const parts = [messageCount > 0 && count(messageCount, 'answer'), screenCount > 0 && count(screenCount, 'screenshot')].filter(Boolean);
    return [formatTime(createdAt), ...(parts.length > 0 ? parts : [hasFullText ? 'no answers' : 'empty'])].join(', ');
}

/** `found`: the calls that have the words in a question, an answer or the full text. */
export function searchSessions(sessions: ReadonlyArray<SessionSummary>, query: string, now: number, found: ReadonlyMap<string, unknown>) {
    const text = query.trim().toLowerCase();
    return sessions.filter(session => {
        const { profile, createdAt } = session;
        const lines = [profileName(profile), describeSession(session), dayLabel(createdAt, now), formatDate(createdAt)];
        return found.has(session.id) || lines.some(line => line.toLowerCase().includes(text));
    });
}

/** Matches each word of a search, or null without one. Longer ones first: "in" must not take the beginning of "index". */
export function wordPattern(query: string): RegExp | null {
    const words = query.split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;
    const escaped = words.sort((a, b) => b.length - a.length).map(word => word.replace(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`));
    return new RegExp(`(${escaped.join('|')})`, 'giu');
}

/** The colours of each are in themes.css. */
export const THEMES: Record<string, string> = {
    dark: 'Dark',
    light: 'Light',
    midnight: 'Midnight Blue',
    sepia: 'Sepia',
    catppuccin: 'Catppuccin Mocha',
    gruvbox: 'Gruvbox Dark',
    rosepine: 'Rosé Pine',
    solarized: 'Solarized Dark',
    tokyonight: 'Tokyo Night',
};

export const themeOf = (id: string) => (Object.hasOwn(THEMES, id) ? id : 'dark');
