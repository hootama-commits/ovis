# Stops the core of the hc session the app recorded as its own ($Data\hc-session, written at each launch;
# packages/hc/app-session.ts), with the terminals in it, as the app is removed; nothing else (README.md "Removing the
# app"). installer.nsh runs it with the app's data folder, with the native PowerShell. No record, an unusable one, or
# the shared `default` session: nothing, and it says how to stop the core by hand. A socket named in hc's config:
# nothing, as the pipe's name then no longer tells the session. A listed pipe that differs from the session's only in
# case: nothing, as Windows would take one for the other. Otherwise the session's pipe, named as core-socket.ts
# sessionSocket does (app-session.test.ts holds it to that), is opened once: the process serving that very connection
# must serve the session there by its own environment, read from its process parameters (HC_SESSION, and HC_SOCKET or
# the pipe hc names after its USERNAME), as before-remove.sh's peer_serves asks on Linux, and the stop (hc's
# server.stop) is asked on that same connection, so no other instance or server of that name can take it. One that
# cannot be read is not stopped, and only a reply that says it stopped counts.
param([Parameter(Mandatory = $true)][string]$Data)
$ErrorActionPreference = 'Stop'
$hand = 'To stop it yourself: check which core listens on that session''s pipe, then run hc server stop with HC_SOCKET set to it.'
$byHand = 'Nothing was stopped automatically. If the app''s core still runs, stop it yourself: find the pipe it listens on (the app''s default session is ovis), then run hc server stop with HC_SOCKET set to that pipe. That also ends its terminals.'
# hc's config names no socket for certain only when it is not there, or when it passes line by line until its first
# table: each line blank, a comment, or `<bare key other than socket> = <scalar>`, the scalar whole on that line (a
# basic string with no unescaped quote, a literal string, a number, true or false) and maybe a comment after it. Any
# other line (an array, an inline table, a multiline string, a quoted or dotted key, a value going on to the next
# line, anything else) counts as naming a socket, as does a file that is not a regular one; a table counts only once
# every line before it passed. before-remove.sh's config_names_socket uses the same pattern.
$blank = '^\s*(#.*)?$'
$table = '^\s*\['
$plain = '^\s*([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|''[^'']*''|[+-]?[0-9][0-9_]*(?:\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9][0-9_]*)?|true|false)\s*(?:#.*)?$'
function ConfigMayNameSocket([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $true }
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        if ($line -cmatch $blank) { continue }
        if ($line -cmatch $table) { return $false }
        if ($line -cnotmatch $plain -or $Matches[1] -ceq 'socket') { return $true }
    }
    return $false
}
$asked = $false
try {
    # The process serving a pipe, and that process's own environment, read from its process parameters (PEB, x64, a
    # 64-bit process of the same account only); then hc's protocol on that same connection: its hello in one plain line,
    # then framed JSON-RPC (packages/hc/connection.ts).
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
public sealed class OvisPipeConnection : IDisposable {
    readonly FileStream stream;
    readonly List<byte> buffer = new List<byte>();
    public readonly uint ServerPid;
    internal OvisPipeConnection(SafeFileHandle handle, uint pid) { stream = new FileStream(handle, FileAccess.ReadWrite, 1, true); ServerPid = pid; }
    static int Left(DateTime deadline) {
        int left = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
        if (left <= 0) throw new TimeoutException("the core did not answer in time");
        return left;
    }
    void Fill(DateTime deadline) {
        byte[] chunk = new byte[65536];
        Task<int> read = stream.ReadAsync(chunk, 0, chunk.Length);
        if (!read.Wait(Left(deadline))) throw new TimeoutException("the core did not answer in time");
        if (read.Result <= 0) throw new EndOfStreamException("the core closed the connection");
        for (int i = 0; i < read.Result; i++) buffer.Add(chunk[i]);
    }
    void Send(byte[] data, DateTime deadline) {
        Task write = stream.WriteAsync(data, 0, data.Length);
        if (!write.Wait(Left(deadline))) throw new TimeoutException("the core did not take the request in time");
        stream.Flush();
    }
    // hc's hello, sent and answered within `timeoutMs` in all: its answer is one plain line
    public string Hello(int timeoutMs) {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        Send(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"generation\":1,\"framed\":true}}\n"), deadline);
        for (;;) {
            int end = buffer.IndexOf((byte)10);
            if (end >= 0) {
                string line = Encoding.UTF8.GetString(buffer.GetRange(0, end).ToArray());
                buffer.RemoveRange(0, end + 1);
                return line;
            }
            if (buffer.Count > 1048576) throw new InvalidDataException("the core's hello is over its size limit");
            Fill(deadline);
        }
    }
    // one framed request on channel 0 (channel u32, kind u8, length u32, little-endian) with id 1, sent; false when it
    // could not be sent in time, so nothing was asked
    public bool Ask(string method, int timeoutMs) {
        byte[] body = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"" + method + "\",\"params\":{}}");
        byte[] frame = new byte[9 + body.Length];
        BitConverter.GetBytes(body.Length).CopyTo(frame, 5);
        body.CopyTo(frame, 9);
        try { Send(frame, DateTime.UtcNow.AddMilliseconds(timeoutMs)); return true; } catch (TimeoutException) { return false; }
    }
    // the data messages on channel 0, in turn, until `timeoutMs` in all has passed (null then): the caller keeps the one
    // that answers its request
    public string NextMessage(DateTime deadline) {
        for (;;) {
            while (buffer.Count >= 9) {
                int length = BitConverter.ToInt32(buffer.GetRange(5, 4).ToArray(), 0);
                if (length < 0 || length > 16777216) throw new InvalidDataException("the core sent an invalid frame");
                if (buffer.Count < 9 + length) break;
                uint channel = BitConverter.ToUInt32(buffer.GetRange(0, 4).ToArray(), 0);
                byte kind = buffer[4];
                string payload = Encoding.UTF8.GetString(buffer.GetRange(9, length).ToArray());
                buffer.RemoveRange(0, 9 + length);
                if (channel == 0 && kind == 0) return payload;
            }
            try { Fill(deadline); } catch (TimeoutException) { return null; }
        }
    }
    public void Dispose() { stream.Dispose(); }
}
public static class OvisPipePeer {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetNamedPipeServerProcessId(SafeFileHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsWow64Process(IntPtr process, out bool wow64);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, byte[] info, int length, out int returned);
    // the session's pipe opened once, for reading and writing, with the process serving this very connection; null
    // when it cannot be opened (every instance busy, or gone) or names no server
    public static OvisPipeConnection Open(string pipe) {
        // overlapped, so a read or write that does not finish in time can be given up on
        SafeFileHandle handle = CreateFileW(pipe, 0xC0000000, 0, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
        if (handle.IsInvalid) return null;
        uint pid;
        if (!GetNamedPipeServerProcessId(handle, out pid) || pid == 0) { handle.Dispose(); return null; }
        return new OvisPipeConnection(handle, pid);
    }
    static byte[] Read(IntPtr process, IntPtr address, int size) {
        byte[] buffer = new byte[size];
        IntPtr read;
        if (!ReadProcessMemory(process, address, buffer, new IntPtr(size), out read) || read.ToInt64() != size) throw new InvalidOperationException("its memory cannot be read");
        return buffer;
    }
    // the process's own environment, or null when it cannot be read: this reader and the process must both be 64-bit,
    // as the offsets are x64's
    public static Dictionary<string, string> EnvironmentOf(uint pid) {
        if (IntPtr.Size != 8) return null;
        // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
        IntPtr process = OpenProcess(0x0400 | 0x0010, false, pid);
        if (process == IntPtr.Zero) return null;
        try {
            bool wow64;
            if (!IsWow64Process(process, out wow64) || wow64) return null;
            byte[] basic = new byte[48];
            int returned;
            if (NtQueryInformationProcess(process, 0, basic, basic.Length, out returned) != 0) return null;
            IntPtr peb = new IntPtr(BitConverter.ToInt64(basic, 8));
            IntPtr parameters = new IntPtr(BitConverter.ToInt64(Read(process, peb + 0x20, 8), 0));
            IntPtr block = new IntPtr(BitConverter.ToInt64(Read(process, parameters + 0x80, 8), 0));
            long size = BitConverter.ToInt64(Read(process, parameters + 0x3F0, 8), 0);
            if (size <= 0 || size > 1048576 || size % 2 != 0) return null;
            string text = Encoding.Unicode.GetString(Read(process, block, (int)size));
            // the block ends at its first empty entry (two NULs); one that does not end is no block
            int ends = text.IndexOf("\0\0", StringComparison.Ordinal);
            if (ends < 0) return null;
            Dictionary<string, string> environment = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string entry in text.Substring(0, ends).Split('\0')) {
                // a name may start with '=' (the per-drive folders): the '=' that ends it comes after its first character
                if (entry.Length < 2) continue;
                int equals = entry.IndexOf('=', 1);
                if (equals < 0) continue;
                environment[entry.Substring(0, equals)] = entry.Substring(equals + 1);
            }
            return environment;
        } catch (InvalidOperationException) { return null; } finally { CloseHandle(process); }
    }
}
'@
    $file = Join-Path $Data 'hc-session'
    # the record (packages/hc/app-session.ts readAppRecord): the session on its first line, then the pipe the app's core
    # listened at where it names one; a file that is no record names neither
    $session = ''
    $endpoint = ''
    if ((Test-Path -LiteralPath $file -PathType Leaf) -and (Get-Item -LiteralPath $file -Force).Length -le 8192) {
        $text = [IO.File]::ReadAllText($file)
        $lines = @($text.TrimEnd("`n").Split("`n"))
        if (-not $text.Contains([char]0) -and $lines.Count -le 2) {
            $session = $lines[0]
            if ($lines.Count -eq 2) {
                $endpoint = $lines[1]
                if ($endpoint.Length -gt 4096 -or -not ($endpoint.StartsWith('/') -or $endpoint.StartsWith('\\.\pipe\'))) { $session = '' }
            }
        }
    }
    if ($session -cnotmatch '^[A-Za-z0-9_.-]{1,64}$' -or $session -ceq '.' -or $session -ceq '..') {
        Write-Output "this install records no hc session of its own ($file). $byHand"
        exit 0
    }
    if ($session -ceq 'default') {
        Write-Output 'this install runs on the shared default hc session, which is not the app''s to stop, so no herdr-core server is stopped'
        exit 0
    }
    $configHome = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $env:USERPROFILE '.config' }
    $config = Join-Path $configHome 'herdr-core\config.toml'
    if (ConfigMayNameSocket $config) {
        Write-Output "hc's config names a socket of its own, so the pipe no longer tells the session: the herdr-core server of session $session is not stopped. $hand"
        exit 0
    }
    $pipe = "\\.\pipe\herdr-core-$($env:USERNAME -replace '[^A-Za-z0-9]', '')-$session.sock"
    $pipes = [IO.Directory]::GetFiles('\\.\pipe\')
    if (@($pipes | Where-Object { $_ -ieq $pipe -and $_ -cne $pipe }).Count -gt 0) {
        Write-Output "a pipe named like session $session's but for its case is listed, so nothing is stopped. $hand"
        exit 0
    }
    if ($pipes -cnotcontains $pipe) {
        Write-Output "no herdr-core server listens on session $session, so none is stopped; cores on other sessions keep running"
        exit 0
    }
    # the app recorded where its core listened: another core of that session's name on another pipe is not the app's,
    # and a record from before endpoints names none
    if ($endpoint -cne $pipe) {
        Write-Output "this install recorded $(if ($endpoint) { $endpoint } else { 'no pipe' }) for session $session, not $pipe, so no herdr-core server is stopped. $hand"
        exit 0
    }
    # the process serving this connection serves the app's session there by its own environment: HC_SESSION names it,
    # and HC_SOCKET names this pipe, or, with none, its own hc config names no socket and the pipe hc names after its
    # own USERNAME is this one (as hc and core-socket.ts sessionSocket name it)
    $connection = [OvisPipePeer]::Open($pipe)
    if ($null -eq $connection) {
        Write-Output "could not open $pipe to check its server, so the herdr-core server of session $session is not stopped. $hand"
        exit 0
    }
    try {
        $server = $connection.ServerPid
        $peer = [OvisPipePeer]::EnvironmentOf($server)
        if ($null -eq $peer) {
            Write-Output "could not read which session the server on $pipe (process $server) serves, so the herdr-core server of session $session is not stopped. $hand"
            exit 0
        }
        $peerSession = if ($peer.ContainsKey('HC_SESSION') -and $peer['HC_SESSION'].Trim()) { $peer['HC_SESSION'].Trim() } else { 'default' }
        $serves = $peerSession -ceq $session
        if ($serves -and $peer.ContainsKey('HC_SOCKET') -and $peer['HC_SOCKET']) { $serves = $peer['HC_SOCKET'] -ieq $pipe }
        elseif ($serves) {
            $peerHome = if ($peer.ContainsKey('XDG_CONFIG_HOME') -and $peer['XDG_CONFIG_HOME']) { $peer['XDG_CONFIG_HOME'] } elseif ($peer.ContainsKey('USERPROFILE')) { Join-Path $peer['USERPROFILE'] '.config' } else { '' }
            $peerUser = if ($peer.ContainsKey('USERNAME')) { $peer['USERNAME'] -replace '[^A-Za-z0-9]', '' } else { '' }
            $serves = $peerHome -and -not (ConfigMayNameSocket (Join-Path $peerHome 'herdr-core\config.toml')) -and ("\\.\pipe\herdr-core-$peerUser-$session.sock" -ceq $pipe)
        }
        if (-not $serves) {
            Write-Output "the server on $pipe (process $server) does not serve session $session by its own settings, so nothing is stopped"
            exit 0
        }
        # hc's hello: the answer to ours (a numeric id 0), no error, generation 1 switched to frames, and server.stop
        # among its methods; the whole exchange fits the uninstaller's 15 seconds with room to say what happened
        $numeric = { param($id) ($id -is [int] -or $id -is [long]) }
        $hello = $connection.Hello(4000) | ConvertFrom-Json
        if (-not (& $numeric $hello.id) -or $hello.id -ne 0 -or $null -ne $hello.error -or $hello.result.generation -ne 1 -or $hello.result.framed -ne $true -or @($hello.result.methods) -notcontains 'server.stop') {
            Write-Output "the server on $pipe did not answer as a herdr-core that can be stopped, so nothing is stopped. $hand"
            exit 0
        }
        # from here the stop may have reached the core: anything short of its own answer leaves the outcome unknown
        $asked = $true
        $answer = $null
        try {
            if ($connection.Ask('server.stop', 2000)) {
                $deadline = [DateTime]::UtcNow.AddSeconds(6)
                while ($null -eq $answer) {
                    $message = $connection.NextMessage($deadline)
                    if ($null -eq $message) { break }
                    $parsed = $message | ConvertFrom-Json
                    if ((& $numeric $parsed.id) -and $parsed.id -eq 1) { $answer = $parsed }
                }
            }
        } catch { $answer = $null }
    } finally { $connection.Dispose() }
    if ($null -eq $answer) { Write-Output "the stop was asked of the herdr-core server of session $session, but no answer came, so whether it stopped is not known. $hand" }
    elseif ($null -eq $answer.error -and $answer.result.stopped -is [bool] -and $answer.result.stopped) { Write-Output "the herdr-core server of session $session is stopped, with the terminals in it; cores on other sessions keep running" }
    elseif ($null -eq $answer.error -and $answer.result.stopped -is [bool]) { Write-Output "the herdr-core server of session $session had already ended; nothing was stopped" }
    else { Write-Output "could not stop the herdr-core server of session $session; it may still run. $hand" }
} catch {
    if ($asked) { Write-Output "the stop was asked of the herdr-core server of this install, but no answer came, so whether it stopped is not known. $hand" }
    else { Write-Output "could not check the herdr-core server of this install: $($_.Exception.Message). $hand" }
}
exit 0
