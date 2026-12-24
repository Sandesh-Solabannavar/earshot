import { MAX_QUERY, type SearchHit } from '@earshot/contracts';
import { Plus, Search, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { loadHistory } from '../../client.ts';
import logo from '../../logo.svg';
import { useStore } from '../../store.ts';
import { UpdateButton } from '../UpdateButton.tsx';
import { describeSession, groupByDay, profileName, searchSessions, wordPattern } from '../../view.ts';

const CURRENT = 'aria-[current=page]:bg-secondary aria-[current=page]:text-secondary-foreground';

/** The answer to a search. Until there is a newer one, it stays in the list. */
export interface Found {
    readonly query: string;
    /** By the id of the call. */
    readonly hits: ReadonlyMap<string, SearchHit>;
    /** Why the search failed, or empty. */
    readonly error: string;
}

/** The place in a call that has the words. */
function Place({ text, pattern }: { text: string; pattern: RegExp }) {
    return (
        <span className="mt-1 line-clamp-2 text-sm font-normal text-soft">
            {/* With a group in the pattern, every second part is a word. */}
            {text.split(pattern).map((part, index) =>
                index % 2 ? (
                    <mark key={index} className="rounded-xs bg-ring text-background">
                        {part}
                    </mark>
                ) : (
                    part
                )
            )}
        </span>
    );
}

function Calls({ query, found, openId, onOpen }: { query: string; found: Found; openId: string | undefined; onOpen: (id: string) => void }) {
    const { history, historyError } = useStore();
    const now = Date.now();
    if (history === undefined) {
        return (
            <p role="status" className="px-2.5 py-3 text-soft">
                Loading...
            </p>
        );
    }
    if (history === null) {
        return (
            <div className="px-2.5 py-3">
                <p role="status" className="wrap-anywhere text-soft">
                    Your calls could not be loaded. {historyError}
                </p>
                <Button variant="secondary" size="sm" className="mt-2.5" onClick={loadHistory}>
                    Try again
                </Button>
            </div>
        );
    }
    const days = groupByDay(searchSessions(history, query, now, found.hits), now);
    const pattern = wordPattern(query);
    const problem = found.error && (
        <p role="status" className="px-2.5 py-3 wrap-anywhere text-soft">
            Your calls could not be searched. {found.error}
        </p>
    );
    if (days.length === 0) {
        if (problem) return problem;
        return (
            <p role="status" className="px-2.5 py-3 text-soft">
                {history.length === 0 ? 'Your calls will be listed here.' : found.query === query.trim() ? 'No call matches.' : 'Searching...'}
            </p>
        );
    }
    return (
        <>
            {problem}
            {days.map(({ label, sessions }) => (
                <section key={label}>
                    <h2 className="mt-3 mb-0.5 px-2.5 text-sm font-semibold text-muted-foreground">{label}</h2>
                    <ul>
                        {sessions.map(session => {
                            const hit = found.hits.get(session.id);
                            return (
                                <li key={session.id}>
                                    <button
                                        type="button"
                                        aria-current={session.id === openId ? 'page' : undefined}
                                        className={`w-full rounded-[10px] px-2.5 py-2 text-left leading-snug font-semibold wrap-anywhere hover:bg-secondary focus-visible:-outline-offset-2 ${CURRENT}`}
                                        onClick={() => onOpen(session.id)}
                                    >
                                        {profileName(session.profile)}
                                        <span className="mt-0.5 block text-sm font-normal text-soft">{describeSession(session)}</span>
                                        {hit && pattern && <Place text={hit.text} pattern={pattern} />}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                </section>
            ))}
        </>
    );
}

/** Only when there is a new version. The settings always show the state. */
function Update() {
    const { update } = useStore();
    if (!update?.version) return null;
    return (
        <div className="mt-2 shrink-0">
            {update.error && (
                <p role="alert" className="mb-2 px-2.5 text-sm wrap-anywhere text-destructive">
                    {update.error}
                </p>
            )}
            <UpdateButton update={update} className="h-10 w-full rounded-[10px]" />
        </div>
    );
}

export function Sidebar({
    query,
    onQuery,
    found,
    openId,
    onNew,
    onOpen,
    onSettings,
}: {
    query: string;
    onQuery: (query: string) => void;
    found: Found;
    /** The past call that is shown. Without one, Home is. */
    openId: string | undefined;
    onNew: () => void;
    onOpen: (id: string) => void;
    onSettings: () => void;
}) {
    return (
        // It scrolls as a whole only in a window that is too low for its fixed parts.
        <nav aria-label="Calls" className="flex w-68 shrink-0 flex-col overflow-y-auto bg-side px-3.5 pb-3.5 max-md:w-56">
            <p className="-mx-3.5 flex shrink-0 items-center gap-2 px-5.5 pt-5 pb-3.5 text-lg leading-tight font-bold select-none window-drag">
                <img src={logo} alt="" draggable={false} className="size-6" />
                Earshot
            </p>
            <Button
                variant="ghost"
                className={`mb-2 h-10 justify-start gap-2.5 rounded-[10px] px-2.5 text-[15px] font-semibold hover:bg-secondary ${CURRENT}`}
                aria-current={openId === undefined ? 'page' : undefined}
                onClick={onNew}
            >
                <Plus />
                New session
            </Button>
            <div className="relative shrink-0">
                <Search aria-hidden className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
                <Input
                    type="search"
                    aria-label="Search your calls"
                    placeholder="Search your calls"
                    className="rounded-[10px] bg-background pl-9 text-[15px] md:text-[15px]"
                    maxLength={MAX_QUERY}
                    value={query}
                    onChange={({ target }) => onQuery(target.value)}
                />
            </div>
            <div className="-mx-1 min-h-36 flex-1 overflow-y-auto px-1 pb-2">
                <Calls query={query} found={found} openId={openId} onOpen={onOpen} />
            </div>
            <Update />
            <Button
                variant="ghost"
                className="mt-1 h-10 justify-start gap-2.5 rounded-[10px] px-2.5 text-[15px] text-soft hover:bg-secondary"
                onClick={onSettings}
            >
                <SlidersHorizontal />
                Settings
            </Button>
        </nav>
    );
}
