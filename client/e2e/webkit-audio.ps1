# Keeps Playwright's WebKit silent on Windows (lib.mjs starts it): it mutes that program, and nothing else, in the Windows
# volume mixer. Windows remembers the mute for the program, so its later sounds are muted from their first moment.
# usage: webkit-audio.ps1 <pid to live with>   prints "muted <pid> <program>" for each audio session it finds
#        webkit-audio.ps1 list                 prints every audio session: state (1 = playing), mute, level, program
param([string]$Mode = "list")
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DeviceEnumerator { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { void EnumAudioEndpoints(int flow, int states, out IMMDeviceCollection devices); }

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection { void GetCount(out uint count); void Item(uint n, out IMMDevice device); }

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { void Activate(ref Guid iid, int context, IntPtr options, [MarshalAs(UnmanagedType.IUnknown)] out object made); }

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 {
    void GetAudioSessionControl(IntPtr id, int flags, out IntPtr control);
    void GetSimpleAudioVolume(IntPtr id, int flags, out IntPtr volume);
    void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { void GetCount(out int count); void GetSession(int n, out IAudioSessionControl2 session); }

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
    void GetState(out int state);
    void GetDisplayName(out IntPtr name);
    void SetDisplayName(IntPtr name, IntPtr context);
    void GetIconPath(out IntPtr path);
    void SetIconPath(IntPtr path, IntPtr context);
    void GetGroupingParam(out Guid group);
    void SetGroupingParam(IntPtr group, IntPtr context);
    void RegisterAudioSessionNotification(IntPtr events);
    void UnregisterAudioSessionNotification(IntPtr events);
    void GetSessionIdentifier(out IntPtr id);
    void GetSessionInstanceIdentifier(out IntPtr id);
    [PreserveSig] int GetProcessId(out uint pid);
}

[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISimpleAudioVolume {
    void SetMasterVolume(float level, IntPtr context);
    void GetMasterVolume(out float level);
    void SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, IntPtr context);
    void GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}

[ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioMeterInformation { void GetPeakValue(out float peak); }

public class Session { public uint Pid; public string Path; public int State; public bool Mute; public float Peak; internal ISimpleAudioVolume Volume; }

public static class Mixer {
    static readonly Dictionary<uint, string> paths = new Dictionary<uint, string>();

    static string PathOf(uint pid) {
        string path;
        if (paths.TryGetValue(pid, out path)) return path;
        try { path = Process.GetProcessById((int)pid).MainModule.FileName; } catch { path = ""; }
        paths[pid] = path;
        return path;
    }

    public static List<Session> Sessions() {
        var found = new List<Session>();
        IMMDeviceCollection devices;
        ((IMMDeviceEnumerator)new DeviceEnumerator()).EnumAudioEndpoints(0, 1, out devices);
        uint count;
        devices.GetCount(out count);
        for (uint d = 0; d < count; d++) {
            IMMDevice device;
            devices.Item(d, out device);
            object made;
            var iid = typeof(IAudioSessionManager2).GUID;
            device.Activate(ref iid, 23, IntPtr.Zero, out made);
            IAudioSessionEnumerator sessions;
            ((IAudioSessionManager2)made).GetSessionEnumerator(out sessions);
            int n;
            sessions.GetCount(out n);
            for (int i = 0; i < n; i++) {
                IAudioSessionControl2 control;
                sessions.GetSession(i, out control);
                var s = new Session();
                control.GetProcessId(out s.Pid);
                control.GetState(out s.State);
                s.Path = PathOf(s.Pid);
                s.Volume = (ISimpleAudioVolume)control;
                s.Volume.GetMute(out s.Mute);
                ((IAudioMeterInformation)control).GetPeakValue(out s.Peak);
                found.Add(s);
            }
        }
        return found;
    }

    public static bool IsTestWebKit(Session s) {
        return s.Path.IndexOf("\\ms-playwright\\webkit-", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static void Guard(int parent) {
        var told = new HashSet<uint>();
        using (var owner = Process.GetProcessById(parent)) {
            while (!owner.WaitForExit(25)) {
                foreach (var s in Sessions()) {
                    if (!IsTestWebKit(s)) continue;
                    if (!s.Mute) s.Volume.SetMute(true, IntPtr.Zero);
                    if (told.Add(s.Pid)) Console.WriteLine("muted " + s.Pid + " " + System.IO.Path.GetFileName(s.Path) + (s.Mute ? " (already)" : ""));
                }
            }
        }
    }
}
'@
if ($Mode -eq "list") {
  [Mixer]::Sessions() | ForEach-Object { "{0} state={1} mute={2} peak={3:F4} {4}" -f $_.Pid, $_.State, $_.Mute, $_.Peak, $_.Path }
} else {
  [Console]::WriteLine("ready")
  [Mixer]::Guard([int]$Mode)
}
