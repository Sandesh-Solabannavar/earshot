# Working on Earshot

Earshot listens to a call and shows an answer from Claude, Codex or Antigravity while the user talks. The [README](README.md) says what it does and where the code is.

## Commands

You need Node.js 24.

```bash
npm install
npm run dev          # the app with live reload
npm run dev:agent    # the same for an AI agent, off-screen and with nothing of yours (Linux)
npm test             # all tests
npm run typecheck
npm run log          # what the log says about the calls of the last 7 days, or `npm run log 30`
npm run make -w @earshot/desktop    # the installer, or on Linux the AppImage and the .deb
```

To try a change in the real app, use `npm run dev:agent`, never `npm run dev`, which uses the real settings, calls and accounts of the user. It needs `Xvfb`, and prints the port for `agent-browser connect`. The AI programs are the fake ones of the tests, and the call is silent. To start a session, choose OpenAI as the service and save any text as the key: silence is never sent. Do not press **Download**, which gets the real speech model. Stop it with `Ctrl` + `C` or SIGTERM.

Before a commit, run the tests and the type check, and `npx prettier --write` on the files you changed. There is no linter.

## Code

- TypeScript is strict. Write no `any`; describe data with a type, or with a schema when it comes from outside.
- `packages/contracts` holds the types that the page and the server share. What the page can ask of the window is in `apps/desktop/src/bridge.ts`.
- The page has no access to Node.js. It reaches the desktop only through `apps/desktop/src/preload.ts`, and the other side checks everything that comes in.
- Keep slow work, above all sound, away from the thread that draws the page.
- What only one system needs goes into a file of its own, such as `hyprland.ts`. A change for one system must not change another.
- Make the smallest complete change. Add no option that nobody asked for.

## Screens

- Buttons, dialogs and the like come from [shadcn/ui](https://ui.shadcn.com) and are in `apps/web/src/components/ui`. Add one with `npx shadcn@latest add <name>` in `apps/web`.
- Colours are CSS variables, so that every theme works. Join class names with `cn()` from `@/utils/tailwind`.

## Tests

- Every new feature and every fixed mistake gets a test.
- Tests never ask a real provider and never use the network.
- Tests set `EARSHOT_CONFIG_DIR` to a temporary folder. Without it they would change the real settings and calls of the user.
- `npm run check:providers` asks the real Claude, Codex and Antigravity. Run it by hand after a change to how they are started.

## Privacy

- Never log or print a key, what was said, a question or an answer. This is also true for error messages.
- The log of the app holds only names of events, numbers and fixed words. What can be in it is in `apps/server/src/log.ts`.
- Store only what the app needs. **Delete everything** in Settings has to remove all of it.
- Never print, copy or change the user's own sign-in of a CLI. The app keeps a sign-in of its own for Codex, and on Windows also for Antigravity.
- When something new is stored or sent, say so in the README.

## Releases

A tag such as `v1.0.0` on `master` runs the tests, builds the app for Windows and Linux and the extension for VS Code, and publishes them. Installed apps find the new version by themselves.
