// Fixed launch adapter for the original Windows desktop. No Node dependency.
// The optional shared transport must never prevent the original CLI from starting.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Text.RegularExpressions;

public static class AgentHubDesktopSharedLauncher
{
    const int Maximum = 32 * 1024 * 1024;
    [StructLayout(LayoutKind.Sequential)] struct ProcessBasicInformation
    {
        public IntPtr Reserved1, Peb, Reserved2a, Reserved2b, Pid, ParentPid;
    }
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(
        IntPtr process, int informationClass, ref ProcessBasicInformation info,
        int length, out int returned);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetPackageFamilyName(
        IntPtr process, ref uint length, StringBuilder name);
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long PerProcessTime, PerJobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters {
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits Basic; public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static string OriginalExecutable()
    {
        var info = new ProcessBasicInformation(); int returned;
        if (NtQueryInformationProcess(Process.GetCurrentProcess().Handle, 0, ref info,
            Marshal.SizeOf(info), out returned) != 0) throw new InvalidOperationException();
        using (var parent = Process.GetProcessById(info.ParentPid.ToInt32()))
        {
            string path = parent.MainModule.FileName;
            if (!String.Equals(Path.GetFileName(path), "ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException();
            string original = Path.Combine(Path.GetDirectoryName(path), "resources", "codex.exe");
            if (!File.Exists(original)) throw new FileNotFoundException();
            // An executable override removes the desktop's sandbox package hint.
            // Recover only this actual parent package's identity, never a configured family.
            uint length = 0;
            if (GetPackageFamilyName(parent.Handle, ref length, null) == 122 && length < 1024)
            {
                var family = new StringBuilder((int)length);
                if (GetPackageFamilyName(parent.Handle, ref length, family) == 0)
                    Environment.SetEnvironmentVariable("CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY", family.ToString());
            }
            return ResolveOriginalExecutable(original, Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OpenAI", "Codex", "bin"));
        }
    }

    // Store resources can be readable but not executable. The desktop stages
    // its CLI outside WindowsApps. A versioned path alone is not authority:
    // accept only a regular copy with the exact bytes of this parent's CLI.
    public static string ResolveOriginalExecutable(string original, string stagingRoot)
    {
        if (!Directory.Exists(stagingRoot)) return original;
        long length = new FileInfo(original).Length;
        byte[] expected;
        using (var hash = SHA256.Create())
        using (var file = File.OpenRead(original)) expected = hash.ComputeHash(file);
        foreach (string directory in Directory.GetDirectories(stagingRoot))
        {
            if (!Regex.IsMatch(Path.GetFileName(directory), @"\A[a-fA-F0-9]{16}\z")) continue;
            string candidate = Path.Combine(directory, "codex.exe");
            try
            {
                for (string at = candidate; at != null; at = Path.GetDirectoryName(at))
                {
                    if ((File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0)
                        throw new InvalidDataException();
                    if (at == Path.GetPathRoot(at)) break;
                }
                if (new FileInfo(candidate).Length != length) continue;
                byte[] actual;
                using (var hash = SHA256.Create())
                using (var file = File.OpenRead(candidate)) actual = hash.ComputeHash(file);
                bool same = actual.Length == expected.Length;
                for (int n = 0; same && n < expected.Length; n++) same = actual[n] == expected[n];
                if (same) return candidate;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        return original;
    }

    public static string Quote(string text)
    {
        if (text == null || text.IndexOf('\0') >= 0) throw new ArgumentException();
        var result = new StringBuilder("\""); int slashes = 0;
        foreach (char c in text)
        {
            if (c == '\\') { slashes++; continue; }
            result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c); slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    static void Private(string path, bool directory)
    {
        string full = Path.GetFullPath(path);
        if (full.StartsWith("\\\\", StringComparison.Ordinal) || full.IndexOf(':', 2) >= 0)
            throw new InvalidDataException();
        for (string at = full; at != null; at = Path.GetDirectoryName(at))
        {
            if ((File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            if (at == Path.GetPathRoot(at)) break;
        }
        var user = WindowsIdentity.GetCurrent().User;
        FileSystemSecurity acl = directory ? (FileSystemSecurity)Directory.GetAccessControl(full) : File.GetAccessControl(full);
        if (!acl.AreAccessRulesProtected || !acl.GetOwner(typeof(SecurityIdentifier)).Equals(user))
            throw new InvalidDataException();
        bool readable = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType != AccessControlType.Allow) continue;
            if (!rule.IdentityReference.Equals(user)) throw new InvalidDataException();
            readable = true;
        }
        if (!readable) throw new InvalidDataException();
    }

    static void State(string configuration, string stage, Exception error = null)
    {
        try
        {
            string path = Path.Combine(Path.GetDirectoryName(configuration), "transport-state.json");
            Private(path, false);
            File.WriteAllText(path, new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
                {"stage", stage}, {"errorType", error == null ? null : error.GetType().Name},
                {"at", DateTime.UtcNow.ToString("o")}
            }), new UTF8Encoding(false));
        }
        catch { } // Optional status must never affect desktop startup.
    }

    static Process Start(string executable, string[] args, bool shared, Uri endpoint, string tokenPath)
    {
        var command = new StringBuilder();
        foreach (string arg in args) command.Append(Quote(arg)).Append(' ');
        if (shared) command.Append("--listen ").Append(Quote(endpoint.GetLeftPart(UriPartial.Authority)))
            .Append(" --ws-auth capability-token --ws-token-file ").Append(Quote(tokenPath));
        var start = new ProcessStartInfo(executable, command.ToString()) {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.EnvironmentVariables.Remove("CODEX_CLI_PATH");
        start.EnvironmentVariables["CODEX_APP_RUNTIME_CLI_PATH"] = executable;
        return Process.Start(start);
    }

    static Task Copy(Stream input, Stream output)
    {
        return Task.Run(delegate {
            try
            {
                byte[] buffer = new byte[65536]; int count;
                while ((count = input.Read(buffer, 0, buffer.Length)) != 0)
                { output.Write(buffer, 0, count); output.Flush(); }
            }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        });
    }

    static int Direct(string executable, string[] args)
    {
        using (Process child = Start(executable, args, false, null, null))
        {
            Task output = Copy(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
            Task error = Copy(child.StandardError.BaseStream, Console.OpenStandardError());
            Task.Run(delegate {
                try { Copy(Console.OpenStandardInput(), child.StandardInput.BaseStream).GetAwaiter().GetResult(); child.StandardInput.Close(); }
                catch (IOException) { }
                catch (ObjectDisposedException) { }
            });
            child.WaitForExit(); Task.WaitAll(output, error); return child.ExitCode;
        }
    }

    static ClientWebSocket Connect(Uri endpoint, string token, Process child)
    {
        var watch = Stopwatch.StartNew();
        while (watch.ElapsedMilliseconds < 8000 && !child.HasExited)
        {
            var socket = new ClientWebSocket();
            socket.Options.Proxy = null; // A loopback credential must never use a system proxy.
            socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
            try
            {
                using (var deadline = new CancellationTokenSource(500))
                    socket.ConnectAsync(endpoint, deadline.Token).GetAwaiter().GetResult();
                return socket;
            }
            catch { socket.Dispose(); Thread.Sleep(50); }
        }
        throw new IOException();
    }

    public static int Run(string executable, string[] args, string configuration)
    {
        // Pass through schema/auth/version/daemon calls and pre-native launches.
        bool eligible = Array.IndexOf(args, "app-server") >= 0 &&
            Array.IndexOf(args, "--analytics-default-enabled") >= 0 &&
            Array.IndexOf(args, "--listen") < 0 && Array.IndexOf(args, "--stdio") < 0 &&
            Array.IndexOf(args, "--remote") < 0 &&
            !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("CODEX_APP_TOOLS_PIPE_PATH"));
        if (!eligible) { State(configuration, "passthrough"); return Direct(executable, args); }
        Uri endpoint; string tokenPath, token, directory; FileStream lease = null;
        try
        {
            directory = Path.GetDirectoryName(configuration);
            Private(directory, true); Private(configuration, false);
            if (new FileInfo(configuration).Length > 8192) throw new InvalidDataException();
            var value = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(configuration, Encoding.UTF8));
            if (value.Count != 3 || (string)value["format"] != "agent-hub-windows-shared-v1") throw new InvalidDataException();
            endpoint = new Uri((string)value["url"]); tokenPath = (string)value["tokenFile"];
            if (endpoint.Scheme != "ws" || endpoint.Host != "127.0.0.1" || endpoint.Port < 1024 ||
                endpoint.AbsolutePath != "/" || endpoint.Query != "" || endpoint.Fragment != "" || endpoint.UserInfo != "")
                throw new InvalidDataException();
            if (Path.GetDirectoryName(tokenPath) != directory) throw new InvalidDataException();
            Private(tokenPath, false);
            if (new FileInfo(tokenPath).Length > 256) throw new InvalidDataException();
            token = File.ReadAllText(tokenPath, Encoding.UTF8).Trim();
            if (token.Length < 32 || token.IndexOfAny(new [] {'\r', '\n'}) >= 0) throw new InvalidDataException();
            string leasePath = Path.Combine(directory, "service.lock");
            if (File.Exists(leasePath)) Private(leasePath, false);
            lease = new FileStream(leasePath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read);
            // An unrelated listener or active owner never becomes our execution service.
            var probe = new TcpListener(IPAddress.Loopback, endpoint.Port);
            probe.Start(); probe.Stop();
        }
        catch (Exception error) { State(configuration, "configuration-fallback", error); if (lease != null) lease.Dispose(); return Direct(executable, args); }

        Process child = null; ClientWebSocket connection = null; bool forwarded = false;
        IntPtr job = IntPtr.Zero;
        try
        {
            child = Start(executable, args, true, endpoint, tokenPath);
            job = CreateJobObject(IntPtr.Zero, null);
            var limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, child.Handle)) throw new IOException();
            State(configuration, "connecting");
            // Diagnostics stay on the original local stderr; no transcript logging.
            Task error = Copy(child.StandardError.BaseStream, Console.OpenStandardError());
            Task discard = Copy(child.StandardOutput.BaseStream, Stream.Null);
            connection = Connect(endpoint, token, child);
            State(configuration, "connected");
            var info = new Dictionary<string, object> {
                {"format", "agent-hub-windows-shared-owner-v1"}, {"launcherPid", Process.GetCurrentProcess().Id},
                {"executorPid", child.Id}, {"url", endpoint.GetLeftPart(UriPartial.Authority)}, {"executable", executable}
            };
            string owner = Path.Combine(directory, "owner.json");
            if (File.Exists(owner)) Private(owner, false);
            File.WriteAllText(owner, new JavaScriptSerializer().Serialize(info), new UTF8Encoding(false));
            var upstream = connection;
            // No desktop input was consumed before this point. A startup failure can
            // fall back only after the candidate child is confirmed completely exited.
            forwarded = true;
            Task sending = Task.Run(delegate {
                try
                {
                    using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true)))
                    {
                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            byte[] bytes = Encoding.UTF8.GetBytes(line);
                            if (bytes.Length > Maximum) throw new InvalidDataException();
                            upstream.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).GetAwaiter().GetResult();
                        }
                    }
                }
                finally { upstream.Abort(); }
            });
            try
            {
                var buffer = new byte[65536];
                using (var output = Console.OpenStandardOutput())
                {
                    while (!child.HasExited)
                    {
                        using (var frame = new MemoryStream())
                        {
                            WebSocketReceiveResult result;
                            do
                            {
                                result = connection.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None).GetAwaiter().GetResult();
                                if (result.MessageType == WebSocketMessageType.Close) return 1;
                                if (result.MessageType != WebSocketMessageType.Text || frame.Length + result.Count > Maximum) throw new InvalidDataException();
                                frame.Write(buffer, 0, result.Count);
                            } while (!result.EndOfMessage);
                            frame.Position = 0; frame.CopyTo(output); output.WriteByte(10); output.Flush();
                        }
                    }
                }
            }
            catch (WebSocketException) { }
            catch (IOException) { }
            return child.HasExited ? child.ExitCode : 1;
        }
        catch (Exception error)
        {
            State(configuration, forwarded ? "disconnected-no-replay" : "startup-fallback", error);
            if (forwarded) return 1; // Never replay any potentially submitted desktop input.
        }
        finally
        {
            if (connection != null) connection.Dispose();
            if (job != IntPtr.Zero) CloseHandle(job);
            if (child != null)
            {
                if (!child.HasExited) { child.Kill(); child.WaitForExit(); }
                child.Dispose();
            }
            lease.Dispose();
        }
        return Direct(executable, args);
    }

    public static int Main(string[] args)
    {
        try
        {
            // This discovery is independent of optional bridge configuration and Node.
            string executable = OriginalExecutable();
            string config = Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), "config.json");
            return Run(executable, args, config);
        }
        catch { return 1; }
    }
}
