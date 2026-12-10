/**
 * Claude voice on a Windows host, through a virtual audio cable: the
 * canonical way a take reaches Windows from another device (the phone over
 * the relay, or Obsidian over SSH), and the preferred one on the machine
 * itself.
 *
 * Claude Code on Windows records only from the default microphone, through
 * its native recorder, with no setting for another device. So Gjetr runs the
 * dictating Claude from a hard link of claude.exe in a folder of its own, and
 * Windows' per-app default device sends that path, and only it, to the
 * cable's recording side. The user's own Claude, and every other program,
 * keep the real microphone. A feeder in the take's PowerShell plays the
 * take, which Gjetr writes as numbered files with hc's `file.write`, into the
 * cable's playback side.
 *
 * Windows sets a per-app device only for a process that has a sound session,
 * and keeps it by the program's path. So the path is primed once, by a copy
 * of PowerShell standing at it that opens the cable and names it for
 * itself; then the hard link takes its place (`findings/claude-voice-windows-cable.md`).
 *
 * Everything here is text sent to the host: shared by both halves
 * (ADR-0012), and nothing needs Node.
 */

/**
 * The helper, compiled once on the host by PowerShell's Add-Type (C# 5, as
 * .NET Framework's compiler takes it). Endpoints, their levels, the per-app
 * default, the take's sessions, and the feeder.
 */
export const WIN_AUDIO_CS = String.raw`using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace Gjetr {
	[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IMMDeviceEnumerator {
		[PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection devices);
		[PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
		[PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
	}
	[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IMMDeviceCollection {
		[PreserveSig] int GetCount(out int count);
		[PreserveSig] int Item(int index, out IMMDevice device);
	}
	[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IMMDevice {
		[PreserveSig] int Activate(ref Guid iid, int context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object found);
		[PreserveSig] int OpenPropertyStore(int access, out IPropertyStore store);
		[PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
		[PreserveSig] int GetState(out int state);
	}
	[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IPropertyStore {
		[PreserveSig] int GetCount(out int count);
		[PreserveSig] int GetAt(int index, out PropertyKey key);
		[PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
	}
	[StructLayout(LayoutKind.Sequential)]
	struct PropertyKey { public Guid Format; public int Id; }
	[StructLayout(LayoutKind.Explicit)]
	struct PropVariant { [FieldOffset(0)] public short Type; [FieldOffset(8)] public IntPtr Pointer; [FieldOffset(16)] public IntPtr Rest; }
	[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IAudioEndpointVolume {
		[PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
		[PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
		[PreserveSig] int GetChannelCount(out int count);
		[PreserveSig] int SetMasterVolumeLevel(float db, ref Guid context);
		[PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
		[PreserveSig] int GetMasterVolumeLevel(out float db);
		[PreserveSig] int GetMasterVolumeLevelScalar(out float level);
		[PreserveSig] int SetChannelVolumeLevel(int channel, float db, ref Guid context);
		[PreserveSig] int SetChannelVolumeLevelScalar(int channel, float level, ref Guid context);
		[PreserveSig] int GetChannelVolumeLevel(int channel, out float db);
		[PreserveSig] int GetChannelVolumeLevelScalar(int channel, out float level);
		[PreserveSig] int SetMute(bool mute, ref Guid context);
		[PreserveSig] int GetMute(out bool mute);
	}
	[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IAudioSessionManager2 {
		[PreserveSig] int GetAudioSessionControl(IntPtr guid, int flags, out IntPtr control);
		[PreserveSig] int GetSimpleAudioVolume(IntPtr guid, int flags, out IntPtr volume);
		[PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
	}
	[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IAudioSessionEnumerator {
		[PreserveSig] int GetCount(out int count);
		[PreserveSig] int GetSession(int index, out IAudioSessionControl2 session);
	}
	[ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IAudioSessionControl2 {
		[PreserveSig] int GetState(out int state);
		[PreserveSig] int GetDisplayName(out IntPtr name);
		[PreserveSig] int SetDisplayName(IntPtr name, IntPtr context);
		[PreserveSig] int GetIconPath(out IntPtr path);
		[PreserveSig] int SetIconPath(IntPtr path, IntPtr context);
		[PreserveSig] int GetGroupingParam(out Guid group);
		[PreserveSig] int SetGroupingParam(IntPtr group, IntPtr context);
		[PreserveSig] int RegisterAudioSessionNotification(IntPtr notify);
		[PreserveSig] int UnregisterAudioSessionNotification(IntPtr notify);
		[PreserveSig] int GetSessionIdentifier(out IntPtr id);
		[PreserveSig] int GetSessionInstanceIdentifier(out IntPtr id);
		[PreserveSig] int GetProcessId(out uint pid);
	}
	// Windows.Media.Internal.AudioPolicyConfig, Windows 10 21H2 and later: slot 25 of
	// the vtable, after IInspectable and 19 methods not used here (AudioSes.dll's
	// symbols, build 26100).
	[ComImport, Guid("ab3d4648-e242-459f-b02f-541c70306324"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
	interface IAudioPolicyConfigFactory {
		void GetIids(); void GetRuntimeClassName(); void GetTrustLevel();
		void M01(); void M02(); void M03(); void M04(); void M05(); void M06(); void M07(); void M08(); void M09(); void M10();
		void M11(); void M12(); void M13(); void M14(); void M15(); void M16(); void M17(); void M18(); void M19();
		[PreserveSig] int SetPersistedDefaultAudioEndpoint(uint pid, int flow, int role, IntPtr device);
	}
	[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}

	public class Cable {
		public string Name;
		public string Render;
		public string Capture;
		/** What the take is multiplied by: the cable's two levels undone. */
		public double Gain;
		public bool Muted;
	}

	public static class Audio {
		/** The loopback cables known, best first: their adapter's name, on both sides. */
		static readonly string[] Known = { "VB-Audio Virtual Cable", "Steam Streaming Microphone" };
		const int Active = 1;

		[DllImport("winmm.dll")] static extern int waveOutGetNumDevs();
		[DllImport("winmm.dll")] static extern int waveOutMessage(IntPtr device, int message, IntPtr first, IntPtr second);
		[DllImport("winmm.dll")] static extern int waveOutOpen(out IntPtr handle, int device, ref WaveFormat format, IntPtr callback, IntPtr instance, int flags);
		[DllImport("winmm.dll")] static extern int waveOutPrepareHeader(IntPtr handle, IntPtr header, int size);
		[DllImport("winmm.dll")] static extern int waveOutUnprepareHeader(IntPtr handle, IntPtr header, int size);
		[DllImport("winmm.dll")] static extern int waveOutWrite(IntPtr handle, IntPtr header, int size);
		[DllImport("winmm.dll")] static extern int waveOutReset(IntPtr handle);
		[DllImport("winmm.dll")] static extern int waveOutClose(IntPtr handle);
		[DllImport("combase.dll")] static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string text, int length, out IntPtr handle);
		[DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr handle);
		[DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr name, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object factory);

		[StructLayout(LayoutKind.Sequential)]
		struct WaveFormat { public short Tag, Channels; public int Rate, BytesPerSecond; public short Align, Bits, Extra; }
		[StructLayout(LayoutKind.Sequential)]
		struct WaveHeader { public IntPtr Data; public int Length, Recorded; public IntPtr User; public int Flags, Loops; public IntPtr Next, Reserved; }

		static IMMDeviceEnumerator Enumerator() { return (IMMDeviceEnumerator)new MMDeviceEnumerator(); }

		static string Property(IMMDevice device, string format, int id) {
			IPropertyStore store;
			if (device.OpenPropertyStore(0, out store) != 0) return "";
			PropertyKey key = new PropertyKey { Format = new Guid(format), Id = id };
			PropVariant value;
			if (store.GetValue(ref key, out value) != 0 || value.Type != 31) return "";
			return Marshal.PtrToStringUni(value.Pointer) ?? "";
		}

		static IAudioEndpointVolume Volume(IMMDevice device) {
			Guid iid = typeof(IAudioEndpointVolume).GUID;
			object found;
			device.Activate(ref iid, 23, IntPtr.Zero, out found);
			return (IAudioEndpointVolume)found;
		}

		/** Active endpoints of one direction, by id: their adapter's name and their own. */
		static List<string[]> Endpoints(int flow) {
			List<string[]> found = new List<string[]>();
			IMMDeviceCollection devices;
			if (Enumerator().EnumAudioEndpoints(flow, Active, out devices) != 0) return found;
			int count;
			devices.GetCount(out count);
			for (int index = 0; index < count; index++) {
				IMMDevice device;
				string id;
				devices.Item(index, out device);
				device.GetId(out id);
				found.Add(new string[] { id, Property(device, "b3f8fa53-0004-438e-9003-51a46e139bfc", 6), Property(device, "a45c254e-df1c-4efd-8020-67d146a850e0", 2) });
			}
			return found;
		}

		/** The best loopback cable here, or null. */
		public static Cable Find() {
			List<string[]> renders = Endpoints(0), captures = Endpoints(1);
			foreach (string name in Known) {
				string render = null, capture = null;
				foreach (string[] end in renders) if (end[1] == name && (render == null || end[2].IndexOf("16 Ch", StringComparison.Ordinal) < 0)) render = end[0];
				foreach (string[] end in captures) if (end[1] == name) capture = end[0];
				if (render == null || capture == null) continue;
				Cable cable = new Cable { Name = name, Render = render, Capture = capture };
				IMMDevice device;
				float captureDb = 0, renderDb = 0;
				bool captureMuted = false, renderMuted = false;
				Enumerator().GetDevice(capture, out device);
				IAudioEndpointVolume volume = Volume(device);
				volume.GetMasterVolumeLevel(out captureDb);
				volume.GetMute(out captureMuted);
				Enumerator().GetDevice(render, out device);
				volume = Volume(device);
				volume.GetMasterVolumeLevel(out renderDb);
				volume.GetMute(out renderMuted);
				cable.Gain = Math.Max(0.001, Math.Min(8, Math.Pow(10, -(captureDb + renderDb) / 20)));
				cable.Muted = captureMuted || renderMuted;
				return cable;
			}
			return null;
		}

		/** The waveOut device that plays into an endpoint, or -1. */
		static int WaveOut(string endpoint) {
			const int IdMessage = 0x800 + 17, SizeMessage = 0x800 + 18;
			for (int device = 0; device < waveOutGetNumDevs(); device++) {
				IntPtr size = Marshal.AllocHGlobal(8);
				try {
					Marshal.WriteInt64(size, 0);
					if (waveOutMessage(new IntPtr(device), SizeMessage, size, IntPtr.Zero) != 0) continue;
					int bytes = Marshal.ReadInt32(size);
					IntPtr text = Marshal.AllocHGlobal(bytes);
					try {
						if (waveOutMessage(new IntPtr(device), IdMessage, text, new IntPtr(bytes)) == 0 && Marshal.PtrToStringUni(text) == endpoint) return device;
					} finally { Marshal.FreeHGlobal(text); }
				} finally { Marshal.FreeHGlobal(size); }
			}
			return -1;
		}

		static IntPtr Open(string endpoint) {
			int device = WaveOut(endpoint);
			if (device < 0) throw new Exception("the cable has no playback device");
			// 16 kHz mono float: the cable's level undone without losing bits.
			WaveFormat format = new WaveFormat { Tag = 3, Channels = 1, Rate = 16000, BytesPerSecond = 64000, Align = 4, Bits = 32 };
			IntPtr handle;
			int result = waveOutOpen(out handle, device, ref format, IntPtr.Zero, IntPtr.Zero, 0);
			if (result != 0) throw new Exception("the cable would not open: " + result);
			return handle;
		}

		/**
		 * Makes the cable this program's default microphone in every role, which
		 * Windows keeps for the program's path. Only a process with a sound
		 * session can be named, so it opens the cable first.
		 */
		public static void Prime(Cable cable) {
			IntPtr handle = Open(cable.Render);
			try {
				IntPtr name;
				const string Class = "Windows.Media.Internal.AudioPolicyConfig";
				WindowsCreateString(Class, Class.Length, out name);
				Guid iid = typeof(IAudioPolicyConfigFactory).GUID;
				object found;
				int result = RoGetActivationFactory(name, ref iid, out found);
				WindowsDeleteString(name);
				if (result != 0) throw new Exception("per-app devices are not available: " + result.ToString("X"));
				IAudioPolicyConfigFactory policy = (IAudioPolicyConfigFactory)found;
				string device = @"\\?\SWD#MMDEVAPI#" + cable.Capture + "#{2eef81be-33fa-4800-9670-1cd474972c3f}";
				for (int role = 0; role < 3; role++) {
					IntPtr text;
					WindowsCreateString(device, device.Length, out text);
					result = policy.SetPersistedDefaultAudioEndpoint((uint)System.Diagnostics.Process.GetCurrentProcess().Id, 1, role, text);
					WindowsDeleteString(text);
					if (result != 0) throw new Exception("the per-app device was refused: " + result.ToString("X"));
				}
			} finally { waveOutClose(handle); }
		}

		/** Whether a process records from an endpoint. */
		public static bool Records(string endpoint, int pid) {
			IMMDevice device;
			if (Enumerator().GetDevice(endpoint, out device) != 0) return false;
			Guid iid = typeof(IAudioSessionManager2).GUID;
			object found;
			if (device.Activate(ref iid, 23, IntPtr.Zero, out found) != 0) return false;
			IAudioSessionEnumerator sessions;
			if (((IAudioSessionManager2)found).GetSessionEnumerator(out sessions) != 0) return false;
			int count;
			sessions.GetCount(out count);
			for (int index = 0; index < count; index++) {
				IAudioSessionControl2 session;
				uint owner;
				int state;
				sessions.GetSession(index, out session);
				session.GetProcessId(out owner);
				session.GetState(out state);
				if (owner == pid && state == 1) return true;
			}
			return false;
		}

		/**
		 * Plays the take into the cable: in\0.pcm, in\1.pcm, ... (16 kHz s16le
		 * mono), each deleted once queued. Says in "listens" when the take's
		 * Claude records from the cable, once "begun" is there. Runs until the
		 * process ends.
		 */
		public static void Feed(string folder, Cable cable, int pid) {
			Thread thread = new Thread(new ThreadStart(delegate { FeedLoop(folder, cable, pid); }));
			thread.IsBackground = true;
			thread.Start();
		}

		static void FeedLoop(string folder, Cable cable, int pid) {
			try { Play(folder, cable, pid); } catch (Exception error) {
				try { File.WriteAllText(Path.Combine(folder, "listens"), "error: " + error.Message); } catch (Exception) { }
			}
		}

		static void Play(string folder, Cable cable, int pid) {
			string inbox = Path.Combine(folder, "in"), used = Path.Combine(folder, "used");
			Directory.CreateDirectory(inbox);
			IntPtr handle = Open(cable.Render);
			int size = Marshal.SizeOf(typeof(WaveHeader));
			List<IntPtr> queued = new List<IntPtr>();
			long next = 0;
			bool listens = false;
			DateTime asked = DateTime.MinValue;
			while (true) {
				string file = Path.Combine(inbox, next + ".pcm");
				byte[] bytes = null;
				if (File.Exists(file)) {
					try { bytes = File.ReadAllBytes(file); File.Delete(file); } catch (IOException) { bytes = null; }
				}
				if (bytes != null) {
					next++;
					float[] samples = new float[bytes.Length / 2];
					for (int index = 0; index < samples.Length; index++) samples[index] = (float)(BitConverter.ToInt16(bytes, index * 2) / 32768.0 * cable.Gain);
					WaveHeader header = new WaveHeader { Data = Marshal.AllocHGlobal(samples.Length * 4), Length = samples.Length * 4 };
					Marshal.Copy(samples, 0, header.Data, samples.Length);
					IntPtr pointer = Marshal.AllocHGlobal(size);
					Marshal.StructureToPtr(header, pointer, false);
					waveOutPrepareHeader(handle, pointer, size);
					waveOutWrite(handle, pointer, size);
					queued.Add(pointer);
					try { File.SetLastWriteTimeUtc(used, DateTime.UtcNow); } catch (IOException) { }
					continue;
				}
				for (int index = queued.Count - 1; index >= 0; index--) {
					WaveHeader done = (WaveHeader)Marshal.PtrToStructure(queued[index], typeof(WaveHeader));
					if ((done.Flags & 1) == 0) continue;
					waveOutUnprepareHeader(handle, queued[index], size);
					Marshal.FreeHGlobal(done.Data);
					Marshal.FreeHGlobal(queued[index]);
					queued.RemoveAt(index);
				}
				if (!listens && (DateTime.UtcNow - asked).TotalMilliseconds > 100 && File.Exists(Path.Combine(folder, "begun"))) {
					asked = DateTime.UtcNow;
					listens = Records(cable.Capture, pid);
					if (listens) File.WriteAllText(Path.Combine(folder, "listens"), "yes");
				}
				Thread.Sleep(10);
			}
		}
	}
}
`;

/** FNV-1a of the text, as 8 hex digits: the helper's version in its file names. */
function hash(text: string): string {
	let value = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		value ^= text.charCodeAt(index);
		value = Math.imul(value, 0x01000193) >>> 0;
	}
	return value.toString(16).padStart(8, '0');
}

/** The stand-in at the link's path: opens the cable and names it as its microphone. */
const PRIME_PS1 = String.raw`param([string]$dll)
$ErrorActionPreference = 'Stop'
Add-Type -Path $dll
$cable = [Gjetr.Audio]::Find()
if (-not $cable) { exit 3 }
[Gjetr.Audio]::Prime($cable)
exit 0
`;

/**
 * The hidden terminal's program on Windows with a cable: the take's folder,
 * the link to claude.exe routed to the cable, Claude on it, and the feeder.
 * Anything in the way is said on a line starting "Gjetr:", which the take
 * reads off the screen. The folder goes with Claude; what a killed one left
 * behind is taken down by the next. The user's own Claude settings are not
 * touched. `@VERSION@` and `@IDLE@` are filled in below.
 */
const RUN_PS1 = String.raw`param([string]$id, [string]$language)
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'Gjetr\dictation'
$dir = Join-Path $env:TEMP "gjetr-dictation-$id"
function Stop-Take([string]$why) { Write-Host "Gjetr: $why"; Start-Sleep -Seconds 30; exit 1 }
Get-ChildItem $env:TEMP -Directory -Filter 'gjetr-dictation-*' | ForEach-Object {
	$old = [int](Get-Content (Join-Path $_.FullName 'pid') -ErrorAction SilentlyContinue | Select-Object -First 1)
	if ($_.LastWriteTime -lt (Get-Date).AddMinutes(-1) -and -not ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue))) { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
}
New-Item -ItemType Directory -Force $dir | Out-Null
Set-Content (Join-Path $dir 'pid') $PID
# Helpers of other versions, a day after a take last used them; this version's are marked used now.
# A device with another Gjetr puts its own back.
Get-ChildItem $base | Where-Object { $_.Name -match '^(audio|prime|run)-[0-9a-f]{8}\.' } | ForEach-Object {
	if ($_.Name.Contains('@VERSION@')) { if ($_.Name -notmatch '\.dll\.') { $_.LastWriteTime = Get-Date } }
	elseif ($_.LastWriteTime -lt (Get-Date).AddDays(-1)) { Remove-Item -Force $_.FullName -ErrorAction SilentlyContinue }
}
# What a compile that lost the race left.
Get-ChildItem $base | Where-Object { $_.Name -match '\.dll\.' -and $_.LastWriteTime -lt (Get-Date).AddHours(-1) } | Remove-Item -Force -ErrorAction SilentlyContinue
$dll = Join-Path $base 'audio-@VERSION@.dll'
if (-not (Test-Path $dll)) {
	$made = "$dll.$id"
	try { Add-Type -TypeDefinition (Get-Content -Raw (Join-Path $base 'audio-@VERSION@.cs')) -OutputAssembly $made -OutputType Library } catch { Stop-Take "the audio helper did not compile: $_" }
	Move-Item $made $dll -ErrorAction SilentlyContinue
	Remove-Item $made -ErrorAction SilentlyContinue
}
Add-Type -Path $dll
$cable = [Gjetr.Audio]::Find()
if (-not $cable) { Stop-Take 'no virtual audio cable was found.' }
if ($cable.Muted) { Stop-Take "the cable ($($cable.Name)) is muted in Windows' sound settings." }
$exe = Join-Path $base 'claude.exe'
$routed = Join-Path $base 'routed'
$lock = New-Object Threading.Mutex($false, 'Local\gjetr-dictation-setup')
$owned = $false
$blocked = $null
try {
	# Shorter than the take waits; a holder that was killed leaves the lock to the next.
	try { $owned = $lock.WaitOne(20000) } catch [Threading.AbandonedMutexException] { $owned = $true }
	if (-not $owned) { throw 'another take is still setting up' }
	$real = (Get-Command claude -CommandType Application | Select-Object -First 1).Source
	if (-not $real -or -not $real.EndsWith('.exe')) { throw "Claude Code's native install (claude.exe) was not found." }
	# Asides a killed take left; -Filter would match claude.exe itself.
	Get-ChildItem $base | Where-Object { $_.Name -like 'claude.exe.*' } | Remove-Item -Force -ErrorAction SilentlyContinue
	$want = Get-Item $real
	$have = Get-Item $exe -ErrorAction SilentlyContinue
	if (-not $have -or $have.Length -ne $want.Length -or $have.LastWriteTimeUtc -ne $want.LastWriteTimeUtc) {
		# A Claude still running from the old link keeps it until it ends.
		try {
			if ($have) { Remove-Item -Force $exe }
			try { New-Item -ItemType HardLink -Path $exe -Target $real | Out-Null } catch { Copy-Item $real $exe }
		} catch { if (-not (Test-Path $exe)) { throw "Claude Code could not be linked into $($base): $_" } }
	}
	if ((Get-Content $routed -ErrorAction SilentlyContinue | Select-Object -First 1) -ne $cable.Capture) {
		$aside = "$exe.$id"
		Move-Item $exe $aside
		try {
			Copy-Item (Join-Path $PSHOME 'powershell.exe') $exe
			& $exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $base 'prime-@VERSION@.ps1') $dll
			if ($LASTEXITCODE -ne 0) { throw "exit $LASTEXITCODE" }
			Set-Content $routed $cable.Capture
		} catch {
			$failed = "$_"
		} finally {
			Remove-Item -Force $exe -ErrorAction SilentlyContinue
			Move-Item $aside $exe
		}
		if ($failed) { throw "Windows would not send Gjetr's Claude to the cable: $failed" }
	}
} catch {
	$blocked = "$_"
} finally { if ($owned) { $lock.ReleaseMutex() } }
# Said outside the lock, which the next take may need meanwhile.
if ($blocked) { Stop-Take $blocked }
Set-Content -Encoding UTF8 (Join-Path $dir 'hook.ps1') @'
$reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false))
[IO.File]::WriteAllText((Join-Path $args[0] 'text.new'), $reader.ReadToEnd())
Move-Item -Force (Join-Path $args[0] 'text.new') (Join-Path $args[0] 'text')
exit 2
'@
$q = [char]34
$slash = $dir -replace '\\', '/'
$hook = "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $q$slash/hook.ps1$q $q$slash$q"
$settings = @{ voice = @{ enabled = $true; mode = 'tap' }; hooks = @{ UserPromptSubmit = @(@{ hooks = @(@{ type = 'command'; command = $hook }) }) } }
if ($language -and $language -ne '-') { $settings.language = $language }
[IO.File]::WriteAllText((Join-Path $dir 'settings.json'), (ConvertTo-Json $settings -Depth 8))
New-Item -ItemType File -Force (Join-Path $dir 'used') | Out-Null
$env:DISABLE_AUTOUPDATER = '1'
$claude = Start-Process -FilePath $exe -ArgumentList @('--settings', "$q$dir\settings.json$q", '--setting-sources', '""', '--strict-mcp-config', '--tools', '""') -NoNewWindow -PassThru
try {
	[Gjetr.Audio]::Feed($dir, $cable, $claude.Id)
	while (-not $claude.HasExited) {
		Start-Sleep -Seconds 2
		$idle = @IDLE@
		if (Test-Path (Join-Path $dir 'begun')) { $idle = 1 }
		if (((Get-Date) - (Get-Item (Join-Path $dir 'used')).LastWriteTime).TotalMinutes -gt $idle) { break }
	}
} finally {
	if (-not $claude.HasExited) { taskkill /T /F /PID $claude.Id | Out-Null }
	Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
}
`;

/** The helper's version: a new one installs beside the old. */
export const WIN_AUDIO_VERSION = hash(WIN_AUDIO_CS + PRIME_PS1 + RUN_PS1);

/** The files the cable needs on the host, by name in `%LOCALAPPDATA%\Gjetr\dictation`. */
export function winAudioFiles(idleMinutes: number): Record<string, string> {
	const fill = (text: string): string => text.replace(/@VERSION@/g, WIN_AUDIO_VERSION).replace(/@IDLE@/g, String(idleMinutes));
	return {
		[`audio-${WIN_AUDIO_VERSION}.cs`]: WIN_AUDIO_CS,
		[`prime-${WIN_AUDIO_VERSION}.ps1`]: fill(PRIME_PS1),
		// Last: its presence says the others are there.
		[`run-${WIN_AUDIO_VERSION}.ps1`]: fill(RUN_PS1),
	};
}

/** The adapters whose two sides loop, as the registry names them; the same list as the helper's. */
const CABLES = ['VB-Audio Virtual Cable', 'Steam Streaming Microphone'];

/**
 * What a Windows host has for dictation, one word per line: `claude` when
 * Claude Code is missing, else `cable`, `nocable` or `native` (a cable, but
 * no claude.exe to link); then `%LOCALAPPDATA%`, `%TEMP%`, and `installed`
 * when this version's helper is there. Read from the registry, so no
 * compiler runs to ask.
 */
export const WIN_CHECK_SCRIPT = String.raw`$ErrorActionPreference = 'SilentlyContinue'
$claude = Get-Command claude -CommandType Application | Select-Object -First 1
$state = 'nocable'
if (-not $claude) { $state = 'claude' } else {
	$sides = @{}
	foreach ($flow in 'Render', 'Capture') {
		Get-ChildItem "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\$flow" | ForEach-Object {
			if (((Get-ItemProperty $_.PSPath).DeviceState -band 0xF) -ne 1) { return }
			$name = (Get-ItemProperty (Join-Path $_.PSPath 'Properties')).'{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
			$sides["$flow|$name"] = $true
		}
	}
	foreach ($name in @(@CABLES@)) { if ($sides["Render|$name"] -and $sides["Capture|$name"]) { $state = 'cable' } }
	if ($state -eq 'cable' -and -not $claude.Source.EndsWith('.exe')) { $state = 'native' }
}
$state
$env:LOCALAPPDATA
$env:TEMP
if (Test-Path (Join-Path $env:LOCALAPPDATA 'Gjetr\dictation\run-@VERSION@.ps1')) { 'installed' }
`
	.replace(/@VERSION@/g, WIN_AUDIO_VERSION)
	.replace('@CABLES@', CABLES.map((name) => `'${name}'`).join(', '));
