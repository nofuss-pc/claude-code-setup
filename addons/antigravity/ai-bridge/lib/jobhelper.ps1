$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class R5Job {
  [StructLayout(LayoutKind.Sequential)] public struct BASIC { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] public struct IOC { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] public struct EXT { public BASIC Basic; public IOC Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] public struct PBI { public IntPtr ExitStatus, PebBaseAddress, AffinityMask, BasePriority, UniqueProcessId, InheritedFromUniqueProcessId; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr sa, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int cls, ref EXT i, uint len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int cls, out EXT i, uint len, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")] static extern bool QueryList(IntPtr j, int cls, IntPtr i, uint len, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool inJob);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr p, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr p, int cls, out PBI i, int len, out int ret);
  const uint KILL_ON_JOB_CLOSE = 0x2000;
  static IntPtr J = IntPtr.Zero;
  static bool assigned = false;
  static long readyAt = 0;
  static long ParentOf(IntPtr p) {
    PBI b; int r;
    return NtQueryInformationProcess(p, 0, out b, Marshal.SizeOf(typeof(PBI)), out r) == 0 ? b.InheritedFromUniqueProcessId.ToInt64() : -1;
  }
  public static uint Limits() {
    EXT x;
    if (!QueryInformationJobObject(J, 9, out x, (uint)Marshal.SizeOf(typeof(EXT)), IntPtr.Zero)) return 0xFFFFFFFF;
    return x.Basic.LimitFlags;
  }
  public static string Create() {
    J = CreateJobObject(IntPtr.Zero, null); // unnamed; null security attributes = handle not inheritable
    if (J == IntPtr.Zero) return "err CreateJobObject " + Marshal.GetLastWin32Error();
    if (!SetHandleInformation(J, 1, 0)) return "err SetHandleInformation " + Marshal.GetLastWin32Error(); // HANDLE_FLAG_INHERIT off, explicitly
    EXT x = new EXT(); x.Basic.LimitFlags = KILL_ON_JOB_CLOSE; // nothing else: no BREAKAWAY_OK (0x800), no SILENT_BREAKAWAY_OK (0x1000), ever
    if (!SetInformationJobObject(J, 9, ref x, (uint)Marshal.SizeOf(typeof(EXT)))) return "err SetInformationJobObject " + Marshal.GetLastWin32Error();
    uint got = Limits();
    if (got != KILL_ON_JOB_CLOSE) return "err limits 0x" + got.ToString("x");
    readyAt = DateTime.UtcNow.ToFileTimeUtc();
    return "ready " + readyAt;
  }
  public static string Assign(int pid) {
    if (assigned) return "err Assign once"; // one helper holds one agy, nothing else
    long myParent = ParentOf(GetCurrentProcess());
    // PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION. The handle pins the process, so the
    // parent check and the assign are about the same process even if its pid is reused afterwards.
    IntPtr p = OpenProcess(0x1101, false, pid);
    if (p == IntPtr.Zero) return "err OpenProcess " + Marshal.GetLastWin32Error();
    try {
      long parent = ParentOf(p);
      if (myParent <= 0 || parent != myParent) return "err parent " + parent + "!=" + myParent;
      // agy is spawned right after this helper, so it is older than "ready"; a process holding a reused pid is younger.
      long created, x1, x2, x3;
      if (!GetProcessTimes(p, out created, out x1, out x2, out x3)) return "err GetProcessTimes " + Marshal.GetLastWin32Error();
      if (created >= readyAt) return "err created after ready";
      if (!AssignProcessToJobObject(J, p)) return "err AssignProcessToJobObject " + Marshal.GetLastWin32Error();
      bool inJob;
      if (!IsProcessInJob(p, J, out inJob)) return "err IsProcessInJob " + Marshal.GetLastWin32Error();
      if (!inJob) return "err IsProcessInJob false";
      assigned = true;
      return "ok " + pid;
    } finally { CloseHandle(p); }
  }
  public static string List() {
    int n = 1024; int size = 8 + n * IntPtr.Size; IntPtr b = Marshal.AllocHGlobal(size);
    try {
      if (!QueryList(J, 3, b, (uint)size, IntPtr.Zero)) return "err QueryInformationJobObject " + Marshal.GetLastWin32Error();
      int c = Marshal.ReadInt32(b, 4); string s = "pids";
      for (int i = 0; i < c; i++) s += " " + Marshal.ReadIntPtr(b, 8 + i * IntPtr.Size).ToInt64();
      return s;
    } finally { Marshal.FreeHGlobal(b); }
  }
}
'@
function Write-Line($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
$r = [R5Job]::Create()
Write-Line $r
if ($r -notlike 'ready *') { exit 2 }
while ($null -ne ($l = [Console]::In.ReadLine())) {
  $l = $l.Trim()
  if ($l -match '^[1-9][0-9]{0,8}$') { $o = [R5Job]::Assign([int]$l) }
  elseif ($l -eq 'limits') { $o = 'limits 0x' + [R5Job]::Limits().ToString('x') }
  elseif ($l -eq 'list') { $o = [R5Job]::List() }
  else { $o = 'err bad line' }
  Write-Line $o
}
