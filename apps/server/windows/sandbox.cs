// Runs a program so that it can use its own folder and the internet, but nothing else of the user. Windows only.
//
//   sandbox.exe run <folder> <program> [argument...]   ends with the exit code of the program, and everything it started ends with it
//   sandbox.exe delete <folder>                        deletes the folder (or a file in it), if it is there, also what the program has locked, and all
//                                                      traces of its sandbox. Ends with 1 when something is left
//
// The program gets the input, output and variables of this one, and <folder> as its working folder. Three things hold it:
// - An AppContainer: Windows gives it only what is open to that container, which is <folder>, the internet and Windows itself.
// - A token in which the user counts only where access is denied, and the administrators too, for when the app is started as one.
//   Otherwise it could read the user's part of the registry.
// - A job, which ends all its processes when this one ends, however that happens.
// None of them needs an administrator. Compiled by the C# compiler that is part of Windows, so only C# 5.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

static class Sandbox
{
    const int CannotStart = 125;
    const string InternetClient = "S-1-15-3-1";

    static int Main(string[] args)
    {
        try
        {
            if (args.Length >= 3 && args[0] == "run") return Run(args[1], args[2], args);
            if (args.Length == 2 && args[0] == "delete") return Delete(args[1]);
            throw new ArgumentException("wrong arguments");
        }
        catch (Exception error)
        {
            // Never the arguments: they can hold the system prompt.
            Console.Error.WriteLine("sandbox: " + error.GetType().Name + " " + Marshal.GetHRForException(error).ToString("x"));
            return CannotStart;
        }
    }

    /// <summary>One for each folder, so that Codex and Antigravity cannot read each other's.</summary>
    static string ContainerName(string folder)
    {
        using (var sha = SHA256.Create())
        {
            var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(folder.ToLowerInvariant()));
            return "earshot-" + BitConverter.ToString(hash, 0, 16).Replace("-", "").ToLowerInvariant();
        }
    }

    static int Run(string folder, string program, string[] args)
    {
        // Before Windows makes anything for it.
        if (!Directory.Exists(folder)) throw new DirectoryNotFoundException();
        var name = ContainerName(folder);
        IntPtr container;
        var result = CreateAppContainerProfile(name, name, name, IntPtr.Zero, 0, out container);
        if (result == AlreadyExists) result = DeriveAppContainerSidFromAppContainerName(name, out container);
        Marshal.ThrowExceptionForHR(result);

        IntPtr own;
        Check(OpenProcessToken(GetCurrentProcess(), TokenAllAccess, out own));
        var user = WindowsIdentity.GetCurrent().User.Value;
        // The user does not count inside, and a group would let the other accounts of this computer in. This one is only for this logon.
        var logon = LogonSid(own);
        var inside = new SecurityIdentifier(container).Value;
        var rights = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + user + ")(A;OICI;0x1301bf;;;" + logon + ")(A;OICI;0x1301bf;;;" + inside + ")";
        GiveFolder(folder, rights);
        // Windows makes this folder for the container, and gives the program no other one for temporary files. Codex needs it.
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        GiveFolder(Path.Combine(local, "Packages", name, "AC", "Temp"), rights);

        var denied = new SidAndAttributes { Sid = ToSid(user) };
        IntPtr token;
        Check(CreateRestrictedToken(own, DisableMaxPrivilege | NoAdministrator, 1, ref denied, 0, IntPtr.Zero, 0, IntPtr.Zero, out token));
        // For what the program makes without saying whom it belongs to, such as its own processes.
        var defaults = Dacl(ToDescriptor("D:(A;;GA;;;SY)(A;;GA;;;" + user + ")(A;;GA;;;" + logon + ")(A;;GA;;;" + inside + ")"));
        Check(SetTokenInformation(token, TokenDefaultDacl, ref defaults, IntPtr.Size));

        var job = CreateJobObject(IntPtr.Zero, null);
        Check(job != IntPtr.Zero);
        var limits = new ExtendedLimits();
        limits.Basic.Flags = KillOnJobClose | DieOnUnhandledException;
        Check(SetInformationJobObject(job, JobExtendedLimits, ToMemory(limits), Marshal.SizeOf(limits)));
        // No clipboard, no windows of other programs, no logoff.
        Check(SetInformationJobObject(job, JobUiRestrictions, ToMemory(0xff), sizeof(int)));

        var internet = new SidAndAttributes { Sid = ToSid(InternetClient), Attributes = GroupEnabled };
        var capabilities = new SecurityCapabilities { Container = container, Capabilities = ToMemory(internet), Count = 1 };
        var handles = new[] { GetStdHandle(-10), GetStdHandle(-11), GetStdHandle(-12) };
        var handleList = Marshal.AllocHGlobal(IntPtr.Size * handles.Length);
        for (var i = 0; i < handles.Length; i++)
        {
            Check(SetHandleInformation(handles[i], HandleInherit, HandleInherit));
            Marshal.WriteIntPtr(handleList, i * IntPtr.Size, handles[i]);
        }

        var size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
        var attributes = Marshal.AllocHGlobal(size);
        Check(InitializeProcThreadAttributeList(attributes, 3, 0, ref size));
        Add(attributes, AttributeSecurityCapabilities, ToMemory(capabilities), Marshal.SizeOf(capabilities));
        // It is in the job from its first moment on.
        Add(attributes, AttributeJobList, ToMemory(job), IntPtr.Size);
        // Nothing else that this process has open.
        Add(attributes, AttributeHandleList, handleList, IntPtr.Size * handles.Length);

        var startup = new StartupInfoEx { Attributes = attributes };
        startup.Info.Size = Marshal.SizeOf(startup);
        startup.Info.Flags = UseStdHandles;
        startup.Info.Input = handles[0];
        startup.Info.Output = handles[1];
        startup.Info.Error = handles[2];
        var commandLine = new StringBuilder(Quote(program));
        for (var i = 3; i < args.Length; i++) commandLine.Append(' ').Append(Quote(args[i]));
        // Windows refuses to start a program in a container without it, and changes it to the container's own folder.
        Environment.SetEnvironmentVariable("LOCALAPPDATA", local);
        // The home folder is closed, so this one takes its place.
        Environment.SetEnvironmentVariable("USERPROFILE", folder);
        ProcessInformation process;
        Check(
            CreateProcessAsUser(token, program, commandLine, IntPtr.Zero, IntPtr.Zero, true, ExtendedStartupInfo | CreateNoWindow, IntPtr.Zero, folder, ref startup, out process)
        );
        // The program has them now. While they are open here too, nobody would see that it has closed them.
        foreach (var handle in handles) CloseHandle(handle);

        WaitForSingleObject(process.Process, Infinite);
        int exitCode;
        Check(GetExitCodeProcess(process.Process, out exitCode));
        return exitCode;
    }

    static int Delete(string folder)
    {
        folder = Path.GetFullPath(folder);
        var name = ContainerName(folder);
        var container = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages", name);
        DeleteAll(folder);
        // The program can lock its temporary files too, and Windows would leave those.
        DeleteAll(Path.Combine(container, "AC", "Temp"));
        // Its folder in AppData and its names in the registry.
        DeleteAppContainerProfile(name);
        return Directory.Exists(folder) || File.Exists(folder) || Directory.Exists(container) ? 1 : 0;
    }

    static void DeleteAll(string path)
    {
        if (!Directory.Exists(path) && !File.Exists(path)) return;
        var full = ToDescriptor("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + WindowsIdentity.GetCurrent().User.Value + ")");
        Visit(path, handle => Check(SetKernelObjectSecurity(handle, DaclInformation | ProtectedDacl, full)), (entry, isFolder) =>
        {
            // On the entry itself, never on what a link leads to.
            SetFileAttributes(entry, FileAttributes.Normal);
            if (isFolder) RemoveDirectory(entry);
            else DeleteFile(entry);
        });
    }

    /// <summary>Everything in the folder gets these rights: files moved into it bring their old ones, and those for the logon change with it.</summary>
    static void GiveFolder(string folder, string rights)
    {
        var descriptor = ToDescriptor(rights);
        Visit(folder, handle => Check(SetKernelObjectSecurity(handle, DaclInformation | ProtectedDacl, descriptor)), null);
    }

    /// <summary>
    /// Goes through the folder without following links. A program that still runs in there could replace a folder by a link at any time,
    /// so the place of each handle is checked, not its path.
    /// </summary>
    static void Visit(string folder, Action<IntPtr> open, Action<string, bool> leave)
    {
        string root = null;
        Action<string> visit = null;
        visit = path =>
        {
            var handle = Open(path);
            // The owner of a file may always change its rights, whatever they are.
            if (handle == InvalidHandle && leave != null && Unlock(path, root, open)) handle = Open(path);
            if (handle == InvalidHandle)
            {
                // Something else can delete its own files meanwhile.
                if (root == null) throw new Win32Exception();
                return;
            }
            bool isFolder, isLink;
            try
            {
                var place = new StringBuilder(32768);
                Check(GetFinalPathNameByHandle(handle, place, place.Capacity, 0) > 0);
                FileInformation information;
                Check(GetFileInformationByHandle(handle, out information));
                isLink = (information.Attributes & (uint)FileAttributes.ReparsePoint) != 0;
                if (root == null)
                {
                    if (isLink) throw new IOException();
                    root = place + "\\";
                }
                else if (!place.ToString().StartsWith(root, StringComparison.OrdinalIgnoreCase)) return;
                isFolder = (information.Attributes & (uint)FileAttributes.Directory) != 0;
                // A second name for a file can belong to a file outside.
                if (leave != null || (!isLink && (isFolder || information.Links == 1))) open(handle);
            }
            finally
            {
                CloseHandle(handle);
            }
            if (isFolder && !isLink) foreach (var entry in Entries(path)) visit(entry);
            if (leave != null) leave(path, isFolder);
        };
        visit("\\\\?\\" + Path.GetFullPath(folder));
    }

    static IntPtr Open(string path)
    {
        return CreateFile(path, ReadControl | WriteDac | ReadAttributes, ShareAll, IntPtr.Zero, OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
    }

    /// <summary>CreateFile always asks for more than the right to change the rights, and a program can close all others.</summary>
    static bool Unlock(string path, string root, Action<IntPtr> open)
    {
        // What the system itself calls such a path.
        var name = "\\??\\" + path.Substring(4);
        var text = new UnicodeString { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)(name.Length * 2), Buffer = Marshal.StringToHGlobalUni(name) };
        var attributes = new ObjectAttributes { Length = Marshal.SizeOf(typeof(ObjectAttributes)), Name = ToMemory(text), Attributes = CaseInsensitive };
        IntPtr handle;
        var status = new IntPtr[2];
        if (NtOpenFile(out handle, WriteDac, ref attributes, status, ShareAll, NtOpenReparsePoint | NtOpenForBackup) != 0) return false;
        try
        {
            var place = new StringBuilder(32768);
            if (GetFinalPathNameByHandle(handle, place, place.Capacity, 0) == 0) return false;
            if (root != null && !place.ToString().StartsWith(root, StringComparison.OrdinalIgnoreCase)) return false;
            open(handle);
            return true;
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    static List<string> Entries(string folder)
    {
        var entries = new List<string>();
        FindData data;
        var search = FindFirstFile(folder + "\\*", out data);
        if (search == InvalidHandle) return entries;
        do
        {
            if (data.Name != "." && data.Name != "..") entries.Add(folder + "\\" + data.Name);
        } while (FindNextFile(search, out data));
        FindClose(search);
        return entries;
    }

    /// <summary>The way every C program on Windows takes its command line apart.</summary>
    static string Quote(string argument)
    {
        if (argument != "" && argument.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return argument;
        var quoted = new StringBuilder("\"");
        var backslashes = 0;
        foreach (var letter in argument)
        {
            if (letter == '\\')
            {
                backslashes++;
                continue;
            }
            quoted.Append('\\', letter == '"' ? backslashes * 2 + 1 : backslashes).Append(letter);
            backslashes = 0;
        }
        return quoted.Append('\\', backslashes * 2).Append('"').ToString();
    }

    static string LogonSid(IntPtr token)
    {
        int size;
        GetTokenInformation(token, TokenLogonSid, IntPtr.Zero, 0, out size);
        var groups = Marshal.AllocHGlobal(size);
        Check(GetTokenInformation(token, TokenLogonSid, groups, size, out size));
        // A count, then the first group.
        return new SecurityIdentifier(Marshal.ReadIntPtr(groups, IntPtr.Size)).Value;
    }

    static IntPtr ToSid(string text)
    {
        IntPtr sid;
        Check(ConvertStringSidToSid(text, out sid));
        return sid;
    }

    static IntPtr ToDescriptor(string text)
    {
        IntPtr descriptor;
        Check(ConvertStringSecurityDescriptorToSecurityDescriptor(text, 1, out descriptor, IntPtr.Zero));
        return descriptor;
    }

    static IntPtr Dacl(IntPtr descriptor)
    {
        bool isPresent, isDefaulted;
        IntPtr dacl;
        Check(GetSecurityDescriptorDacl(descriptor, out isPresent, out dacl, out isDefaulted));
        return dacl;
    }

    static IntPtr ToMemory<T>(T value) where T : struct
    {
        var memory = Marshal.AllocHGlobal(Marshal.SizeOf(value));
        Marshal.StructureToPtr(value, memory, false);
        return memory;
    }

    static void Add(IntPtr attributes, int attribute, IntPtr value, int size)
    {
        Check(UpdateProcThreadAttribute(attributes, 0, (IntPtr)attribute, value, (IntPtr)size, IntPtr.Zero, IntPtr.Zero));
    }

    static void Check(bool worked)
    {
        if (!worked) throw new Win32Exception();
    }

    const int AlreadyExists = unchecked((int)0x800700b7);
    const uint TokenAllAccess = 0xf01ff;
    const int TokenDefaultDacl = 6;
    const int TokenLogonSid = 28;
    const uint DisableMaxPrivilege = 1;
    const uint NoAdministrator = 4;
    const uint GroupEnabled = 4;
    const int JobExtendedLimits = 9;
    const int JobUiRestrictions = 4;
    const uint KillOnJobClose = 0x2000;
    const uint DieOnUnhandledException = 0x400;
    const int AttributeHandleList = 0x20002;
    const int AttributeSecurityCapabilities = 0x20009;
    const int AttributeJobList = 0x2000d;
    const uint ExtendedStartupInfo = 0x80000;
    const uint CreateNoWindow = 0x8000000;
    const int UseStdHandles = 0x100;
    const int HandleInherit = 1;
    const uint Infinite = 0xffffffff;
    const uint ReadControl = 0x20000;
    const uint WriteDac = 0x40000;
    const uint ReadAttributes = 0x80;
    const uint ShareAll = 7;
    const uint OpenExisting = 3;
    const uint OpenReparsePoint = 0x200000;
    const uint BackupSemantics = 0x2000000;
    const uint NtOpenReparsePoint = 0x200000;
    const uint NtOpenForBackup = 0x4000;
    const uint CaseInsensitive = 0x40;
    const uint DaclInformation = 4;
    const uint ProtectedDacl = 0x80000000;
    static readonly IntPtr InvalidHandle = (IntPtr)(-1);

    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }

    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes { public int Length; public IntPtr Root, Name; public uint Attributes; public IntPtr Descriptor, Quality; }

    [StructLayout(LayoutKind.Sequential)]
    struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityCapabilities { public IntPtr Container; public IntPtr Capabilities; public int Count; public int Reserved; }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short Show, Reserved2Size;
        public IntPtr Reserved2, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation { public IntPtr Process, Thread; public int ProcessId, ThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumSet, MaximumSet;
        public uint Processes;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong Io1, Io2, Io3, Io4, Io5, Io6;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    // Its times are pairs of 4 bytes.
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct FileInformation
    {
        public uint Attributes;
        public long Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 4)]
    struct FindData
    {
        public uint Attributes;
        public long Created, Accessed, Written;
        public uint SizeHigh, SizeLow, Reserved0, Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string ShortName;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, int count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr information, int length, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr information, int length);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool CreateRestrictedToken(IntPtr token, uint flags, int denyCount, ref SidAndAttributes deny, int privilegeCount, IntPtr privileges, int restrictCount, IntPtr restrict, out IntPtr restricted);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSidToSid(string text, out IntPtr sid);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, int revision, out IntPtr descriptor, IntPtr size);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool isPresent, out IntPtr dacl, out bool isDefaulted);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetKernelObjectSecurity(IntPtr handle, uint information, IntPtr descriptor);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr information, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessAsUser(IntPtr token, string program, StringBuilder commandLine, IntPtr process, IntPtr thread, bool inherit, uint flags, IntPtr environment, string folder, ref StartupInfoEx startup, out ProcessInformation information);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("ntdll.dll")]
    static extern int NtOpenFile(out IntPtr handle, uint access, ref ObjectAttributes attributes, [Out] IntPtr[] status, uint share, uint options);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(IntPtr handle, StringBuilder path, int length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(IntPtr handle, out FileInformation information);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr FindFirstFile(string path, out FindData data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool FindNextFile(IntPtr search, out FindData data);
    [DllImport("kernel32.dll")]
    static extern bool FindClose(IntPtr search);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetFileAttributes(string path, FileAttributes attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool RemoveDirectory(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool DeleteFile(string path);
}
