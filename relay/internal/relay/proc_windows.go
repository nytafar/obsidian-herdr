//go:build windows

package relay

import (
	"errors"
	"fmt"
	"os/exec"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// procTree is how a session ends hc and what hc started: on Windows, a job
// object, the counterpart of hc's process group on Unix.
//
//   - hc is started suspended and put in the job before it runs a single
//     instruction, so everything it starts is in the job too;
//   - the job kills what is left in it when its handle closes, which is
//     when hc has been reaped, or when the relay itself ends, even killed;
//   - it allows breaking away, so a process started to outlive its parent
//     with CREATE_BREAKAWAY_FROM_JOB leaves it: hc does that for the core
//     it starts when none runs (herdr-core platform/windows.rs), and the core
//     must outlive the session, as it does on Unix by leaving the group;
//   - hc gets no console window of its own.
//
// Windows has no SIGTERM for a process without a console of ours, so the
// timeline is stdin's end, then at KillAfter the whole job is ended; the
// TermAfter step does nothing here.
type procTree struct {
	job  windows.Handle
	warn string
}

func prepareHC(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NO_WINDOW}
}

// started puts the suspended hc in a new job, then lets it run. A job that
// cannot be made or joined is logged and hc runs without it (ending then
// only hc itself); hc that cannot be resumed is killed and an error.
func (t *procTree) started(cmd *exec.Cmd) error {
	pid := uint32(cmd.Process.Pid)
	if err := t.join(pid); err != nil {
		t.warn = "hc runs outside a job, so what it starts is not ended with it: " + err.Error()
	}
	if err := resume(pid); err != nil {
		cmd.Process.Kill() //nolint:errcheck
		t.release()
		return fmt.Errorf("resuming hc: %w", err)
	}
	return nil
}

func (t *procTree) join(pid uint32) error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_BREAKAWAY_OK
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		windows.CloseHandle(job) //nolint:errcheck
		return err
	}
	p, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		windows.CloseHandle(job) //nolint:errcheck
		return err
	}
	defer windows.CloseHandle(p) //nolint:errcheck
	if err := windows.AssignProcessToJobObject(job, p); err != nil {
		windows.CloseHandle(job) //nolint:errcheck
		return err
	}
	t.job = job
	return nil
}

// resume resumes every thread of pid; a process started suspended has one.
func resume(pid uint32) error {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snap) //nolint:errcheck
	var te windows.ThreadEntry32
	te.Size = uint32(unsafe.Sizeof(te))
	resumed := 0
	for err = windows.Thread32First(snap, &te); err == nil; err = windows.Thread32Next(snap, &te) {
		if te.OwnerProcessID != pid {
			continue
		}
		th, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, te.ThreadID)
		if err != nil {
			return err
		}
		_, rerr := windows.ResumeThread(th)
		windows.CloseHandle(th) //nolint:errcheck
		if rerr != nil {
			return rerr
		}
		resumed++
	}
	if !errors.Is(err, windows.ERROR_NO_MORE_FILES) {
		return err
	}
	if resumed == 0 {
		return errors.New("no thread to resume")
	}
	return nil
}

// term: nothing to send on Windows; stdin's end is the polite ask.
func (t *procTree) term(*exec.Cmd) {}

// kill ends the whole job, or hc alone when it has none.
func (t *procTree) kill(cmd *exec.Cmd) {
	if t.job != 0 {
		windows.TerminateJobObject(t.job, 1) //nolint:errcheck
		return
	}
	cmd.Process.Kill() //nolint:errcheck
}

// release closes the job, which ends anything hc left in it.
func (t *procTree) release() {
	if t.job != 0 {
		windows.CloseHandle(t.job) //nolint:errcheck
		t.job = 0
	}
}

func (t *procTree) warning() string { return t.warn }
