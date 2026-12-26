<p align="center">
    <img src="apps/web/src/logo.svg" alt="" width="112">
</p>

<h1 align="center">Earshot</h1>

<p align="center">A quiet helper for live calls. It hears the question and shows you an answer while you talk.</p>

Earshot is a desktop app for Windows and Linux. During a call it turns the speech into text, sends each question to the AI you picked, and shows the answer in a small bar on your screen.

## What it does

- **Answers from your own subscription.** Pick Claude, Codex or Antigravity. No AI API key is needed.
- **Every model, with its effort.** Choose any model that your subscription has, and how long it thinks. A fallback model takes over when your first choice is out of usage, also during a call.
- **Hears the call and, if you want, your microphone.** Works with any call app, because it uses the sound of the computer.
- **Turns speech into text on your own computer,** for free and in 13 languages. The sound of your calls then stays there. For other languages, or a slow computer, use a key from OpenAI or Groq.
- **Answers every sentence, only questions, or only when you ask.** You choose it in Settings, under **Listening**. A question is what the speech service writes with a question mark, and in English also a request such as "Tell me about...". For the rest, one shortcut answers what was just said.
- **Shorter and Recap.** Below each answer, one button makes it shorter and one gives you the main points of the call so far.
- **Sees your screen when you ask.** One shortcut takes a screenshot and explains or solves what is on it. You can say how, such as only the code, in Python. You can also draw a frame around the part of the screen it may show.
- **Stays out of the way.** The bar stays on top and lets clicks through. On Windows it is hidden from screen sharing, and also from Alt+Tab and the taskbar until you switch that off on Home. On Linux it is not.
- **Types the code in VS Code.** One shortcut types the code of an answer into the file that is open in VS Code, letter by letter, so that everybody in a meeting can follow it. VS Code shows that an AI is typing. It also works with VS Code on another computer.
- **Knows your background.** Add your CV for every call, and notes of their own for each kind of call, such as the job post for an interview. You can load them from a PDF, text or Markdown file.
- **Keeps past calls** on your computer, and finds them by the words in their questions and answers. **Copy call** copies a whole one as text. If you switch it on, everything that was said is saved too, and you can read, copy and search it.
- **Writes a summary after the call,** with the next steps and a draft of your follow-up email, when you ask for it.

## Install on Windows

1. Download `Earshot-Setup.exe` from the [latest release](../../releases/latest) and run it. It needs no administrator.
2. The installer is not signed, so Windows may warn you. Choose **More info**, then **Run anyway**.
3. Follow the first screen of the app.

Version 0.0.3 and older cannot update themselves. Uninstall them once in the Windows settings, then install the new one. Your settings and calls stay.

## Install on Linux

Get one of these from the [latest release](../../releases/latest):

- **Debian and Ubuntu:** `Earshot.deb`. Install it with `sudo apt install ./Earshot.deb`. It brings along everything the app needs. On Ubuntu 24.04 and newer use this one, because Ubuntu does not let the AppImage use the sandbox that Codex and Antigravity need.
- **Others:** `Earshot.AppImage`. Make it executable with `chmod +x Earshot.AppImage`, then start it.

## Updates

The app looks for a new version when it starts and every hour. When there is one, a button in the sidebar downloads it, and then restarts the app with it. Nothing is downloaded or installed until you press the button. The `.deb` asks for your password. You can also check in **Settings**, under **General**.

## What you need

- At least one of these programs, with an account for it: `claude`, `codex` or `agy` (Antigravity). On Windows, Codex and Antigravity have a **Sign in** button in the app. Elsewhere the app shows what to run.
- For speech to text on your own computer: 335 MB of disk space for the speech model, which the app downloads once when you press the button, and about 800 MB of free memory during a call. When there is a graphics card that works with [Vulkan](https://www.vulkan.org), it gets ready soon after a call starts and uses about 400 MB of its memory. In the first call this can take half a minute. Then it and the processor both turn the next sentence into text, and the faster one goes on with the call. If the graphics card fails, the processor goes on by itself. You can switch it off in Settings, under **Listening**. It works in English, French, German, Italian, Spanish, Portuguese, Dutch, Polish, Mandarin Chinese, Japanese, Korean, Vietnamese and Arabic.
- Or a key from OpenAI or Groq. Then that service turns speech into text and bills you for it.
- Only with the AppImage: the packages `bubblewrap`, `pulseaudio-utils` (or `libpulse` on Arch) and, for Antigravity, `xdg-dbus-proxy`.

## Shortcuts

| Keys                                     | What they do                            |
| ---------------------------------------- | --------------------------------------- |
| `Ctrl` + `Enter`                         | Start, then take a screenshot           |
| `Ctrl` + `Shift` + `Enter`               | Answer now, without waiting for a pause |
| `Ctrl` + `Shift` + `,`                   | Make the answer shorter                 |
| `Ctrl` + `Shift` + `.`                   | Recap of the call so far                |
| `Ctrl` + `Shift` + `/`                   | Type the code of the answer in VS Code  |
| `Ctrl` + `[` and `Ctrl` + `]`            | Previous and next answer                |
| `Ctrl` + `Shift` + `Up` or `Down`        | Scroll the answer                       |
| `Ctrl` + `\`                             | Show or hide the window                 |
| `Ctrl` + `M`                             | Let clicks pass through                 |
| `Ctrl` + `Up`, `Down`, `Left` or `Right` | Move the window                         |
| `Ctrl` + `Shift` + `E`, twice            | Erase everything and quit               |

Without a call, only three of them are active, so that the other keys work in your other programs: show or hide the window, erase, and `Ctrl` + `Enter` while the window is open. Hide or minimize the window to use `Ctrl` + `Enter` elsewhere.

You can change all of them in Settings. The app tells you there and on Home when another program uses the same keys. Some Linux desktops do not let it find out.

## Type in VS Code

1. Download `earshot-vscode.vsix` from the [latest release](../../releases/latest). In VS Code, open the page **Extensions**, choose **Install from VSIX...** in its menu (**...**) and pick the file. It does not update itself, so do this again when a new version of Earshot no longer works with it.
2. In Earshot, open **Settings**, then **VS Code**. For VS Code on another computer, switch on **VS Code on other computers** first. Press **Copy a code**.
3. In VS Code press `Ctrl` + `Shift` + `P`, choose **Earshot: Connect to Earshot** and paste the code. You do this once for each computer.
4. During a call, open the answer with the code, click in VS Code where it should go, and press `Ctrl` + `Shift` + `/`. `Esc` in VS Code stops the typing.

Only this shortcut starts the typing, never something that is said in the call. With several windows of VS Code, it types in the one you used last. If an answer has several pieces of code, it types the longest one.

It can also change a program that is already there. Switch on **Let the AI read the open file** on the same page of the settings, and check first that you may share the file. In a call, the file you see in VS Code then goes to the AI with each question. Ask for the change, or let the others ask. The answer has the whole new file, and the same shortcut changes only what is different. When you have changed the file since you asked, or opened another one, Earshot says so and leaves it alone. Ask again then. The file can have up to 20,000 characters.

VS Code calls Earshot, at port 27429 of its computer. A firewall there has to allow that port for other computers. If they are in different networks, connect these with a VPN such as [Tailscale](https://tailscale.com). When Earshot has another address later, write it in the settings of VS Code under **Earshot: Address**.

## Your data

- Settings, your notes, keys and past calls are in the folder `.config/earshot` in your user folder, and are not encrypted. Past calls are in the database `sessions.sqlite`, the speech model is in the folder `speech`, and the rest are plain files.
- With **On this computer** as the service in Settings, under **Listening**, the sound never leaves your computer. When you press **Download**, the app gets the speech model from Hugging Face and checks that it is the right file. Hugging Face sees your internet address, like every website. After that, turning speech into text needs no internet. **Remove** deletes the model. The app never switches to another service by itself. The points below about OpenAI and Groq are only for calls with one of them.
- With OpenAI or Groq as the service, the sound goes there. The text, your notes and the screenshots go to the AI you picked. Of your notes these are **About you** and those for the kind of call you chose, never those for another kind. They are also saved with the past call. A file you load notes from is read in the app. Only the text you save is kept, not the file. What you wrote **For screenshots** goes with each screenshot, and is saved with it in the past call. When you chose a part of the screen, only that part is sent. The picture you choose it on stays in the app and is not saved, and the part is forgotten when the call or the sharing ends. The app also asks GitHub whether there is a new version. Nothing else leaves your computer.
- **Test the sound** on Home listens for up to 10 seconds, and turns that sound into text as in a call. It shows the text, but does not save it or send it to the AI you picked.
- With **Only questions** or **Only when I ask** in Settings, everything is still turned into text. What is not answered waits in memory, and goes to the AI you picked with the next question. Only then is it also saved in the past call, unless you save the full text. **Recap** sends it too, but leaves it waiting.
- **Save the full text of calls** in Settings is off until you switch it on. Then every sentence that is turned into text is saved with the call, also what other people say and what nobody answered. It is not encrypted, and the sound is never saved. In some places you need the permission of the others first. Saving it sends nothing more to the AI. Only when you ask for a summary of that call, the full text goes to the AI you picked. It is deleted with the call.
- What **Shorter** and **Recap** give you is saved with the past call like every answer.
- With **Listen for names from your notes** in Settings, names and terms from the same notes also go to OpenAI or Groq with the sound, so that they are spelled right. It is off until you switch it on. Email addresses, links and phone numbers are left out.
- **Write summary and follow-up** in a past call sends what is saved of this call to the AI you picked, or to the fallback model when the usage has run out: the questions, the answers, the answers about screenshots, the full text if it was saved, and your notes for it. The text that comes back is saved with the call and deleted with it. The app sends no email.
- The copy buttons put text on the normal clipboard, where other programs can read it. **Delete everything** does not empty it.
- To show on Home how much usage is left, the app asks Claude Code, Codex or Antigravity, at most every 5 minutes. With a fallback model it also asks at the start of a call whether your subscription is used up. It does not store the answers.
- When the usage runs out during a call, the same notes, the last questions and answers, and the screenshot that is being answered also go to the AI of the fallback model. The past call then names both models.
- The connection to VS Code is encrypted, and each side proves that it has the same secret key. Nobody else can read it or type. Earshot sends only the code to type, and gets back the name of the computer, when its window is used and whether the typing worked. It gets nothing from your files, unless you switch on **Let the AI read the open file**. Then it gets the file you see in VS Code with each question in a call, and gives it to the AI you picked, or to the fallback model when the usage has run out. VS Code shows it each time. Earshot does not save the file, but an answer with the new version of it is saved with the past call. The code you copy works once, within 10 minutes. After that both use a new key: VS Code keeps it encrypted, and Earshot keeps it with the name of the computer in the file `editors.json`, not encrypted, like your other keys. Earshot listens for VS Code only once you have copied a code, and not when the list of computers is empty and no code is waiting. Other computers can reach it only while you allow them. **Remove** in Settings ends the connection of a computer for good. In VS Code, **Earshot: Disconnect from Earshot** deletes its key.
- Codex and Antigravity run in a sandbox that cannot open your files. Claude runs without any tools.
- To find out later why something was slow or went wrong, the app keeps a log in the folder `log`, of at most 2 MB. It says when the app and each call began and ended, which AI and speech service were used, how long each step took, and what kind of error came up. It never holds what was said, a question, an answer, your notes or a key. It also keeps the times of calls you have deleted, until newer entries take their place. The app never sends it. **Problem report** in Settings, **Your data**, shows what it says about the last 7 days, and you can copy that to pass it on.
- **Delete everything** in Settings, or `Ctrl` + `Shift` + `E` twice within 5 seconds, removes everything the app has stored, also the speech model.

## Develop

You need Node.js 24.

```bash
npm install
npm run dev          # the app with live reload
npm run dev:agent    # the same for an AI agent, off-screen and with nothing of yours (Linux)
npm test             # all tests
npm run typecheck
npm run log          # what the log of this computer says about the last 7 days
npm run make -w @earshot/desktop    # the installer, or on Linux the AppImage and the .deb
npm run make -w earshot-vscode      # the extension for VS Code, apps/vscode/dist/earshot-vscode.vsix
```

| Folder               | What is in it                                    |
| -------------------- | ------------------------------------------------ |
| `apps/desktop`       | The window, the shortcuts and the installer      |
| `apps/server`        | Speech to text, the AI programs, the stored data |
| `apps/web`           | What you see                                     |
| `apps/vscode`        | The extension for VS Code that types code        |
| `packages/contracts` | The types they share                             |

To release, merge to `master` and push a tag such as `v1.0.0`. GitHub then runs the tests and publishes the installer, the AppImage, the `.deb` and the extension for VS Code. The `.yml` and `.blockmap` files in a release are for the updates.

## License

The speech model is [Cohere Transcribe 2.0 Nano](https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf) (Apache-2.0). It runs with [transcribe.cpp](https://www.npmjs.com/package/transcribe-cpp) (MIT). PDFs are read with [PDF.js](https://github.com/mozilla/pdf.js) (Apache-2.0).

GPL-3.0, see [LICENSE](LICENSE). Earshot is made by [Sandesh Solabannavar](https://github.com/Sandesh-Solabannavar).
