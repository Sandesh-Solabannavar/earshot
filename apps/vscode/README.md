# Earshot for VS Code

Types code into the open file at a steady pace, so that others can follow it on a shared screen. As long as it types, the status bar says **AI is typing**.

`Esc` stops it, and so does anything you do in the file. `Ctrl` + `Z` takes back what was typed. The speed is in the settings under **Earshot: Letters Per Second**.

## From Earshot

1. In Earshot, open **Settings**, then **VS Code**, and press **Copy a code**.
2. In VS Code press `Ctrl` + `Shift` + `P`, choose **Earshot: Connect to Earshot** and paste the code.
3. During a call, the shortcut of Earshot types the code of the answer where your cursor is.

The connection is encrypted, and only an Earshot with the same secret key can use it. It can only type: it runs nothing, saves nothing and reads none of your files. **Earshot: Disconnect from Earshot** ends it.

## From the clipboard

Copy the code, click where it should go, press `Ctrl` + `Shift` + `P` and choose **Earshot: Type the Text from the Clipboard**. This needs no Earshot.
