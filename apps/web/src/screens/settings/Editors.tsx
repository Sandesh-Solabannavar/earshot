import type { Settings } from '@earshot/contracts';
import { Check, Copy } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { cn } from '@/utils/tailwind';
import { pairEditor, removeEditor } from '../../client.ts';
import { useCopy } from '../../Copy.tsx';
import { showKeys } from '../../keybind.ts';
import { useStore } from '../../store.ts';
import { Page, Row, save, Section } from './rows.tsx';

/** The code is only copied and never shown, because the screen can be shared. */
function ConnectRow() {
    const { copied, copy } = useCopy();
    const [hasCode, setHasCode] = useState(false);

    async function connect() {
        const code = await pairEditor();
        if (code === undefined) return;
        await copy(code);
        setHasCode(true);
    }

    return (
        <Row
            label="Connect VS Code"
            hint={
                hasCode ? (
                    <span role="status">
                        In VS Code press Ctrl + Shift + P, choose "Earshot: Connect to Earshot" and paste the code. It works once, within 10 minutes.
                        Give it to nobody: whoever has it can connect.
                    </span>
                ) : (
                    "Copies a code for VS Code. Install Earshot's extension there first."
                )
            }
        >
            <Button
                variant="secondary"
                size="sm"
                className={cn(copied?.worked && 'text-ok', copied?.worked === false && 'text-destructive')}
                aria-live="polite"
                onClick={() => connect()}
            >
                {copied?.worked ? <Check /> : <Copy />}
                {copied ? (copied.worked ? 'Copied' : 'Not copied') : 'Copy a code'}
            </Button>
        </Row>
    );
}

export function Editors({ settings: { keybinds, otherComputers, readOpenFile } }: { settings: Settings }) {
    const { editors } = useStore();
    const othersId = useId();
    const readId = useId();
    return (
        <Page
            title="VS Code"
            intro={`During a call, ${showKeys(keybinds.typeCode)} types the code of the answer you see into the file that is open in VS Code, letter by letter. When the answer changes that file, it types only what is different. VS Code shows that an AI is typing.`}
        >
            <div className="mt-3">
                <Row
                    label="VS Code on other computers"
                    hint={
                        otherComputers
                            ? 'They can connect over the network, encrypted and only with a code that you copy from now on. Your system may ask once whether to allow it.'
                            : 'Now only VS Code on this computer can connect.'
                    }
                    controlId={othersId}
                >
                    <Switch id={othersId} checked={otherComputers} onCheckedChange={otherComputers => save({ otherComputers })} />
                </Row>
                <ConnectRow />
                <Row
                    label="Let the AI read the open file"
                    hint={
                        readOpenFile
                            ? 'In a call, the file you see in VS Code goes to the AI you picked, with each question, so that it can change it. Never another file. Check first that you may share it.'
                            : 'Now the AI does not see your file, and can only write new code.'
                    }
                    controlId={readId}
                >
                    <Switch id={readId} checked={readOpenFile} onCheckedChange={readOpenFile => save({ readOpenFile })} />
                </Row>
            </div>
            {editors?.error && (
                <p role="alert" className="mt-3 text-destructive">
                    {editors.error}
                </p>
            )}
            {editors && editors.computers.length > 0 && (
                <Section title="Computers">
                    {editors.computers.map(({ id, name, isConnected }) => (
                        <Row key={id} label={name} hint={isConnected ? <span className="text-ok">Connected</span> : 'Not connected'}>
                            <Button variant="destructive" size="sm" aria-label={`Remove ${name}`} onClick={() => removeEditor(id)}>
                                Remove
                            </Button>
                        </Row>
                    ))}
                </Section>
            )}
        </Page>
    );
}
