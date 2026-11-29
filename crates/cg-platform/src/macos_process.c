// Darwin verifies the audit token, including the PID generation, when signaling.
// All callers must specify the verified path and the current user must own the process.
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <unistd.h>

int nova_stop_owned_process(int pid, const char *expected, int orphan, uint64_t *started) {
    if (pid <= 1 || pid == getpid()) return EPERM;
    struct proc_bsdinfo info = {0};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info))
        return errno ? errno : ESRCH;
    if (info.pbi_uid != geteuid() || (orphan && info.pbi_ppid != 1)) return EPERM;
    if (info.pbi_status == SZOMB) return ESRCH;
    mach_port_t task = MACH_PORT_NULL;
    if (task_name_for_pid(mach_task_self(), pid, &task) != KERN_SUCCESS) return EACCES;
    audit_token_t token = {0};
    mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
    kern_return_t kr = task_info(task, TASK_AUDIT_TOKEN, (task_info_t)&token, &count);
    mach_port_deallocate(mach_task_self(), task);
    if (kr != KERN_SUCCESS || token.val[1] != geteuid() || token.val[5] != (uint32_t)pid) return EACCES;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath_audittoken(&token, path, sizeof(path)) <= 0) return errno ? errno : ESRCH;
    if (strcmp(path, expected) != 0) return EAGAIN;
    if (orphan && (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)
                   || info.pbi_ppid != 1)) return EAGAIN;
    if (proc_signal_with_audittoken(&token, SIGTERM) < 0) return errno;
    // Count only an observed exit. A client may decline a graceful termination.
    for (int i=0; i<30; ++i) {
        if (proc_pidpath_audittoken(&token, path, sizeof(path)) <= 0 && errno == ESRCH) break;
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == sizeof(info)
            && info.pbi_status == SZOMB) break;
        if (i == 29) return EBUSY;
        usleep(20000);
    }
    *started = info.pbi_start_tvsec;
    return 0;
}
