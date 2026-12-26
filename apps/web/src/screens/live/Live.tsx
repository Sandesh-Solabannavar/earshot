import type { HotkeyAction, Settings } from '@earshot/contracts';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { closeStill } from '../../capture/screenshot.ts';
import { ask, recap, shorten, typeInEditor } from '../../client.ts';
import { makePressFilter } from '../../keybind.ts';
import { setState, useStore } from '../../store.ts';
import { answerIndex, type CardEvent, cardAfter, type CardState } from '../../view.ts';
import { Bar } from './Bar.tsx';
import { Card } from './Card.tsx';
import { PartCard } from './PartCard.tsx';

/** The desktop app keeps the window below this part of the screen's free area too. */
const MAX_PART = 0.8;

const heightOf = (element: Element) => element.getBoundingClientRect().height;

/** The whole page during a session. The window is as high as this says. */
export function Live({ settings, isClickThrough, isEraseAsked }: { settings: Settings; isClickThrough: boolean; isEraseAsked: boolean }) {
    const { session, error, part, still } = useStore();
    const { answers } = session;
    const [card, setCard] = useState<CardState>({ isOpen: false, viewed: null });
    /** Here, so that it is still there after the card was closed. */
    const [text, setText] = useState('');
    const root = useRef<HTMLDivElement>(null);
    const cardElement = useRef<HTMLDivElement>(null);
    /** Scrolls. */
    const view = useRef<HTMLElement>(null);
    /** What is in it, in full height. */
    const content = useRef<HTMLDivElement>(null);
    const box = useRef<HTMLInputElement>(null);
    const typeButton = useRef<HTMLButtonElement>(null);
    const partButton = useRef<HTMLButtonElement>(null);
    const partElement = useRef<HTMLDivElement>(null);
    const { desktop } = window;

    /** The newest state. Two events can come before the page is drawn again. */
    const latest = useRef(card);

    const index = answerIndex(answers, card.viewed);
    const answer = answers[index];
    /** The still picture takes its place. */
    const isCardShown = card.isOpen && !still;
    const newest = answers.at(-1);
    const problem = error || (session.isError ? session.message : '');

    function change(event: CardEvent) {
        const next = cardAfter(latest.current, event, answers);
        latest.current = next;
        // The focus would be lost with the card.
        if (!next.isOpen && cardElement.current?.contains(document.activeElement)) typeButton.current!.focus();
        setCard(next);
    }

    const canAsk = session.status === 'listening';
    const askShorter = () => canAsk && answer && void shorten(answer.id);
    const askRecap = () => canAsk && void recap();

    /** Types only what the user sees. An answer can also have a command to install something, or an example, which are shorter. */
    function typeCode() {
        // As with the button that copies the code.
        const codes = Array.from(content.current?.querySelectorAll('pre') ?? [], ({ textContent, dataset }) => ({
            code: textContent.replace(/\n$/, ''),
            isNewVersion: dataset.newVersion !== undefined,
            isWhole: dataset.newVersion === 'true',
        }));
        const [longest] = codes.toSorted((a, b) => Number(b.isNewVersion) - Number(a.isNewVersion) || b.code.length - a.code.length);
        if (!isCardShown || !answer) setState({ error: 'Open the answer with the code, then press the keys again.' });
        else if (!answer.done) setState({ error: 'The answer is not finished yet. Press the keys again when it is.' });
        else if (!longest?.code) setState({ error: 'This answer has no code to type.' });
        else if (!longest.isNewVersion) void typeInEditor(longest.code);
        // It would type the whole file into the file, or take away what is missing.
        else if (!answer.fileVersion || !longest.isWhole)
            setState({ error: 'This answer cannot change the open file: it is not complete, or the AI did not see the file. Ask again.' });
        else void typeInEditor(longest.code, answer.fileVersion);
    }

    const onChange = useEffectEvent(change);
    useEffect(() => {
        if (newest) onChange(newest.kind === 'aside' ? 'aside' : 'arrived');
    }, [newest?.id]);
    useEffect(() => {
        if (problem) onChange('problem');
    }, [problem]);

    const [isNewPress] = useState(makePressFilter);
    const onHotkey = useEffectEvent((action: HotkeyAction) => {
        const { current } = view;
        if (action === 'previousResponse') change('previous');
        if (action === 'nextResponse') change('next');
        if ((action === 'shorter' || action === 'recap') && isNewPress(action)) (action === 'shorter' ? askShorter : askRecap)();
        if (action === 'typeCode' && isNewPress(action)) typeCode();
        if (action === 'scrollUp') current?.scrollBy(0, current.clientHeight * -0.3);
        if (action === 'scrollDown') current?.scrollBy(0, current.clientHeight * 0.3);
    });
    useEffect(() => desktop?.onHotkey(action => onHotkey(action)), [desktop]);

    /** The last height, and the running answer that was shown then. */
    const told = useRef<{ runningId: string | undefined; height: number; sent: number | undefined }>({
        runningId: undefined,
        height: 0,
        sent: undefined,
    });
    const isFirstObserve = useRef(true);
    const tellHeight = useEffectEvent((force = false) => {
        // The window can still be too small, or stay smaller than wanted. What is cut off or scrolled away counts too.
        const hidden = view.current && content.current ? Math.max(0, heightOf(content.current) - heightOf(view.current)) : 0;
        const shown = Math.max(heightOf(root.current!), root.current!.scrollHeight);
        const wanted = Math.min(shown + hidden, MAX_PART * window.screen.availHeight);
        const runningId = isCardShown && answer && !answer.done ? answer.id : undefined;
        const mustGrow = runningId !== undefined && runningId === told.current.runningId;
        const height = mustGrow ? Math.max(told.current.height, wanted) : wanted;
        const isNew = force || height !== told.current.sent;
        told.current = { runningId, height, sent: isNew ? height : told.current.sent };
        if (isNew) desktop?.setLiveHeight(height);
    });
    const hasAnswer = isCardShown && newest !== undefined;
    // Calls back only after all effects, so after App has made the window a bar. Before that the height would be ignored.
    useEffect(() => {
        const observer = new ResizeObserver(() => {
            tellHeight(isFirstObserve.current);
            isFirstObserve.current = false;
        });
        observer.observe(root.current!);
        if (hasAnswer) observer.observe(content.current!);
        // Its picture has a height only once it is loaded.
        if (still) observer.observe(partElement.current!);
        return () => observer.disconnect();
    }, [hasAnswer, still]);
    // In a window that is as high as the page, nothing gets larger when something is added. The answer part only gets smaller.
    useEffect(() => tellHeight());

    async function send() {
        const question = text.trim();
        // The server takes no question before the session runs.
        if (!question || session.status === 'starting') return;
        // The text stays when it was refused, or when more was typed in the meantime.
        if (await ask(question)) setText(current => (current === text ? '' : current));
    }

    return (
        <div ref={root} className="flex max-h-screen flex-col gap-2.5">
            <Bar
                keybinds={settings.keybinds}
                canWait={settings.answerTo !== 'everything'}
                isClickThrough={isClickThrough}
                isEraseAsked={isEraseAsked}
                hasProblem={problem !== ''}
                typeButton={typeButton}
                partButton={partButton}
                onType={() => {
                    flushSync(() => {
                        closeStill();
                        change('typing');
                    });
                    box.current!.focus();
                }}
            />
            {still && <PartCard element={partElement} button={partButton} still={still} part={part} />}
            {isCardShown && (
                <Card
                    element={cardElement}
                    view={view}
                    content={content}
                    box={box}
                    answer={answer}
                    index={index}
                    count={answers.length}
                    problem={problem}
                    fontSize={settings.fontSize}
                    hasMarker={settings.marker}
                    keybinds={settings.keybinds}
                    canAsk={canAsk}
                    onShorter={askShorter}
                    onRecap={askRecap}
                    text={text}
                    onText={setText}
                    onSend={send}
                    onChange={change}
                />
            )}
        </div>
    );
}
