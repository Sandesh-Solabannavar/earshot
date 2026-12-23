// Windows cannot start a script as a program. A copy of this one beside `name.mjs`, called `name.exe`, runs it with Node.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static class Starter
{
    static int Main()
    {
        var self = Process.GetCurrentProcess().MainModule.FileName;
        var line = Environment.CommandLine;
        // Without the first part, the name of this program.
        var end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        var arguments = end < 0 ? "" : line.Substring(end);
        var start = new ProcessStartInfo(@"NODE", "\"" + Path.ChangeExtension(self, ".mjs") + "\" " + arguments) { UseShellExecute = false };
        using (var process = Process.Start(start))
        {
            // The script has them now. While they are open here too, nobody would see that it has closed them.
            for (var which = -12; which <= -10; which++) CloseHandle(GetStdHandle(which));
            process.WaitForExit();
            return process.ExitCode;
        }
    }

    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
}
