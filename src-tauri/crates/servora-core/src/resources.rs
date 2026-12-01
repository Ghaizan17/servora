//! Host resource readings for the dashboard.
//!
//! Everything here is read from `/proc` and `statvfs` as the desktop user: no
//! root, no D-Bus, no external command. When a source cannot be read the field
//! is `None` instead of an invented value, so the UI can show "—".

use std::path::Path;

use serde::{Deserialize, Serialize};

/// One snapshot of the machine Servora runs on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemResources {
    pub cpu_count: u32,
    /// 1 minute load average.
    pub load_1: f64,
    pub load_5: f64,
    pub load_15: f64,
    /// `load_1` as a percentage of the available cores.
    pub load_percent: f64,
    pub memory_total_kb: u64,
    pub memory_available_kb: u64,
    pub memory_used_kb: u64,
    pub memory_used_percent: f64,
    pub swap_total_kb: u64,
    pub swap_used_kb: u64,
    pub disk_total_kb: u64,
    pub disk_available_kb: u64,
    pub disk_used_kb: u64,
    pub disk_used_percent: f64,
    /// Path the disk figures were measured on (Servora's own data directory).
    pub disk_path: String,
    /// Mount point that holds `disk_path`.
    pub disk_mount: String,
    pub uptime_seconds: u64,
    /// Resident memory of this Servora process, KiB. `0` when unreadable.
    pub self_memory_kb: u64,
    /// Seconds since this Servora process started. `0` when unreadable.
    pub self_uptime_seconds: u64,
    /// Kernel release, for the environment line on the dashboard.
    pub kernel: Option<String>,
    /// Fedora release string, e.g. `Fedora release 45 (Forty Five)`.
    pub fedora_release: Option<String>,
}

/// Read the machine, measuring the disk that holds `target`.
///
/// `target` is normally Servora's data directory, so the figure describes the
/// filesystem Servora actually writes to instead of whatever `/` happens to be
/// (they differ on a machine with a separate `/home`).
pub fn read(target: &Path) -> SystemResources {
    let cpu_count = std::thread::available_parallelism()
        .map(|count| count.get() as u32)
        .unwrap_or(1);
    let (load_1, load_5, load_15) = load_average().unwrap_or((0.0, 0.0, 0.0));
    let memory = memory_info();
    let disk = disk_usage(target);
    let measured = nearest_existing(target);

    let memory_total_kb = memory.as_ref().map(|m| m.total).unwrap_or(0);
    let memory_available_kb = memory.as_ref().map(|m| m.available).unwrap_or(0);
    let memory_used_kb = memory_total_kb.saturating_sub(memory_available_kb);

    SystemResources {
        cpu_count,
        load_1,
        load_5,
        load_15,
        load_percent: if cpu_count == 0 {
            0.0
        } else {
            (load_1 / f64::from(cpu_count) * 100.0).round()
        },
        memory_total_kb,
        memory_available_kb,
        memory_used_kb,
        memory_used_percent: percent(memory_used_kb, memory_total_kb),
        swap_total_kb: memory.as_ref().map(|m| m.swap_total).unwrap_or(0),
        swap_used_kb: memory.as_ref().map(|m| m.swap_used).unwrap_or(0),
        disk_total_kb: disk.as_ref().map(|d| d.total).unwrap_or(0),
        disk_available_kb: disk.as_ref().map(|d| d.available).unwrap_or(0),
        disk_used_kb: disk.as_ref().map(|d| d.used).unwrap_or(0),
        disk_used_percent: disk.as_ref().map(|d| d.used_percent).unwrap_or(0.0),
        disk_path: target.display().to_string(),
        disk_mount: measured
            .as_deref()
            .and_then(mount_point_for)
            .or_else(|| measured.as_ref().map(|path| path.display().to_string()))
            .unwrap_or_else(|| target.display().to_string()),
        uptime_seconds: uptime_seconds().unwrap_or(0),
        self_memory_kb: self_memory_kb().unwrap_or(0),
        self_uptime_seconds: process_uptime_seconds().unwrap_or(0),
        kernel: kernel_release(),
        fedora_release: fedora_release(),
    }
}

/// `load_1`, `load_5`, `load_15` from `/proc/loadavg`.
pub fn load_average() -> Option<(f64, f64, f64)> {
    let text = std::fs::read_to_string("/proc/loadavg").ok()?;
    parse_load_average(&text)
}

fn parse_load_average(text: &str) -> Option<(f64, f64, f64)> {
    let mut fields = text.split_whitespace();
    let one = fields.next()?.replace(',', ".").parse().ok()?;
    let five = fields.next()?.replace(',', ".").parse().ok()?;
    let fifteen = fields.next()?.replace(',', ".").parse().ok()?;
    Some((one, five, fifteen))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MemoryInfo {
    total: u64,
    available: u64,
    swap_total: u64,
    swap_used: u64,
}

fn memory_info() -> Option<MemoryInfo> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    memory_from_text(&text)
}

fn memory_from_text(text: &str) -> Option<MemoryInfo> {
    let meminfo = parse_meminfo(text);
    let total = meminfo.get("MemTotal")?;
    // `MemAvailable` exists since 3.14; fall back to free + buffers + cache.
    let available = meminfo
        .get("MemAvailable")
        .copied()
        .or_else(|| {
            Some(meminfo.get("MemFree")? + meminfo.get("Buffers")? + meminfo.get("Cached")?)
        })
        .unwrap_or(0);
    let swap_total = meminfo.get("SwapTotal").copied().unwrap_or(0);
    let swap_free = meminfo.get("SwapFree").copied().unwrap_or(0);
    Some(MemoryInfo {
        total: *total,
        available,
        swap_total,
        swap_used: swap_total.saturating_sub(swap_free),
    })
}

fn parse_meminfo(text: &str) -> std::collections::HashMap<String, u64> {
    text.lines()
        .filter_map(|line| {
            let (key, rest) = line.split_once(':')?;
            let value = rest.split_whitespace().next()?.parse().ok()?;
            Some((key.trim().to_string(), value))
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct DiskUsage {
    total: u64,
    available: u64,
    used: u64,
    used_percent: f64,
}

/// The path itself, or its closest existing parent.
///
/// A fresh install has no data directory yet; the partition is the same, so the
/// reading still describes the disk Servora will write to.
fn nearest_existing(path: &Path) -> Option<std::path::PathBuf> {
    let mut candidate = Some(path);
    while let Some(current) = candidate {
        if current.exists() {
            return Some(current.to_path_buf());
        }
        candidate = current.parent();
    }
    None
}

/// Mount point (`/`, `/home`, …) that holds `path`, from `/proc/self/mountinfo`.
pub fn mount_point_for(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string("/proc/self/mountinfo").ok()?;
    mount_point_from(&text, path)
}

fn mount_point_from(mountinfo: &str, path: &Path) -> Option<String> {
    let target = path.to_string_lossy();
    let mut best: Option<String> = None;
    for line in mountinfo.lines() {
        // The mount point is the fifth field; the separator is a literal " - ".
        let mut fields = line.split(' ');
        let mount = fields.nth(4)?;
        let mount = unescape_mount_path(mount);
        // A prefix match must end on a path boundary: /home must not match /home2.
        let mut matched = target.starts_with(&mount);
        if matched && mount != "/" && !target.starts_with(&format!("{mount}/")) && target != mount {
            matched = false;
        }
        if !matched {
            continue;
        }
        if best
            .as_deref()
            .map(|current| mount.len() >= current.len())
            .unwrap_or(true)
        {
            best = Some(mount);
        }
    }
    best
}

/// `/proc` escapes spaces and a few characters as octal (`\040`).
fn unescape_mount_path(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(value.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\' && index + 3 < bytes.len() {
            let octal = &value[index + 1..index + 4];
            if let Ok(code) = u8::from_str_radix(octal, 8) {
                out.push(code as char);
                index += 4;
                continue;
            }
        }
        out.push(value[index..].chars().next().unwrap_or_default());
        index += value[index..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
    }
    out
}

fn disk_usage(target: &Path) -> Option<DiskUsage> {
    let path = nearest_existing(target)?;
    let stats = statvfs(&path)?;
    let total = stats.blocks.saturating_mul(stats.fragment_size) / 1024;
    let available = stats.blocks_available.saturating_mul(stats.fragment_size) / 1024;
    let free = stats.blocks_free.saturating_mul(stats.fragment_size) / 1024;
    let used = total.saturating_sub(free);
    Some(DiskUsage {
        total,
        available,
        used,
        used_percent: percent(used, total),
    })
}

#[derive(Debug, Clone, Copy)]
struct VfsStats {
    fragment_size: u64,
    blocks: u64,
    blocks_free: u64,
    blocks_available: u64,
}

#[cfg(unix)]
fn statvfs(path: &Path) -> Option<VfsStats> {
    use std::os::unix::ffi::OsStrExt;

    let mut raw = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `c_path` is a valid NUL-terminated string and `raw` is large
    // enough for the struct the kernel writes when `statvfs` returns 0.
    let result = unsafe { libc::statvfs(c_path.as_ptr(), raw.as_mut_ptr()) };
    if result != 0 {
        return None;
    }
    // SAFETY: `statvfs` succeeded, so the struct is fully initialised.
    let stats = unsafe { raw.assume_init() };
    Some(VfsStats {
        fragment_size: stats.f_frsize as u64,
        blocks: stats.f_blocks as u64,
        blocks_free: stats.f_bfree as u64,
        blocks_available: stats.f_bavail as u64,
    })
}

#[cfg(not(unix))]
fn statvfs(_path: &Path) -> Option<VfsStats> {
    None
}

fn uptime_seconds() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/uptime").ok()?;
    let value: f64 = text.split_whitespace().next()?.parse().ok()?;
    Some(value as u64)
}

/// Resident set size of this process (what running Servora actually costs).
fn self_memory_kb() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/self/status").ok()?;
    parse_vm_rss(&text)
}

fn parse_vm_rss(status: &str) -> Option<u64> {
    status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

/// Seconds this process has been alive, not how long the machine has been up.
fn process_uptime_seconds() -> Option<u64> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let started = parse_start_ticks(&stat)? / USER_HZ;
    let boot = uptime_seconds()? as f64;
    Some((boot - started).max(0.0).round() as u64)
}

/// Linux reports times in `USER_HZ` ticks, which is 100 on every Fedora kernel.
const USER_HZ: f64 = 100.0;

/// Field 22 of `/proc/<pid>/stat` is the start time in clock ticks. The command
/// name in field 2 sits inside parentheses and may contain spaces, so the count
/// starts after the last `)`.
fn parse_start_ticks(stat: &str) -> Option<f64> {
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

fn kernel_release() -> Option<String> {
    let text = std::fs::read_to_string("/proc/sys/kernel/osrelease").ok()?;
    let value = text.trim().to_string();
    (!value.is_empty()).then_some(value)
}

fn fedora_release() -> Option<String> {
    let text = std::fs::read_to_string("/etc/fedora-release").ok()?;
    let value = text.lines().next()?.trim().to_string();
    (!value.is_empty()).then_some(value)
}

fn percent(used: u64, total: u64) -> f64 {
    if total == 0 {
        return 0.0;
    }
    (used as f64 / total as f64 * 1000.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_average_parses_the_three_fields() {
        assert_eq!(
            parse_load_average("0.42 0.35 0.28 1/1234 5678\n"),
            Some((0.42, 0.35, 0.28))
        );
        assert_eq!(
            parse_load_average("0,15 0,10 0,05 2/90 123\n"),
            Some((0.15, 0.10, 0.05))
        );
        assert_eq!(parse_load_average("garbage"), None);
    }

    #[test]
    fn meminfo_reads_kilobytes_and_derives_swap() {
        let text = "MemTotal:       16384000 kB\nMemFree:         1000000 kB\nMemAvailable:    8192000 kB\nBuffers:          200000 kB\nCached:          3000000 kB\nSwapTotal:       2097152 kB\nSwapFree:        1048576 kB\n";
        let info = memory_from_text(text).expect("MemTotal is present");
        assert_eq!(info.total, 16_384_000);
        assert_eq!(info.available, 8_192_000);
        assert_eq!(info.swap_total, 2_097_152);
        assert_eq!(info.swap_used, 1_048_576);
    }

    #[test]
    fn meminfo_without_available_uses_free_buffers_cache() {
        let info = memory_from_text(
            "MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 150 kB\n",
        )
        .expect("MemTotal is present");
        assert_eq!(info.available, 300);
        assert_eq!(info.total, 1000);
    }

    #[test]
    fn percentages_never_divide_by_zero() {
        assert_eq!(percent(0, 0), 0.0);
        assert_eq!(percent(50, 200), 25.0);
        assert_eq!(percent(1, 3), 33.3);
    }

    #[test]
    fn process_start_time_is_read_after_the_command_name() {
        // Field 2 is the command name and can contain spaces; the start time is
        // field 22, which is the 20th token after the closing parenthesis.
        let line = "1234 (php-fpm: pool www) S 1 1234 1234 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 98765 123456 789 18446744073709551615";
        assert_eq!(parse_start_ticks(line), Some(98_765.0));
        assert_eq!(parse_start_ticks("no parentheses here"), None);
    }

    #[test]
    fn vm_rss_is_read_from_the_status_file() {
        let status = "Name:\tservora\nVmPeak:\t  812345 kB\nVmRSS:\t  145678 kB\nThreads:\t8\n";
        assert_eq!(parse_vm_rss(status), Some(145_678));
        assert_eq!(parse_vm_rss("VmPeak:\t 1 kB\n"), None);
    }

    #[test]
    fn live_snapshot_is_consistent() {
        let resources = read(Path::new("/"));
        assert!(resources.cpu_count >= 1);
        assert!(resources.memory_total_kb > 0, "MemTotal must be readable");
        assert!(resources.memory_used_kb <= resources.memory_total_kb);
        assert!(resources.memory_used_percent <= 100.0);
        assert!(resources.uptime_seconds > 0);
        assert!(resources.self_memory_kb > 0, "the test process has an RSS");
        // A freshly started test binary is younger than the machine.
        assert!(resources.self_uptime_seconds <= resources.uptime_seconds);
        assert_eq!(resources.disk_mount, "/");
        assert_eq!(resources.disk_path, "/");
        // Kernel and release strings are optional; when present they are non-empty.
        if let Some(kernel) = &resources.kernel {
            assert!(!kernel.is_empty());
        }
    }

    #[test]
    fn mount_points_are_matched_on_path_boundaries() {
        let mountinfo = concat!(
            "22 1 8:2 / / rw,relatime - ext4 /dev/sda2 rw\n",
            "23 22 8:3 / /home rw,relatime - ext4 /dev/sda3 rw\n",
            "24 22 8:4 / /home2 rw,relatime - ext4 /dev/sda4 rw\n",
            "25 22 0:5 / /run/user/1000 rw,nosuid - tmpfs tmpfs rw\n",
        );

        assert_eq!(
            mount_point_from(mountinfo, Path::new("/var/lib/servora")).as_deref(),
            Some("/")
        );
        assert_eq!(
            mount_point_from(mountinfo, Path::new("/home/you/.local/share/servora")).as_deref(),
            Some("/home")
        );
        // `/home2` must not be picked for a path under /home.
        assert_eq!(
            mount_point_from(mountinfo, Path::new("/home2/you")).as_deref(),
            Some("/home2")
        );
        assert_eq!(
            mount_point_from(mountinfo, Path::new("/run/user/1000/servora")).as_deref(),
            Some("/run/user/1000")
        );
    }

    #[test]
    fn mount_points_are_unescaped() {
        let mountinfo = "40 22 0:50 / /media/My\\040Disk rw - ext4 /dev/sdb1 rw\n";
        assert_eq!(
            mount_point_from(mountinfo, Path::new("/media/My Disk/projects")).as_deref(),
            Some("/media/My Disk")
        );
    }

    #[test]
    fn a_missing_data_directory_still_reports_its_disk() {
        // A fresh profile has no data directory yet; the reading must still work.
        let resources = read(Path::new("/var/lib/servora/does-not-exist"));
        assert_eq!(resources.disk_path, "/var/lib/servora/does-not-exist");
        assert!(resources.disk_total_kb > 0);
        assert!(!resources.disk_mount.is_empty());
    }
}
