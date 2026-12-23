type Environment = Readonly<Record<string, string | undefined>>;

const only = (env: Environment, isWanted: (name: string) => boolean): Record<string, string> =>
    Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && isWanted(entry[0])));

/** Without this, an API key in the environment would be billed instead of the subscription. The keys of the others are not its business. */
export const claudeEnvironment = (env: Environment) =>
    only(env, name => name === 'CLAUDE_CONFIG_DIR' || !/^(CLAUDE|ANTHROPIC|OPENAI|CODEX|GEMINI|GOOGLE)/i.test(name));

/** Only what a sound program needs to find its server and settings. */
export const soundEnvironment = (env: Environment) => only(env, name => /^(PATH$|HOME$|XDG_|PULSE_|PIPEWIRE_)/.test(name));
