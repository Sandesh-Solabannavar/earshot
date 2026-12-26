import { DEFAULT_KEYBINDS, NO_NOTES, type SessionState, type SessionSummary, type Settings } from '@earshot/contracts';

/** With everything a start needs. */
export const settings: Settings = {
    onboarded: true,
    defaultModel: { provider: 'claude', model: 'm', effort: null },
    fallbackModel: null,
    transcriptionProvider: 'openai',
    hasKey: { openai: true, groq: false },
    customPrompt: '',
    notes: NO_NOTES,
    screenshotPrompt: '',
    profile: 'interview',
    language: 'en',
    imageQuality: 'low',
    audioMode: 'speaker_only',
    fontSize: 16,
    opacity: 1,
    marker: true,
    hearNames: false,
    useGraphicsCard: true,
    fullText: false,
    hideFromTaskbar: true,
    answerTo: 'everything',
    otherComputers: false,
    readOpenFile: false,
    theme: 'dark',
    keybinds: DEFAULT_KEYBINDS,
};
export const idle: SessionState = {
    status: 'idle',
    message: '',
    isError: false,
    startedAt: null,
    provider: null,
    model: null,
    asked: null,
    sound: null,
    answers: [],
};
export const provider = {
    id: 'claude',
    name: 'Claude',
    state: 'ready',
    message: '',
    signInCommand: 'claude auth login',
    models: [],
} as const;
/** A saved call, at a local time. */
export const summary = (id: string, date: string, change: Partial<SessionSummary> = {}): SessionSummary => {
    const createdAt = new Date(date).getTime();
    return { id, createdAt, lastUpdated: createdAt, messageCount: 0, screenCount: 0, hasFullText: false, profile: null, ...change };
};
