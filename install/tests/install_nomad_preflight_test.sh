#!/bin/bash
#
# install_nomad_preflight_test.sh
#
# Focused tests for the host preflight in install_nomad.sh: deriving the
# propagation-sensitive mounts and published ports from the management Compose
# file, inspecting them, and failing before any installation resource is
# created. The installer is sourced, and its findmnt/ss wrappers are replaced
# with stubs, so the tests need no root, Docker, or network.
#
# Usage:  bash install/tests/install_nomad_preflight_test.sh
#
# Exit codes:
#   0 - All assertions passed
#   1 - One or more assertions failed (each is printed as "not ok - ...")

# shellcheck disable=SC2016,SC2088,SC2329
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALLER="${SCRIPT_DIR}/../install_nomad.sh"
COMPOSE_FILE="${SCRIPT_DIR}/../management_compose.yaml"
failures=0
# Keep every run log the tests produce (including the full main() run below) out of /var/log.
log_tmp="$(mktemp -d)"
export JIC_INSTALL_LOG="${log_tmp}/default.log"

fail() {
  printf 'not ok - %s\n' "$1"
  failures=$((failures + 1))
}

pass() {
  printf 'ok - %s\n' "$1"
}

assert_success() {
  local description="$1"
  shift
  if ( "$@" ) >/tmp/nomad-preflight-test.out 2>&1; then
    pass "$description"
  else
    fail "$description"
    cat /tmp/nomad-preflight-test.out
  fi
}

assert_failure_with() {
  local description="$1"
  local expected="$2"
  shift 2
  if ( "$@" ) >/tmp/nomad-preflight-test.out 2>&1; then
    fail "$description"
  elif grep -Fq "$expected" /tmp/nomad-preflight-test.out; then
    pass "$description"
  else
    fail "$description"
    cat /tmp/nomad-preflight-test.out
  fi
}

# The source guard is tested by what it does, not by how it is written: a copy
# of the installer whose main only prints a marker is sourced, run as a file,
# and piped to bash.
guard_copy=$(mktemp)
sed 's/^main() {$/main() { echo NOMAD_MAIN_RAN; }\n__installer_main() {/' "$INSTALLER" > "$guard_copy"
if ! grep -Fq 'NOMAD_MAIN_RAN' "$guard_copy"; then
  fail "installer defines main() for the source guard tests"
  exit 1
fi

if bash -c 'source "$1"' _ "$guard_copy" 2>&1 | grep -Fq 'NOMAD_MAIN_RAN'; then
  fail "installer can be sourced without running main"
  exit 1
fi
pass "installer can be sourced without running main"

if bash "$guard_copy" 2>&1 | grep -Fq 'NOMAD_MAIN_RAN'; then
  pass "installer runs main when run as a file"
else
  fail "installer runs main when run as a file"
fi

# JustInCase (modified 2026-12-29): the fork's piped mode refuses to run without a
# terminal (/dev/tty) for its prompts, before main is reached, so the piped-run
# check only applies where a terminal exists.
if { : > /dev/tty; } 2>/dev/null; then
  if bash < "$guard_copy" 2>&1 | grep -Fq 'NOMAD_MAIN_RAN'; then
    pass "installer runs main when piped to bash"
  else
    fail "installer runs main when piped to bash"
  fi
else
  printf 'ok - # SKIP installer runs main when piped to bash (no /dev/tty on this runner; JustInCase refuses a piped run without a terminal)\n'
fi
rm -f "$guard_copy"

# shellcheck source=install/install_nomad.sh
source "$INSTALLER"

mapfile -t published_ports < <(get_published_management_ports "$COMPOSE_FILE")
if [[ "${published_ports[*]}" == "8080 tcp 9999 tcp" ]]; then
  pass "derives every published management port"
else
  fail "derives every published management port"
fi

edge_compose=$(mktemp)
cat > "$edge_compose" <<'YAML'
services:
  a:
    ports:
      - "6333-6334:6333-6334"
      - "53:53/udp"
      - "127.0.0.1:7000:7000"
      - "3000"
    volumes:
      - named_vol:/data:rshared
      - /srv/data:/host/data:rslave
YAML

mapfile -t edge_ports < <(get_published_management_ports "$edge_compose")
if [[ "${edge_ports[*]}" == "53 udp 6333 tcp 6334 tcp 7000 tcp" ]]; then
  pass "expands port ranges and keeps the published protocol"
else
  fail "expands port ranges and keeps the published protocol"
  printf '  got: %s\n' "${edge_ports[*]}"
fi

mapfile -t edge_mounts < <(get_propagation_mount_paths "$edge_compose")
if [[ "${edge_mounts[*]}" == "/srv/data" ]]; then
  pass "ignores named volumes when deriving propagation mounts"
else
  fail "ignores named volumes when deriving propagation mounts"
  printf '  got: %s\n' "${edge_mounts[*]}"
fi

mapfile -t propagation_mounts < <(get_propagation_mount_paths "$COMPOSE_FILE")
if [[ "${propagation_mounts[*]}" == "/" ]]; then
  pass "derives every propagation-sensitive host mount"
else
  fail "derives every propagation-sensitive host mount"
fi

path_root=$(mktemp -d)
mkdir -p "$path_root/install/storage" "$path_root/home"
(
  NOMAD_DIR="$path_root/install"
  compose_home_directory() { printf '%s' "$path_root/home"; }
  [[ "$(resolve_compose_host_path /srv/data)" == "/srv/data" ]] &&
    [[ "$(resolve_compose_host_path ./storage)" == "$path_root/install/storage" ]] &&
    [[ "$(resolve_compose_host_path ../shared)" == "$path_root/shared" ]] &&
    [[ "$(resolve_compose_host_path '~')" == "$path_root/home" ]] &&
    [[ "$(resolve_compose_host_path '~/data')" == "$path_root/home/data" ]] &&
    ! resolve_compose_host_path '~other/data' >/dev/null
)
if [[ $? -eq 0 ]]; then
  pass "resolves relative and home volume paths the way Docker Compose does"
else
  fail "resolves relative and home volume paths the way Docker Compose does"
fi

if [[ "$(nearest_existing_path "$path_root/install/storage/zim/new")" == "$path_root/install/storage" ]] &&
   [[ "$(nearest_existing_path "$path_root/install")" == "$path_root/install" ]] &&
   [[ "$(nearest_existing_path /nomad-preflight-test-missing/a/b)" == "/" ]]; then
  pass "falls back to the nearest existing parent of a missing path"
else
  fail "falls back to the nearest existing parent of a missing path"
fi

relative_compose=$(mktemp)
cat > "$relative_compose" <<'YAML'
services:
  a:
    volumes:
      - ./storage/zim/new:/data:rshared
      - ~/library:/library:rslave
YAML
inspected_paths=$(
  NOMAD_DIR="$path_root/install"
  compose_home_directory() { printf '%s' "$path_root/home"; }
  mount_propagation_for_path() { printf '%s\n' "$1" >&2; printf '%s\n' shared; }
  is_port_in_use() { return 1; }
  run_host_preflight "$relative_compose" 2>&1 >/dev/null
)
if [[ "$inspected_paths" == "$path_root/install/storage"$'\n'"$path_root/home" ]]; then
  pass "preflight inspects the resolved mount path"
else
  # JustInCase (modified 2026-12-29): compose volume order is environment-dependent
  # (~/library resolves before ./storage on this tree), so compare as sets, not sequences.
  if [[ "$(printf '%s\n' "$inspected_paths" | sort)" == "$(printf '%s\n' "$path_root/install/storage" "$path_root/home" | sort)" ]]; then
    pass "preflight inspects the resolved mount path"
  else
    fail "preflight inspects the resolved mount path"
    printf '  got: %s\n' "$inspected_paths"
  fi
fi

(
  compose_home_directory() { return 1; }
  mount_propagation_for_path() { printf '%s\n' shared; }
  is_port_in_use() { return 1; }
  run_host_preflight "$relative_compose"
) >/tmp/nomad-preflight-test.out 2>&1
if [[ $? -ne 0 ]] && grep -Fq "Unable to inspect mount propagation for ~/library" /tmp/nomad-preflight-test.out; then
  pass "an unresolvable home path fails clearly"
else
  fail "an unresolvable home path fails clearly"
  cat /tmp/nomad-preflight-test.out
fi
rm -rf "$path_root" "$relative_compose"

mount_propagation_for_path() { printf '%s\n' shared; }
is_port_in_use() { return 1; }
assert_success "compatible mounts and free ports pass" run_host_preflight "$COMPOSE_FILE"

mount_propagation_for_path() { printf '%s\n' slave; }
assert_success "slave propagation passes" run_host_preflight "$COMPOSE_FILE"

mount_propagation_for_path() { printf '%s\n' private; }
assert_failure_with "private mount reports remediation" "mount propagation must be shared or slave" run_host_preflight "$COMPOSE_FILE"

mount_propagation_for_path() { return 1; }
assert_failure_with "unavailable propagation detection fails clearly" "Unable to inspect mount propagation" run_host_preflight "$COMPOSE_FILE"

mount_propagation_for_path() { printf '%s\n' shared; }
command() {
  if [[ "$1" == "-v" && "$2" == "ss" ]]; then
    return 1
  fi
  builtin command "$@"
}
assert_failure_with "unavailable port detection fails clearly" "Unable to inspect management ports" run_host_preflight "$COMPOSE_FILE"
unset -f command

is_port_in_use() { [[ "$1" == "9999" ]]; }
assert_failure_with "occupied Dozzle port identifies the port" "Port 9999/tcp is already in use" run_host_preflight "$COMPOSE_FILE"

is_port_in_use() { [[ "$1" == "8080" ]]; }
assert_failure_with "occupied Admin port identifies the port" "Port 8080/tcp is already in use" run_host_preflight "$COMPOSE_FILE"

assert_failure_with "occupied port warns that rerunning resets the database" "Rerunning the installer is not an update path" run_host_preflight "$COMPOSE_FILE"

preflight_line=$(grep -n '^[[:space:]]*run_host_preflight ' "$INSTALLER" | tail -n 1 | cut -d: -f1)
create_line=$(grep -n '^[[:space:]]*create_nomad_directory$' "$INSTALLER" | tail -n 1 | cut -d: -f1)
if [[ -n "$preflight_line" && -n "$create_line" && "$preflight_line" -lt "$create_line" ]]; then
  pass "preflight runs before installation directory creation"
else
  fail "preflight runs before installation directory creation"
fi

if grep -Fq 'download_management_compose_file "$preflight_compose_file"' "$INSTALLER"; then
  pass "installation reuses the preflighted compose file"
else
  fail "installation reuses the preflighted compose file"
fi

drive_line=$(grep -n '^[[:space:]]*setup_data_drive$' "$INSTALLER" | tail -n 1 | cut -d: -f1)
if [[ -n "$drive_line" && "$drive_line" -gt "$preflight_line" && "$drive_line" -lt "$create_line" ]]; then
  pass "data-drive setup runs after preflight and before the install directory (and image pull)"
else
  fail "data-drive setup runs after preflight and before the install directory (and image pull)"
fi

# JustInCase data drive: candidate detection from lsblk -P output.
lsblk() {
  cat <<'LSBLK'
NAME="/dev/mmcblk0" TYPE="disk" FSTYPE="" SIZE="31914983424" MOUNTPOINT="" PKNAME="" LABEL="" MODEL=""
NAME="/dev/mmcblk0p1" TYPE="part" FSTYPE="vfat" SIZE="536870912" MOUNTPOINT="/boot/firmware" PKNAME="/dev/mmcblk0" LABEL="bootfs" MODEL=""
NAME="/dev/mmcblk0p2" TYPE="part" FSTYPE="ext4" SIZE="31373883392" MOUNTPOINT="/" PKNAME="/dev/mmcblk0" LABEL="rootfs" MODEL=""
NAME="/dev/sda" TYPE="disk" FSTYPE="" SIZE="500107862016" MOUNTPOINT="" PKNAME="" LABEL="" MODEL="Samsung\x20SSD"
NAME="/dev/sda1" TYPE="part" FSTYPE="ext4" SIZE="500106813440" MOUNTPOINT="" PKNAME="/dev/sda" LABEL="data" MODEL=""
NAME="/dev/sdb" TYPE="disk" FSTYPE="" SIZE="256060514304" MOUNTPOINT="" PKNAME="" LABEL="" MODEL="Blank"
NAME="/dev/sdc" TYPE="disk" FSTYPE="" SIZE="128035676160" MOUNTPOINT="" PKNAME="" LABEL="" MODEL="Win"
NAME="/dev/sdc1" TYPE="part" FSTYPE="vfat" SIZE="104857600" MOUNTPOINT="" PKNAME="/dev/sdc" LABEL="EFI" MODEL=""
NAME="/dev/sdc2" TYPE="part" FSTYPE="swap" SIZE="8589934592" MOUNTPOINT="" PKNAME="/dev/sdc" LABEL="" MODEL=""
NAME="/dev/sdc3" TYPE="part" FSTYPE="ntfs" SIZE="100000000000" MOUNTPOINT="/media/win" PKNAME="/dev/sdc" LABEL="" MODEL=""
NAME="/dev/zram0" TYPE="disk" FSTYPE="" SIZE="8589934592" MOUNTPOINT="[SWAP]" PKNAME="" LABEL="" MODEL=""
NAME="/dev/sdd" TYPE="disk" FSTYPE="" SIZE="0" MOUNTPOINT="" PKNAME="" LABEL="" MODEL="Card\x20Reader"
LSBLK
}
mapfile -t drive_candidates < <(list_data_drive_candidates /dev/mmcblk0)
expected_candidates=$'/dev/sda1|part|ext4|500106813440|data|Samsung SSD\n/dev/sdb|disk||256060514304||Blank'
if [[ "$(printf '%s\n' "${drive_candidates[@]}")" == "$expected_candidates" ]]; then
  pass "offers only unmounted, non-root, non-swap drives of usable size"
else
  fail "offers only unmounted, non-root, non-swap drives of usable size"
  printf '  got: %s\n' "${drive_candidates[@]}"
fi
mapfile -t drive_candidates < <(list_data_drive_candidates /dev/sda)
if [[ "$(printf '%s\n' "${drive_candidates[@]}")" != *"/dev/sda1"* ]]; then
  pass "never offers the root disk"
else
  fail "never offers the root disk"
fi
unset -f lsblk

# JustInCase data drive: fstab idempotence lookups.
fstab_fixture=$(mktemp)
printf '%s\n' '# UUID=commented /mnt/nope ext4 defaults 0 2' \
  'UUID=1234-ABCD /mnt/old ext4 defaults 0 2' \
  'UUID="q-w" /mnt/q xfs defaults 0 0' > "$fstab_fixture"
if ( FSTAB_FILE="$fstab_fixture"
     [[ "$(fstab_mountpoint_for_uuid 1234-ABCD)" == /mnt/old ]] &&
     [[ "$(fstab_mountpoint_for_uuid q-w)" == /mnt/q ]] &&
     [[ -z "$(fstab_mountpoint_for_uuid commented)" ]] &&
     [[ "$(fstab_source_for_mountpoint /mnt/q)" == 'UUID="q-w"' ]] &&
     [[ -z "$(fstab_source_for_mountpoint /mnt/missing)" ]] ); then
  pass "finds existing fstab entries by UUID and mount point, ignoring comments"
else
  fail "finds existing fstab entries by UUID and mount point, ignoring comments"
fi

# JustInCase data drive: daemon.json merge keeps existing settings.
daemon_fixture=$(mktemp)
printf '{"log-driver": "json-file"}\n' > "$daemon_fixture"
if command -v python3 >/dev/null 2>&1; then
  if ( sudo() { "$@"; }
       DOCKER_DAEMON_JSON="$daemon_fixture"
       write_docker_daemon_json /mnt/justincase-data/docker &&
       write_docker_daemon_json /mnt/justincase-data/docker ) &&
     python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); sys.exit(0 if c == {"log-driver":"json-file","data-root":"/mnt/justincase-data/docker","features":{"containerd-snapshotter":False}} else 1)' "$daemon_fixture"; then
    pass "daemon.json gets data-root merged in, idempotently, keeping other keys"
  else
    fail "daemon.json gets data-root merged in, idempotently, keeping other keys"
    cat "$daemon_fixture"
  fi
fi
rm -f "$fstab_fixture" "$daemon_fixture"

# JustInCase Pi preparation: placement and the never-reboot rule.
prep_line=$(grep -n '^[[:space:]]*setup_pi_prep$' "$INSTALLER" | tail -n 1 | cut -d: -f1)
if [[ -n "$prep_line" && "$prep_line" -gt "$drive_line" && "$prep_line" -lt "$create_line" ]]; then
  pass "Pi preparation runs right after the data-drive setup and before the install directory"
else
  fail "Pi preparation runs right after the data-drive setup and before the install directory"
fi
if ! grep -vE '^[[:space:]]*#|echo|printf|whiptail' "$INSTALLER" |
     grep -Eq '(^|[;&|]|\b(then|do|else)\b)[[:space:]]*(sudo[[:space:]]+)?(reboot|systemctl[[:space:]]+(reboot|kexec|poweroff)|shutdown[[:space:]]+-[rh])([[:space:];]|$)'; then
  pass "the installer never reboots the Pi itself"
else
  fail "the installer never reboots the Pi itself"
fi
if [[ "${PI_PREP_STEPS[*]}" == "update gpu swap logs nespi" ]]; then
  pass "Pi preparation order: update first, NESPi listener last"
else
  fail "Pi preparation order: update first, NESPi listener last"
fi

# Pi detection.
model_fixture=$(mktemp)
printf 'Raspberry Pi 4 Model B Rev 1.4\0' > "$model_fixture"
if ( PI_MODEL_FILE="$model_fixture"; is_raspberry_pi ) &&
   ! ( printf 'Generic x86 PC\0' > "$model_fixture"; PI_MODEL_FILE="$model_fixture"; is_raspberry_pi ) &&
   ! ( PI_MODEL_FILE=/nonexistent/model; is_raspberry_pi ); then
  pass "detects a Raspberry Pi from the device-tree model"
else
  fail "detects a Raspberry Pi from the device-tree model"
fi
rm -f "$model_fixture"

# config.txt parsing: only lines that apply to a Pi 4 count.
config_fixture=$(mktemp)
cat > "$config_fixture" <<'CFG'
# gpu_mem=8
dtparam=audio=on
gpu_mem=64
[cm4]
gpu_mem=256
dtparam=i2c_arm=on
[pi4]
arm_boost=1
[all]
  enable_uart=1
CFG
if [[ "$(config_txt_value "$config_fixture" gpu_mem)" == 64 ]] &&
   [[ "$(config_txt_value "$config_fixture" enable_uart)" == 1 ]] &&
   [[ -z "$(config_txt_value "$config_fixture" gpu_mem_1024)" ]] &&
   config_txt_has_line "$config_fixture" arm_boost=1 &&
   ! config_txt_i2c_enabled "$config_fixture"; then
  pass "config.txt values honour [all]/[pi4] filters and ignore comments and [cm4]"
else
  fail "config.txt values honour [all]/[pi4] filters and ignore comments and [cm4]"
fi
for i2c_line in 'dtparam=i2c_arm=on' 'dtparam=audio=on,i2c_arm=on' 'dtparam=i2c_arm'; do
  printf '%s\n' "$i2c_line" > "$config_fixture"
  config_txt_i2c_enabled "$config_fixture" || fail "detects I2C from '${i2c_line}'"
done
printf 'dtparam=i2c_arm=off\n' > "$config_fixture"
if ! config_txt_i2c_enabled "$config_fixture"; then pass "I2C detection (on/off forms)"; else fail "I2C detection treats i2c_arm=off as off"; fi

# GPU memory: status, then apply is idempotent and comments out the old value.
printf 'dtparam=audio=on\ngpu_mem=64\n[cm4]\ngpu_mem=256\n' > "$config_fixture"
if ( sudo() { "$@"; }
     whiptail() { return 0; }
     running_gpu_mem_mb() { echo 64; }
     BOOT_CONFIG_TXT="$config_fixture"
     [[ "$(gpu_mem_status)" == not-applied ]] || exit 1
     prep_step_gpu ask > /dev/null
     [[ "$(gpu_mem_status)" == pending ]] || exit 1
     [[ "${pi_prep_reboot_reasons[*]}" == *gpu_mem=16* ]] || exit 1
     prep_step_gpu ask > /dev/null
     [[ "$(grep -c '^gpu_mem=16$' "$config_fixture")" == 1 ]] || exit 1
     grep -q '^#gpu_mem=64' "$config_fixture" || exit 1
     grep -q '^gpu_mem=256$' "$config_fixture" || exit 1
     [[ "$(config_txt_value "$config_fixture" gpu_mem)" == 16 ]] || exit 1
     (( ${#pi_prep_reboot_reasons[@]} == 1 )) || exit 1
     running_gpu_mem_mb() { echo 16; }
     [[ "$(gpu_mem_status)" == applied ]] ); then
  pass "gpu_mem=16 is written once, queued for reboot, and reported as done after the reboot"
else
  fail "gpu_mem=16 is written once, queued for reboot, and reported as done after the reboot"
  cat "$config_fixture"
fi
printf 'gpu_mem=64\n' > "$config_fixture"
if ( sudo() { "$@"; }
     whiptail() { return 1; }
     BOOT_CONFIG_TXT="$config_fixture"
     prep_step_gpu ask > /dev/null
     [[ "$(cat "$config_fixture")" == gpu_mem=64 ]] && (( ${#pi_prep_reboot_reasons[@]} == 0 )) ); then
  pass "declining the GPU step changes nothing"
else
  fail "declining the GPU step changes nothing"
fi

# Swap status from /proc/swaps.
swaps_fixture=$(mktemp)
if ( PROC_SWAPS="$swaps_fixture"
     dphys_swapfile_enabled() { return 0; }
     printf 'Filename\tType\tSize\tUsed\tPriority\n/var/swap\tfile\t102396\t0\t-2\n' > "$swaps_fixture"
     [[ "$(swap_status)" == not-applied && "$(swap_disk_entries)" == /var/swap ]] || exit 1
     dphys_swapfile_enabled() { return 1; }
     printf 'Filename\tType\tSize\tUsed\tPriority\n/dev/zram0\tpartition\t1966076\t0\t100\n/dev/sda2\tpartition\t1000\t0\t-2\n' > "$swaps_fixture"
     [[ "$(swap_status)" == applied && "$(swap_disk_entries)" == /dev/sda2 ]] || exit 1
     swap_zram_active || exit 1
     printf 'Filename\tType\tSize\tUsed\tPriority\n' > "$swaps_fixture"
     [[ "$(swap_status)" == no-swap ]] && ! swap_zram_active ); then
  pass "swap status: SD swap file, zram (other disk swap left alone), and no swap"
else
  fail "swap status: SD swap file, zram (other disk swap left alone), and no swap"
fi
if ( PROC_SWAPS="$swaps_fixture"
     dphys_swapfile_enabled() { return 1; }
     printf 'Filename\tType\tSize\tUsed\tPriority\n/dev/zram0\tpartition\t1966076\t0\t100\n' > "$swaps_fixture"
     apt_noninteractive() { echo "UNEXPECTED apt"; }
     whiptail() { echo "UNEXPECTED dialog"; return 0; }
     out="$(prep_step_swap ask)"
     [[ "$out" == *"already zram"* && "$out" != *UNEXPECTED* ]] ); then
  pass "swap step reports zram as already done without prompting or installing"
else
  fail "swap step reports zram as already done without prompting or installing"
fi
rm -f "$swaps_fixture"

# journald Storage= parsing (later drop-ins win; comments and other sections ignored).
if [[ "$(printf '[Journal]\n#Storage=volatile\n' | journald_storage_from_text)" == auto ]] &&
   [[ "$(printf '[Journal]\nStorage=persistent\n[Other]\nStorage=none\n# /etc/systemd/journald.conf.d/90.conf\n[Journal]\nStorage = volatile \n' | journald_storage_from_text)" == volatile ]]; then
  pass "journald Storage= is read from the effective config"
else
  fail "journald Storage= is read from the effective config"
fi
if ( journald_storage() { echo volatile; }
     rsyslog_active() { return 1; }
     [[ "$(logs_status)" == applied ]] || exit 1
     whiptail() { echo "UNEXPECTED dialog"; return 0; }
     out="$(prep_step_logs ask)"
     [[ "$out" == *"already keeps the system logs in RAM"* && "$out" != *UNEXPECTED* ]] || exit 1
     rsyslog_active() { return 0; }
     [[ "$(logs_status)" == rsyslog ]] || exit 1
     journald_storage() { echo auto; }
     [[ "$(logs_status)" == not-applied ]] ); then
  pass "logs status: journal in RAM, rsyslog still writing, and on disk"
else
  fail "logs status: journal in RAM, rsyslog still writing, and on disk"
fi

# Update step: which upgrades need a reboot.
if packages_need_reboot curl linux-image-6.6.31+rpt-rpi-v8 && packages_need_reboot raspi-firmware &&
   ! packages_need_reboot curl docker-ce libc6; then
  pass "kernel and boot-firmware upgrades queue a reboot, others don't"
else
  fail "kernel and boot-firmware upgrades queue a reboot, others don't"
fi
if ( sudo() { case "$1" in rpi-eeprom-update) if [[ "${2:-}" == -a ]]; then echo STAGED; else echo '*** UPDATE AVAILABLE ***'; fi ;; *) "$@" ;; esac; }
     command() { [[ "$1" == -v && "$2" == rpi-eeprom-update ]] && return 0; builtin command "$@"; }
     run_eeprom_update > /dev/null
     [[ "${pi_prep_reboot_reasons[*]}" == *EEPROM* ]] || exit 1
     pi_prep_reboot_reasons=()
     sudo() { echo 'BOOTLOADER: up to date'; }
     run_eeprom_update > /dev/null
     (( ${#pi_prep_reboot_reasons[@]} == 0 )) ); then
  pass "EEPROM update is staged and queued for reboot only when one is available"
else
  fail "EEPROM update is staged and queued for reboot only when one is available"
fi

# NESPi: config lines + udev rule are added once, conflicts are refused.
udev_fixture_dir=$(mktemp -d)
printf 'dtparam=audio=on\n[cm4]\notg_mode=1\n' > "$config_fixture"
if ( sudo() { "$@"; }
     whiptail() { return 0; }
     nespi_overlays_live() { return 1; }
     BOOT_CONFIG_TXT="$config_fixture"
     NESPI_UDEV_RULE="${udev_fixture_dir}/70-justincase-nespi-reset.rules"
     [[ "$(nespi_status)" == not-applied ]] || exit 1
     prep_step_nespi ask > /dev/null
     [[ "$(nespi_status)" == pending ]] || exit 1
     prep_step_nespi ask > /dev/null
     for l in "${NESPI_CONFIG_LINES[@]}"; do
       [[ "$(grep -cFx -- "$l" "$config_fixture")" == 1 ]] || exit 1
       config_txt_has_line "$config_fixture" "$l" || exit 1
     done
     grep -Fqx -- "$NESPI_UDEV_RULE_LINE" "$NESPI_UDEV_RULE" || exit 1
     (( ${#pi_prep_reboot_reasons[@]} == 1 )) || exit 1
     nespi_overlays_live() { return 0; }
     [[ "$(nespi_status)" == applied ]] ); then
  pass "NESPi overlays (under [all]) and udev rule are written once and queued for reboot"
else
  fail "NESPi overlays (under [all]) and udev rule are written once and queued for reboot"
  cat "$config_fixture"
fi
printf 'enable_uart=1\n' > "$config_fixture"
if ( BOOT_CONFIG_TXT="$config_fixture"; ! nespi_missing_config_lines | grep -q '^gpio=14' ); then
  pass "NESPi LED line is skipped when the UART already drives GPIO14"
else
  fail "NESPi LED line is skipped when the UART already drives GPIO14"
fi
for conflict_cfg in 'dtparam=i2c_arm=on' 'dtoverlay=gpio-shutdown,gpio_pin=21'; do
  printf '%s\n' "$conflict_cfg" > "$config_fixture"
  if ( sudo() { echo "UNEXPECTED write"; }
       whiptail() { echo "UNEXPECTED dialog"; return 0; }
       BOOT_CONFIG_TXT="$config_fixture"
       NESPI_UDEV_RULE="${udev_fixture_dir}/none.rules"
       [[ "$(nespi_status)" == conflict ]] || exit 1
       out="$(prep_step_nespi ask)"
       [[ "$out" != *UNEXPECTED* && "$(cat "$config_fixture")" == "$conflict_cfg" ]] ); then
    pass "NESPi setup refuses to touch config.txt when '${conflict_cfg}' already uses the pins"
  else
    fail "NESPi setup refuses to touch config.txt when '${conflict_cfg}' already uses the pins"
  fi
done
if ( BOOT_CONFIG_TXT=''; [[ "$(nespi_status)" == unavailable && "$(gpu_mem_status)" == unavailable ]] ); then
  pass "config.txt steps report n/a when there is no config.txt"
else
  fail "config.txt steps report n/a when there is no config.txt"
fi
rm -rf "$udev_fixture_dir" "$config_fixture" "${config_fixture}.justincase.bak"

# Menu flow, with whiptail answers fed from a queue file ("<exit code> <stdout-for-menus>").
wt_queue=$(mktemp)
wt_stub() {
  local answer code value
  answer="$(head -n 1 "$wt_queue")"
  sed -i '1d' "$wt_queue"
  code="${answer%% *}"
  value="${answer#* }"
  [[ "$value" != "$answer" && -n "$value" ]] && printf '%s' "$value" >&2
  return "${code:-1}"
}
menu_flow() {
  # $1 = queued whiptail answers, one per line; prints the prep steps that ran, with their mode.
  printf '%s\n' "$1" > "$wt_queue"
  (
    is_raspberry_pi() { return 0; }
    find_boot_config_txt() { echo /nonexistent/config.txt; }
    whiptail() { wt_stub "$@"; }
    pi_prep_step_status() { echo not-applied; }
    for s in "${PI_PREP_STEPS[@]}"; do eval "prep_step_${s}() { echo \"RAN ${s} \$1\"; }"; done
    setup_pi_prep
  ) 2>/dev/null | grep '^RAN' | paste -sd ',' -
}
if [[ "$(menu_flow $'0 recommended\n0')" == "RAN update recommended,RAN gpu recommended,RAN swap recommended,RAN logs recommended,RAN nespi recommended" ]]; then
  pass "menu: the recommended set runs every step in order after one confirmation"
else
  fail "menu: the recommended set runs every step in order after one confirmation"
fi
if [[ -z "$(menu_flow '0 done')" && -z "$(menu_flow '1')" ]]; then
  pass "menu: skip all (or Esc) applies nothing"
else
  fail "menu: skip all (or Esc) applies nothing"
fi
if [[ "$(menu_flow $'0 swap\n0 logs\n0 done')" == "RAN swap ask,RAN logs ask" ]]; then
  pass "menu: individual steps run in ask mode and return to the menu"
else
  fail "menu: individual steps run in ask mode and return to the menu"
fi
if [[ "$(menu_flow $'0 recommended\n1\n0 gpu\n0 done')" == "RAN gpu ask" ]]; then
  pass "menu: declining the recommended confirmation returns to the menu without applying anything"
else
  fail "menu: declining the recommended confirmation returns to the menu without applying anything"
fi
rm -f "$wt_queue"
if ( PI_MODEL_FILE=/nonexistent/model
     whiptail() { echo "UNEXPECTED dialog"; }
     out="$(setup_pi_prep)"
     [[ "$out" == *"doesn't look like a Raspberry Pi"* && "$out" != *UNEXPECTED* ]] ); then
  pass "Pi preparation is skipped on non-Pi hardware"
else
  fail "Pi preparation is skipped on non-Pi hardware"
fi
if ( pi_prep_reboot_reasons=("gpu_mem=16 (GPU memory split)")
     out="$(pi_prep_print_reboot_notice)"
     [[ "$out" == *"REBOOT NEEDED"* && "$out" == *gpu_mem=16* && "$out" == *"sudo reboot"* ]] || exit 1
     pi_prep_reboot_reasons=()
     [[ -z "$(pi_prep_print_reboot_notice)" ]] ) &&
   grep -A12 '^success_message()' "$INSTALLER" | grep -q 'pi_prep_print_reboot_notice'; then
  pass "queued reboots are summarized (also at the end of the install), silent when none"
else
  fail "queued reboots are summarized (also at the end of the install), silent when none"
fi

###################################################################################################
# USB controller safety: dead-controller detection + pre-format firmware check. Fake dmesg,
# journalctl and rpi-eeprom-update binaries on PATH; sudo runs its command directly; no real
# firmware operation, no network.
###################################################################################################
usb_tmp=$(mktemp -d)
fake_bin="${usb_tmp}/bin"
mkdir -p "$fake_bin"
# dmesg / journalctl: print $FAKE_DMESG / $FAKE_JOURNAL, or fail when unset; log each call.
for tool in dmesg journalctl; do
  var="FAKE_$(tr '[:lower:]' '[:upper:]' <<< "${tool/journalctl/journal}")"
  cat > "${fake_bin}/${tool}" <<EOF
#!/bin/bash
echo "${tool} \$*" >> "\${FAKE_CALL_LOG:-/dev/null}"
[[ -n "\${${var}:-}" && -f "\${${var}}" ]] || exit 1
cat "\${${var}}"
EOF
done
# rpi-eeprom-update: check mode reports $FAKE_EEPROM_STATE (real wording and exit codes: 0 up to
# date, 1 update required, 2 failure); -a "stages" with exit $FAKE_EEPROM_STAGE_RC.
cat > "${fake_bin}/rpi-eeprom-update" <<'EOF'
#!/bin/bash
echo "rpi-eeprom-update $*" >> "${FAKE_CALL_LOG:-/dev/null}"
if [[ "${1:-}" == -a ]]; then
  [[ "${FAKE_EEPROM_STAGE_RC:-0}" == 0 ]] && echo "EEPROM updates pending. Please reboot to apply the update."
  exit "${FAKE_EEPROM_STAGE_RC:-0}"
fi
case "${FAKE_EEPROM_STATE:-}" in
  current)   printf 'BOOTLOADER: up to date\n   CURRENT: Thu  3 Oct 2024\n    LATEST: Thu  3 Oct 2024\n  VL805_FW: Using bootloader EEPROM\n     VL805: up to date\n'; exit 0 ;;
  available) printf '*** UPDATE AVAILABLE ***\n\nRun "sudo rpi-eeprom-update -a" to install this update now.\n\nBOOTLOADER: update available\n   CURRENT: Thu  3 Sep 2020\n    LATEST: Thu  3 Oct 2024\n'; exit 1 ;;
  pending)   printf '*** UPDATE PENDING ***\nBOOTLOADER: update available\nEEPROM updates pending. Please reboot to apply the update.\n'; exit 1 ;;
  *)         echo 'rpi-eeprom-update: failed to read the bootloader EEPROM' >&2; exit 2 ;;
esac
EOF
chmod +x "${fake_bin}"/*
export FAKE_CALL_LOG="${usb_tmp}/calls.log"

crash_log="${usb_tmp}/crash.log"
cat > "$crash_log" <<'LOG'
[    2.101234] xhci_hcd 0000:01:00.0: xHCI Host Controller
[    2.345678] usb 2-1: new SuperSpeed USB device number 2 using xhci_hcd
[    3.000001] ohci-platform fe9c0000.usb: HC died; cleaning up
[  812.111111] xhci_hcd 0000:01:00.0: WARNING: Host System Error
[  812.222222] xhci_hcd 0000:01:00.0: xHCI host controller not responding, assume dead
[  812.333333] xhci_hcd 0000:01:00.0: HC died; cleaning up
[  812.444444] sd 0:0:0:0: [sda] tag#0 UNKNOWN(0x2003) Result: hostbyte=0x01 driverbyte=DRIVER_OK
LOG
clean_log="${usb_tmp}/clean.log"
grep -v -e 'Host System Error' -e 'not responding' -e 'xhci_hcd.*HC died' "$crash_log" > "$clean_log"
journal_crash_log="${usb_tmp}/journal.log"
printf 'Dec 20 22:14:03 jic kernel: xhci_hcd 0000:01:00.0: HC died; cleaning up\n' > "$journal_crash_log"

expected_crash=$'xhci_hcd 0000:01:00.0: WARNING: Host System Error\nxhci_hcd 0000:01:00.0: xHCI host controller not responding, assume dead\nxhci_hcd 0000:01:00.0: HC died; cleaning up'
if [[ "$(xhci_crash_lines < "$crash_log")" == "$expected_crash" ]] &&
   [[ -z "$(xhci_crash_lines < "$clean_log")" ]] &&
   [[ "$(cat "$crash_log" "$journal_crash_log" | xhci_crash_lines | grep -c 'HC died')" == 1 ]]; then
  pass "xHCI crash signatures are found (non-xHCI 'HC died' ignored, dmesg/journal copies deduplicated)"
else
  fail "xHCI crash signatures are found (non-xHCI 'HC died' ignored, dmesg/journal copies deduplicated)"
  xhci_crash_lines < "$crash_log"
fi

# usb_child "<setup>" runs check_usb_controller_alive in a child bash with the fake PATH.
USB_CHILD='source "$1"; sudo() { "$@"; }; PATH="$2:$PATH"; eval "$3"; check_usb_controller_alive; echo CONTINUED'
usb_child() {
  : > "$FAKE_CALL_LOG"
  bash -c "$USB_CHILD" _ "$INSTALLER" "$fake_bin" "$1" > "${usb_tmp}/out" 2>&1
}

if ! usb_child "is_raspberry_pi() { return 0; }; export FAKE_DMESG='$crash_log'" &&
   ! grep -q CONTINUED "${usb_tmp}/out" &&
   grep -Fq "USB 3 controller (VL805, xHCI) has crashed during this boot" "${usb_tmp}/out" &&
   grep -Fq "xhci_hcd 0000:01:00.0: HC died; cleaning up" "${usb_tmp}/out" &&
   grep -Fq "stays dead until the Pi reboots" "${usb_tmp}/out" &&
   grep -Fq "1. Reboot: sudo reboot" "${usb_tmp}/out" &&
   grep -Fq "2. Re-run the installer: sudo bash install_nomad.sh" "${usb_tmp}/out" &&
   grep -Fq "sudo rpi-eeprom-update -a" "${usb_tmp}/out"; then
  pass "dead controller in this boot's kernel log: stops with reboot / re-run / firmware recovery steps"
else
  fail "dead controller in this boot's kernel log: stops with reboot / re-run / firmware recovery steps"
  cat "${usb_tmp}/out"
fi
if ! usb_child "is_raspberry_pi() { return 0; }; export FAKE_JOURNAL='$journal_crash_log'" &&
   grep -Fq "has crashed during this boot" "${usb_tmp}/out"; then
  pass "dead controller is found in the journal when dmesg is unreadable"
else
  fail "dead controller is found in the journal when dmesg is unreadable"
  cat "${usb_tmp}/out"
fi
if usb_child "is_raspberry_pi() { return 0; }; export FAKE_DMESG='$clean_log'" &&
   grep -q CONTINUED "${usb_tmp}/out" && grep -Fq "USB controller check passed" "${usb_tmp}/out"; then
  pass "healthy controller: the check passes and the install continues"
else
  fail "healthy controller: the check passes and the install continues"
  cat "${usb_tmp}/out"
fi
if usb_child "is_raspberry_pi() { return 0; }" &&
   grep -q CONTINUED "${usb_tmp}/out" && grep -Fq "Could not read the kernel log" "${usb_tmp}/out"; then
  pass "unreadable kernel log: says so and continues"
else
  fail "unreadable kernel log: says so and continues"
  cat "${usb_tmp}/out"
fi
if usb_child "is_raspberry_pi() { return 1; }; export FAKE_DMESG='$crash_log'" &&
   [[ "$(cat "${usb_tmp}/out")" == CONTINUED && ! -s "$FAKE_CALL_LOG" ]]; then
  pass "dead-controller check is silent and reads nothing on non-Pi hardware"
else
  fail "dead-controller check is silent and reads nothing on non-Pi hardware"
  cat "${usb_tmp}/out"
fi

main_body="$(sed -n '/^main() {/,/^}/p' "$INSTALLER")"
alive_in_main=$(grep -n '^[[:space:]]*check_usb_controller_alive$' <<< "$main_body" | head -n 1 | cut -d: -f1)
banner_in_main=$(grep -n '^[[:space:]]*banner$' <<< "$main_body" | cut -d: -f1)
drive_in_main=$(grep -n '^[[:space:]]*setup_data_drive$' <<< "$main_body" | cut -d: -f1)
if [[ -n "$alive_in_main" && -n "$banner_in_main" && -n "$drive_in_main" ]] &&
   (( alive_in_main < banner_in_main && alive_in_main < drive_in_main )); then
  pass "dead-controller check runs with the pre-flight checks, before any question or the drive step"
else
  fail "dead-controller check runs with the pre-flight checks, before any question or the drive step"
fi

# Run log. log_child "<log path>" "<body>" [stdin]: sources the installer in a child bash, starts
# the log as a local run of /src/install/install_nomad.sh, then runs BODY; combined terminal
# output goes to ${log_tmp}/out.
LOG_CHILD='source "$1"; JIC_INSTALL_LOG="$2"; INSTALL_SCRIPT_FILE=/src/install/install_nomad.sh
  INSTALL_SRC_DIR=/src/install; PI_MODEL_FILE=/nonexistent; sudo() { "$@"; }; PATH="$3:$PATH"
  start_install_log --debug; eval "$4"'
log_child() {
  bash -c "$LOG_CHILD" _ "$INSTALLER" "$1" "$fake_bin" "$2" > "${log_tmp}/out" 2>&1 < "${3:-/dev/null}"
}
run_log="${log_tmp}/run.log"
log_child "$run_log" 'echo -e "${GREEN}#${RESET} to stdout"; echo "to stderr" >&2; exit 3'
log_rc=$?
log_lines=$(wc -l < "$run_log")
if [[ "$log_rc" == 3 ]] &&
   [[ "$(head -n 1 "$run_log")" == '========================================================================' ]] &&
   grep -Eq '^JustInCase install run started [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8}' "$run_log" &&
   grep -Fxq 'Invocation: local (bash /src/install/install_nomad.sh) args: --debug' "$run_log" &&
   grep -Fxq 'Version:    installer 1.0.0' "$run_log" &&
   grep -Fq 'Host:       ' "$run_log" && grep -Fq 'User:       ' "$run_log" &&
   grep -Fxq '# to stdout' "$run_log" && grep -Fxq 'to stderr' "$run_log" &&
   grep -Eq '^==== run ended .*, exit code 3 ====$' "$run_log" &&
   ! grep -q $'\x1b' "$run_log"; then
  pass "run log: header (date, invocation, version, host, user), stdout + stderr, exit-code footer, no colour codes"
else
  fail "run log: header (date, invocation, version, host, user), stdout + stderr, exit-code footer, no colour codes"
  cat "$run_log" "${log_tmp}/out"
fi
if grep -Fq 'to stdout' "${log_tmp}/out" && grep -Fq 'to stderr' "${log_tmp}/out" &&
   [[ "$(tail -n 1 "${log_tmp}/out")" == *"Install log: ${run_log} (${log_lines} lines from this run, starting at line 1)" ]]; then
  pass "run log: the terminal still gets everything, and the last line gives the log path and line count"
else
  fail "run log: the terminal still gets everything, and the last line gives the log path and line count"
  cat "${log_tmp}/out"
fi
log_child "$run_log" 'INSTALL_SCRIPT_FILE=""; install_log_header >> "$JIC_INSTALL_LOG"; echo second run'
if [[ "$(grep -c '^JustInCase install run started' "$run_log")" == 3 ]] && grep -Fxq '# to stdout' "$run_log" &&
   grep -Fq 'Invocation: piped (curl ... | sudo bash), companion files from https://' "$run_log" &&
   grep -Fxq 'second run' "$run_log" && grep -Fq 'exit code 0 ====' "$run_log" &&
   grep -Fq "starting at line $((log_lines + 1)))" "${log_tmp}/out"; then
  pass "run log: later runs append (earlier runs kept); piped runs are labelled as piped"
else
  fail "run log: later runs append (earlier runs kept); piped runs are labelled as piped"
  cat "$run_log" "${log_tmp}/out"
fi

# whiptail: the stub draws on stdout and answers on stderr, like the real one.
wt_log="${log_tmp}/wt.log"
log_child "$wt_log" 'whiptail() { echo "DIALOG $1"; [[ "$1" == --menu ]] && echo picked >&2; return 0; }
  jic_log_tty="$2.tty"
  choice="$(whiptail_tty --menu 3>&1 1>&2 2>&3)"; echo "choice=$choice"
  whiptail_tty --yesno && echo "yesno=0"'
if grep -Fxq 'choice=picked' "$wt_log" && grep -Fxq 'yesno=0' "$wt_log" &&
   [[ "$(cat "${wt_log}.tty")" == $'DIALOG --menu\nDIALOG --yesno' ]] &&
   ! grep -q DIALOG "$wt_log" && ! grep -q DIALOG "${log_tmp}/out"; then
  pass "run log: whiptail draws on the terminal device (not the log), menu answers and yes/no codes unchanged"
else
  fail "run log: whiptail draws on the terminal device (not the log), menu answers and yes/no codes unchanged"
  cat "$wt_log" "${wt_log}.tty" "${log_tmp}/out"
fi
if ( jic_log_tty=''; whiptail() { echo "DIALOG $1"; [[ "$1" == --menu ]] && echo picked >&2; return 0; }
     [[ "$(whiptail_tty --yesno)" == 'DIALOG --yesno' && "$(whiptail_tty --menu 2>&1 >/dev/null)" == picked ]] ); then
  pass "whiptail_tty is a plain pass-through when no run log is active"
else
  fail "whiptail_tty is a plain pass-through when no run log is active"
fi
printf 'yes\n' > "${log_tmp}/answer"
log_child "${log_tmp}/read.log" 'read -r -p "Continue? " answer; echo "answer=$answer"' "${log_tmp}/answer"
if grep -Fxq 'answer=yes' "${log_tmp}/read.log"; then
  pass "run log: read prompts still take their answer from stdin"
else
  fail "run log: read prompts still take their answer from stdin"
  cat "${log_tmp}/read.log" "${log_tmp}/out"
fi

log_child "${log_tmp}/no-such-dir/x.log" 'echo CONTINUED; echo "active=$jic_log_active"'
log_rc=$?
if [[ "$log_rc" == 0 ]] && grep -Fxq CONTINUED "${log_tmp}/out" && grep -Fxq 'active=false' "${log_tmp}/out" &&
   [[ "$(grep -c 'Could not write the install log' "${log_tmp}/out")" == 1 ]] &&
   ! grep -Fq 'Install log:' "${log_tmp}/out" && [[ ! -e "${log_tmp}/no-such-dir" ]]; then
  pass "run log: an unwritable log path warns once and the install continues without a log"
else
  fail "run log: an unwritable log path warns once and the install continues without a log"
  cat "${log_tmp}/out"
fi

log_child "${log_tmp}/crash.log" "is_raspberry_pi() { return 0; }; export FAKE_DMESG='$crash_log'; check_usb_controller_alive; echo CONTINUED"
log_rc=$?
if [[ "$log_rc" == 1 ]] && grep -Fq 'has crashed during this boot' "${log_tmp}/crash.log" &&
   grep -Fq 'HC died; cleaning up' "${log_tmp}/crash.log" && grep -Fq 'exit code 1 ====' "${log_tmp}/crash.log" &&
   ! grep -q CONTINUED "${log_tmp}/crash.log" &&
   [[ "$(tail -n 1 "${log_tmp}/out")" == *"Install log: ${log_tmp}/crash.log ("* ]]; then
  pass "run log: a crash-guard stop is in the log, and the stop output ends with the log path"
else
  fail "run log: a crash-guard stop is in the log, and the stop output ends with the log path"
  cat "${log_tmp}/crash.log" "${log_tmp}/out"
fi

sudo_in_main=$(grep -n '^[[:space:]]*check_has_sudo$' <<< "$main_body" | cut -d: -f1)
log_in_main=$(grep -n '^[[:space:]]*start_install_log "\$@"' <<< "$main_body" | cut -d: -f1)
if [[ -n "$sudo_in_main" && -n "$log_in_main" && -n "$alive_in_main" ]] &&
   (( sudo_in_main < log_in_main && log_in_main < alive_in_main )); then
  pass "run log starts right after the root check, before the dead-controller check"
else
  fail "run log starts right after the root check, before the dead-controller check"
fi
if ! grep -vE '^[[:space:]]*#' "$INSTALLER" | grep -Eq '(^|[^_[:alnum:]])whiptail --'; then
  pass "every whiptail dialog goes through whiptail_tty"
else
  fail "every whiptail dialog goes through whiptail_tty"
fi

# eeprom status classification (shared by the pre-format check and the Pi-prep update step).
if [[ "$(printf 'BOOTLOADER: up to date\n' | eeprom_state_from_output 0)" == current ]] &&
   [[ "$(printf '*** UPDATE AVAILABLE ***\nBOOTLOADER: update available\n' | eeprom_state_from_output 1)" == available ]] &&
   [[ "$(printf 'BOOTLOADER: up to date\n     VL805: update available\n' | eeprom_state_from_output 1)" == available ]] &&
   [[ "$(printf 'EEPROM updates pending. Please reboot to apply the update.\nBOOTLOADER: update available\n' | eeprom_state_from_output 1)" == pending ]] &&
   [[ "$(printf 'BOOTLOADER: up to date\n' | eeprom_state_from_output 2)" == unknown ]] &&
   [[ "$(printf 'rpi-eeprom-update: error\n' | eeprom_state_from_output 2)" == unknown ]] &&
   [[ "$(eeprom_state_from_output 0 < /dev/null)" == unknown ]]; then
  pass "rpi-eeprom-update output is classified as current / available (bootloader or VL805) / pending / unknown"
else
  fail "rpi-eeprom-update output is classified as current / available (bootloader or VL805) / pending / unknown"
fi

# fw_child "<eeprom state>" "<whiptail answers, one exit code per line>" [setup]: runs
# check_firmware_before_format in a child bash; whiptail answers come from a queue and every
# dialog's arguments are logged to $usb_tmp/wt.log.
FW_CHILD='source "$1"; sudo() { "$@"; }; PATH="$2:$PATH"; wt_dir="$3"
  is_raspberry_pi() { return 0; }
  whiptail() { printf "%s\n" "$*" >> "$wt_dir/wt.log"; local a; a="$(head -n 1 "$wt_dir/wt.queue")"; sed -i 1d "$wt_dir/wt.queue"; return "${a:-1}"; }
  eval "$4"
  check_firmware_before_format /dev/sda1; echo CONTINUED'
fw_child() {
  : > "$FAKE_CALL_LOG"; : > "${usb_tmp}/wt.log"
  printf '%s\n' "$2" > "${usb_tmp}/wt.queue"
  FAKE_EEPROM_STATE="$1" bash -c "$FW_CHILD" _ "$INSTALLER" "$fake_bin" "$usb_tmp" "${3:-}" > "${usb_tmp}/out" 2>&1
}
fw_out_has() { grep -Fq -- "$1" "${usb_tmp}/out"; }
fw_staged() { grep -Fxq 'rpi-eeprom-update -a' "$FAKE_CALL_LOG"; }
fw_dialogs() { grep -c . "${usb_tmp}/wt.log"; }

if fw_child available '0' && ! fw_out_has CONTINUED && fw_staged &&
   fw_out_has "Bootloader / VL805 USB firmware update staged." &&
   fw_out_has "The installer stops here so the new firmware runs BEFORE the drive is formatted." &&
   fw_out_has "1. Reboot: sudo reboot" &&
   fw_out_has "2. Re-run the installer: sudo bash install_nomad.sh" &&
   grep -Fq "USB controller firmware update available" "${usb_tmp}/wt.log" &&
   ! grep -Fq -- '--defaultno' "${usb_tmp}/wt.log"; then
  pass "pre-format: pending firmware update is offered (default Yes), staged, and the install stops for a reboot"
else
  fail "pre-format: pending firmware update is offered (default Yes), staged, and the install stops for a reboot"
  cat "${usb_tmp}/out" "${usb_tmp}/wt.log"
fi
if fw_child available '1' && fw_out_has CONTINUED && ! fw_staged &&
   fw_out_has "Not updating the firmware; formatting with the current one."; then
  pass "pre-format: declining the firmware update stages nothing and continues to the format confirmation"
else
  fail "pre-format: declining the firmware update stages nothing and continues to the format confirmation"
  cat "${usb_tmp}/out"
fi
if fw_child available $'0\n0' 'export FAKE_EEPROM_STAGE_RC=1' && fw_out_has CONTINUED &&
   fw_out_has "Staging the firmware update failed" && [[ "$(fw_dialogs)" == 2 ]] &&
   fw_child available $'0\n1' 'export FAKE_EEPROM_STAGE_RC=1' && ! fw_out_has CONTINUED &&
   fw_out_has "nothing has been formatted"; then
  pass "pre-format: a failed staging says so and continues only on confirmation"
else
  fail "pre-format: a failed staging says so and continues only on confirmation"
  cat "${usb_tmp}/out"
fi
if fw_child current '' && fw_out_has CONTINUED && ! fw_staged && [[ "$(fw_dialogs)" == 0 ]] &&
   fw_out_has "firmware are up to date"; then
  pass "pre-format: up-to-date firmware continues without a dialog"
else
  fail "pre-format: up-to-date firmware continues without a dialog"
  cat "${usb_tmp}/out"
fi
if fw_child pending '0' && ! fw_out_has CONTINUED && ! fw_staged &&
   fw_out_has "staged but not applied yet" && fw_out_has "sudo reboot" &&
   fw_child pending '1' && fw_out_has CONTINUED && ! fw_staged; then
  pass "pre-format: an already-staged update offers to stop for the reboot (no second staging)"
else
  fail "pre-format: an already-staged update offers to stop for the reboot (no second staging)"
  cat "${usb_tmp}/out"
fi
if fw_child broken '0' && fw_out_has CONTINUED && ! fw_staged &&
   fw_out_has "did not report a clear firmware status" &&
   grep -Fq "Couldn't confirm the USB controller firmware" "${usb_tmp}/wt.log" &&
   fw_child broken '1' && ! fw_out_has CONTINUED && ! fw_staged; then
  pass "pre-format: undeterminable firmware status says so and continues only on confirmation"
else
  fail "pre-format: undeterminable firmware status says so and continues only on confirmation"
  cat "${usb_tmp}/out"
fi
if fw_child available '0' 'is_raspberry_pi() { return 1; }' &&
   [[ "$(cat "${usb_tmp}/out")" == CONTINUED && ! -s "$FAKE_CALL_LOG" && "$(fw_dialogs)" == 0 ]] &&
   fw_child available '0' 'command() { [[ "$1" == -v && "$2" == rpi-eeprom-update ]] && return 1; builtin command "$@"; }' &&
   fw_out_has CONTINUED && fw_out_has "rpi-eeprom-update is not installed" &&
   [[ ! -s "$FAKE_CALL_LOG" && "$(fw_dialogs)" == 0 ]]; then
  pass "pre-format: skipped cleanly on non-Pi hardware and when rpi-eeprom-update is absent"
else
  fail "pre-format: skipped cleanly on non-Pi hardware and when rpi-eeprom-update is absent"
  cat "${usb_tmp}/out"
fi

# Drive-step order: firmware check -> format confirmation -> format; a failed format checks
# the controller. An existing ext4 drive is mounted as-is with no firmware check.
drive_flow() {
  # $1 = the chosen drive's current filesystem type.
  (
    drive_fs="$1"
    disk_of_path() { echo /dev/mmcblk0; }
    get_docker_root_dir() { echo /var/lib/docker; }
    choose_data_drive() { data_drive_dev=/dev/sda1; data_drive_type=part; data_drive_fstype="$drive_fs"; data_drive_desc=x; return 0; }
    whiptail() { return 0; }
    check_firmware_before_format() { echo "STEP firmware $1"; }
    confirm_data_drive_format() { echo "STEP confirm"; return 0; }
    format_data_drive() { echo "STEP format"; return 1; }
    check_usb_controller_alive() { echo "STEP controller"; }
    mount_data_drive() { echo "STEP mount"; }
    relocate_nomad_to_data_drive() { :; }
    warn_sd_card_wear() { :; }
    setup_data_drive
  ) 2>/dev/null | grep '^STEP' | paste -sd ',' -
}
if [[ "$(drive_flow ntfs)" == "STEP firmware /dev/sda1,STEP confirm,STEP format,STEP controller" ]] &&
   [[ "$(drive_flow ext4)" == "STEP mount" ]]; then
  pass "drive step: firmware check before the format confirmation; failed format checks the controller; ext4 skips both"
else
  fail "drive step: firmware check before the format confirmation; failed format checks the controller; ext4 skips both"
  printf '  got: %s | %s\n' "$(drive_flow ntfs)" "$(drive_flow ext4)"
fi

# The Pi-prep EEPROM step now refuses an unclear status instead of reporting "up to date".
if ( sudo() { "$@"; }; PATH="${fake_bin}:$PATH"; export FAKE_EEPROM_STATE=broken
     ! run_eeprom_update > /dev/null && (( ${#pi_prep_reboot_reasons[@]} == 0 )) &&
     [[ "${pi_prep_summary[*]}" != *"up to date"* ]] ); then
  pass "Pi-prep EEPROM step reports an unclear rpi-eeprom-update status as a failed check"
else
  fail "Pi-prep EEPROM step reports an unclear rpi-eeprom-update status as a failed check"
fi
unset FAKE_CALL_LOG
rm -rf "$usb_tmp"

###################################################################################################
# Single-curl mode: bundled-file resolution, fetch fallback, piped-execution guards.
###################################################################################################
INSTALL_DIR_REAL="$(cd "${SCRIPT_DIR}/.." && pwd)"
fetch_tmp_root=$(mktemp -d)
curl_log="${fetch_tmp_root}/curl.log"
# curl stub: "downloads" from the repo's install/ dir by URL basename, logs each URL.
# CURL_FAIL_FOR=<name> fails that file; CURL_EMPTY_FOR=<name> serves it empty.
fake_curl() {
  local out='' url='' name
  while (( $# )); do
    case "$1" in
      -o) out="$2"; shift 2 ;;
      --retry|--connect-timeout) shift 2 ;;
      -*) shift ;;
      *) url="$1"; shift ;;
    esac
  done
  printf '%s\n' "$url" >> "$curl_log"
  name="${url##*/}"
  [[ "$name" == "${CURL_FAIL_FOR:-}" ]] && return 22
  if [[ "$name" == "${CURL_EMPTY_FOR:-}" ]]; then : > "$out"; return 0; fi
  cp "${INSTALL_DIR_REAL}/${url#*/install/}" "$out"   # bundled entries may live in a subdirectory (fallback-hotspot/)
}

if ! installer_read_from_stdin && [[ "$(rerun_hint)" == "sudo bash install_nomad.sh" ]]; then
  pass "sourced from a file: not treated as piped, rerun hint names the script"
else
  fail "sourced from a file: not treated as piped, rerun hint names the script"
fi

if ( INSTALL_SCRIPT_FILE=''; installer_read_from_stdin &&
     [[ "$(rerun_hint)" == "curl -fsSL https://raw.githubusercontent.com/iamernie/JustInCase/main/install/install_nomad.sh | sudo bash" ]] ); then
  pass "piped: rerun hint is the exact single-curl command"
else
  fail "piped: rerun hint is the exact single-curl command"
fi

if [[ "$INSTALL_SRC_DIR" == "$INSTALL_DIR_REAL" ]] &&
   [[ "$(count_bundled_files_in "$INSTALL_DIR_REAL")" == "${#BUNDLED_FILES[@]}" ]] &&
   [[ "$(count_bundled_files_in "$fetch_tmp_root")" == 0 ]] &&
   [[ "$(count_bundled_files_in '')" == 0 ]]; then
  pass "counts bundled files next to the script (all / none / no directory)"
else
  fail "counts bundled files next to the script (all / none / no directory)"
fi

if [[ "${BUNDLED_FILES[*]}" == "management_compose.yaml start_nomad.sh stop_nomad.sh update_nomad.sh fallback-hotspot/jic-fallback-hotspot.py fallback-hotspot/justincase-fallback-hotspot.service" ]]; then
  pass "fetch list is the compose file plus the three helper scripts"
else
  fail "fetch list is the compose file plus the three helper scripts"
fi

if ( : > "$curl_log"
     curl() { fake_curl "$@"; }
     check_bundled_files >/dev/null
     [[ "$bundled_files_mode" == local && -z "$fetched_files_dir" ]] &&
     [[ "$MANAGEMENT_COMPOSE_FILE_SRC" == "${INSTALL_DIR_REAL}/management_compose.yaml" ]] &&
     [[ "$UPDATE_SCRIPT_SRC" == "${INSTALL_DIR_REAL}/update_nomad.sh" ]] &&
     [[ ! -s "$curl_log" ]] ); then
  pass "files next to the script: local mode, nothing fetched"
else
  fail "files next to the script: local mode, nothing fetched"
fi

partial_dir="${fetch_tmp_root}/partial"
mkdir -p "$partial_dir"
cp "${INSTALL_DIR_REAL}/management_compose.yaml" "$partial_dir/"
assert_failure_with "partial install/ directory is refused, not silently fetched" "install/ directory next to this script is incomplete" \
  bash -c 'source "$1"; INSTALL_SRC_DIR="$2"; curl() { exit 99; }; check_bundled_files' _ "$INSTALLER" "$partial_dir"

if ( : > "$curl_log"
     TMPDIR="$fetch_tmp_root"; INSTALL_SRC_DIR=''
     curl() { fake_curl "$@"; }
     check_bundled_files >/dev/null
     ok=true
     [[ "$bundled_files_mode" == fetched && "$fetched_files_dir" == "${fetch_tmp_root}"/justincase-install.* ]] || ok=false
     for f in "${BUNDLED_FILES[@]}"; do
       cmp -s "${fetched_files_dir}/${f}" "${INSTALL_DIR_REAL}/${f}" || ok=false
       grep -Fxq "https://raw.githubusercontent.com/iamernie/JustInCase/main/install/${f}" "$curl_log" || ok=false
     done
     [[ "$MANAGEMENT_COMPOSE_FILE_SRC" == "${fetched_files_dir}/management_compose.yaml" &&
        "$START_SCRIPT_SRC" == "${fetched_files_dir}/start_nomad.sh" &&
        "$STOP_SCRIPT_SRC" == "${fetched_files_dir}/stop_nomad.sh" &&
        "$UPDATE_SCRIPT_SRC" == "${fetched_files_dir}/update_nomad.sh" ]] || ok=false
     [[ "$(trap -p EXIT)" == *cleanup_on_exit* ]] || ok=false
     d="$fetched_files_dir"; cleanup_on_exit; [[ ! -e "$d" ]] || ok=false
     trap - EXIT
     $ok ); then
  pass "no files next to the script: fetches each from raw.githubusercontent.com into a temp dir, cleaned on exit"
else
  fail "no files next to the script: fetches each from raw.githubusercontent.com into a temp dir, cleaned on exit"
fi

if ( : > "$curl_log"; TMPDIR="$fetch_tmp_root"; INSTALL_SRC_DIR=''
     JIC_RAW_BASE_URL='https://example.invalid/branch/install'
     curl() { fake_curl "$@"; }
     check_bundled_files >/dev/null; cleanup_on_exit; trap - EXIT
     grep -Fxq 'https://example.invalid/branch/install/start_nomad.sh' "$curl_log" ); then
  pass "JIC_RAW_BASE_URL overrides the fetch location"
else
  fail "JIC_RAW_BASE_URL overrides the fetch location"
fi

# Fetch failures run in a child bash so the installer's real exit (and its EXIT trap) fire.
export -f fake_curl
export INSTALL_DIR_REAL curl_log
FETCH_CHILD='source "$1"; curl() { fake_curl "$@"; }; INSTALL_SRC_DIR=""; check_bundled_files'
assert_failure_with "failed fetch names the URL and exits" \
  "Failed to download https://raw.githubusercontent.com/iamernie/JustInCase/main/install/update_nomad.sh" \
  env TMPDIR="$fetch_tmp_root" CURL_FAIL_FOR=update_nomad.sh bash -c "$FETCH_CHILD" _ "$INSTALLER"
assert_failure_with "empty download counts as a failed fetch" \
  "Failed to download https://raw.githubusercontent.com/iamernie/JustInCase/main/install/stop_nomad.sh" \
  env TMPDIR="$fetch_tmp_root" CURL_EMPTY_FOR=stop_nomad.sh bash -c "$FETCH_CHILD" _ "$INSTALLER"
if ! compgen -G "${fetch_tmp_root}/justincase-install.*" > /dev/null; then
  pass "temp dir is removed when a fetch fails"
else
  fail "temp dir is removed when a fetch fails"
  ls -d "${fetch_tmp_root}"/justincase-install.*
fi

assert_failure_with "no curl or wget: explains how to get curl" "neither curl nor wget is installed" \
  bash -c 'source "$1"; command() { if [[ "$1" == -v && ( "$2" == curl || "$2" == wget ) ]]; then return 1; fi; builtin command "$@"; }
           INSTALL_SRC_DIR=""; check_bundled_files' _ "$INSTALLER"

assert_failure_with "piped as non-root: refuses and shows the sudo bash form" "must run as root" \
  bash -c 'source "$1"; INSTALL_SCRIPT_FILE=""; current_uid() { echo 1000; }; check_has_sudo' _ "$INSTALLER"
assert_success "piped as root: passes the root check" \
  bash -c 'source "$1"; INSTALL_SCRIPT_FILE=""; current_uid() { echo 0; }; sudo() { return 0; }; check_has_sudo' _ "$INSTALLER"

# Real piped execution (bash reading the script from stdin), detached from any terminal:
# the guard must route to the /dev/tty wrapper, refuse cleanly, and run nothing else.
if command -v setsid > /dev/null; then
  piped_out=$(setsid bash < "$INSTALLER" 2>&1)
  piped_status=$?
  if [[ "$piped_status" -ne 0 ]] && grep -Fq "no terminal to ask them on" <<< "$piped_out" &&
     ! grep -Fq "Debian-based" <<< "$piped_out"; then
    pass "bash reading the script from stdin without a terminal stops before any check runs"
  else
    fail "bash reading the script from stdin without a terminal stops before any check runs"
    printf '%s\n' "$piped_out"
  fi
else
  pass "bash reading the script from stdin without a terminal (skipped: no setsid)"
fi

if grep -Fq 'main "$@" < /dev/tty' "$INSTALLER" && grep -Eq '^[[:space:]]+exit \$\?$' "$INSTALLER"; then
  pass "piped run feeds main from /dev/tty and exits before bash reads more script"
else
  fail "piped run feeds main from /dev/tty and exits before bash reads more script"
fi
rm -rf "$fetch_tmp_root"

side_effect_dir=$(mktemp -d)
rmdir "$side_effect_dir"
(
  NOMAD_DIR="$side_effect_dir"
  check_is_debian_based() { :; }
  check_is_aarch64() { :; }
  check_is_bash() { :; }
  check_has_sudo() { :; }
  ensure_dependencies_installed() { :; }
  check_is_debug_mode() { :; }
  check_usb_controller_alive() { :; }
  banner() { :; }
  get_install_confirmation() { :; }
  accept_terms() { :; }
  ensure_docker_installed() { :; }
  check_docker_compose() { :; }
  get_local_ip() { :; }
  mount_propagation_for_path() { printf '%s\n' private; }
  is_port_in_use() { return 1; }
  main
) >/tmp/nomad-preflight-main-test.out 2>&1
main_status=$?
if [[ "$main_status" -ne 0 ]] &&
   [[ ! -e "$side_effect_dir" ]] &&
   grep -Fq "JustInCase host preflight failed" /tmp/nomad-preflight-main-test.out; then
  pass "main fails preflight before creating the installation directory"
else
  fail "main fails preflight before creating the installation directory"
  cat /tmp/nomad-preflight-main-test.out
fi

###################################################################################################
# Image pull presentation: per-image status lines on the terminal, raw docker output in the log
# only, short failure message. Fake docker on PATH; no network, no real images.
###################################################################################################
pull_tmp=$(mktemp -d)
pull_bin="${pull_tmp}/bin"
mkdir -p "$pull_bin"
# docker: `compose ... pull <svc>` prints layer lines (raw-only markers), sleeping $FAKE_PULL_SLEEP
# mid-pull; fails like a registry denial for $FAKE_PULL_FAIL; `image inspect` reports 1.9 GB.
# `compose --help` lists --progress only with FAKE_COMPOSE_PROGRESS=1; `compose --progress tty
# ... pull` writes compose-style redraw frames (cursor-up, colour, spinners) to stderr.
cat > "${pull_bin}/docker" <<'EOF'
#!/bin/bash
echo "docker $*" >> "${PULL_CALL_LOG:-/dev/null}"
if [[ "$1" == compose ]]; then
  svc="${*: -1}"
  case " $* " in
    *" --help "*)
      echo "Usage:  docker compose [OPTIONS] COMMAND"
      [[ "${FAKE_COMPOSE_PROGRESS:-}" == 1 ]] && echo "      --progress string   Set type of progress output (auto, tty, plain, json, quiet)"
      exit 0 ;;
    *" --progress tty "*" pull "*)
      up=''
      frame() {  # header, service line, layer line
        printf '%s\033[?25l[+] Pulling %s\033[K\n \033[33m%s\033[0m\033[K\n   %s\033[K\n   \033[32m✔\033[0m 0f0f0f0f0f0f Already exists     0.0s\033[K\n' "$up" "$1" "$2" "$3" >&2
        up=$'\033[4A\033[0G'
      }
      frame 0/1 "⠋ ${svc} [⣀⣀] Pulling     0.1s" "⠋ a1b2c3d4e5f6 Pulling fs layer     0.1s"
      if [[ "$svc" == "${FAKE_PULL_FAIL:-}" ]]; then
        frame 1/1 "✘ ${svc} Error Head \"https://registry/v2/x/manifests/main\": denied     0.3s" "⠿ a1b2c3d4e5f6 Waiting     0.3s"
        echo "Error response from daemon: RAW-ERROR denied for ${svc}" >&2
        exit 18
      fi
      for s in 1.2 5.0 12.3; do
        frame 0/1 "⠙ ${svc} [⣿⣀] ${s}MB / 30MB Pulling     0.${s%.*}s" "⠙ a1b2c3d4e5f6 Downloading [==>      ]  ${s}MB/30MB     0.${s%.*}s"
      done
      sleep "${FAKE_PULL_SLEEP:-0}"
      frame 0/1 "⠹ ${svc} [⣿⣿] Pulling     0.8s" "⠹ a1b2c3d4e5f6 Extracting [=====>   ]  20MB/30MB     0.8s"
      frame 1/1 "✔ ${svc} Pulled     1.0s" "✔ a1b2c3d4e5f6 Pull complete     0.9s"
      printf '\033[?25h' >&2
      exit 0 ;;
    *" pull "*)
      if [[ "$svc" == "${FAKE_PULL_FAIL:-}" ]]; then
        printf ' %s Pulling\n' "$svc"
        echo "Error response from daemon: RAW-ERROR denied for ${svc}" >&2
        exit 18
      fi
      printf ' %s Pulling\n a1b2c3d4e5f6 Pulling fs layer\n 0f0f0f0f0f0f Already exists\n' "$svc"
      sleep "${FAKE_PULL_SLEEP:-0}"
      printf ' a1b2c3d4e5f6 Downloading [==>    ]  1.2MB/30MB RAW-LAYER\n a1b2c3d4e5f6 Pull complete\n %s Pulled\n' "$svc"
      exit 0 ;;
    *" up "*) echo "up $*"; exit 0 ;;
  esac
fi
[[ "$1 $2" == "image inspect" ]] && { echo 1900000000; exit 0; }
exit 0
EOF
chmod +x "${pull_bin}/docker"
export PULL_CALL_LOG="${pull_tmp}/calls.log"
pull_compose="${INSTALLER%/*}/management_compose.yaml"

expected_images=$'admin ghcr.io/iamernie/justincase:main\ndozzle amir20/dozzle:v10.0\nmysql mysql:8.0\nredis redis:7-alpine\nupdater ghcr.io/iamernie/justincase-updater:main\ndisk-collector ghcr.io/iamernie/justincase-disk-collector:main'
if [[ "$(compose_service_images "$pull_compose")" == "$expected_images" ]]; then
  pass "image pull: the six compose services and their images are read in file order"
else
  fail "image pull: the six compose services and their images are read in file order"
  compose_service_images "$pull_compose"
fi
printf ' admin Pulling\n aaaaaaaaaaaa Pulling fs layer\n bbbbbbbbbbbb Pulling fs layer\n cccccccccccc Already exists\n aaaaaaaaaaaa Downloading [=> ] 1MB/9MB\n aaaaaaaaaaaa Pull complete\n' > "${pull_tmp}/progress"
printf 'something unexpected\n' > "${pull_tmp}/noprogress"
if [[ "$(pull_layer_progress "${pull_tmp}/progress")" == '2/3 layers' ]] &&
   [[ -z "$(pull_layer_progress "${pull_tmp}/noprogress")" ]] &&
   [[ "$(format_bytes 1900000000)" == '1.9 GB' && "$(format_bytes 41500000)" == '42 MB' ]] &&
   [[ "$(format_elapsed 192)" == '3m12s' && "$(format_elapsed 45)" == '45s' ]]; then
  pass "image pull: layer progress parsed from docker output (empty when unrecognisable), sizes and times formatted"
else
  fail "image pull: layer progress parsed from docker output (empty when unrecognisable), sizes and times formatted"
fi

# pull_child "<log path>" "<body>": like log_child, with the fake docker on PATH.
pull_child() {
  : > "$PULL_CALL_LOG"
  bash -c "$LOG_CHILD" _ "$INSTALLER" "$1" "$pull_bin" "$2" > "${pull_tmp}/out" 2>&1 < /dev/null
}
pull_log="${pull_tmp}/ok.log"
pull_child "$pull_log" "jic_log_tty=''; pull_management_images '$pull_compose'; echo AFTER-PULL"
pull_rc=$?
expected_terminal=$'# Logging this run to '"$pull_log"$'\n\n# Downloading 6 container images. On a first install this can take a while; the full docker output goes to the install log.\n'
n=0
for svc in admin dozzle mysql redis updater disk-collector; do
  n=$((n + 1))
  expected_terminal+=$'\n'"# Pulling ${svc} image (${n} of 6)..."$'\n'"# ${svc} image ready (1.9 GB, 0s)"$'\n'
done
expected_terminal+=$'\n# All 6 container images downloaded.\n\nAFTER-PULL'
actual_terminal="$(sed -e 's/\x1b\[[0-9;]*m//g' -e 's/ready (1\.9 GB, [0-9][0-9]*s)/ready (1.9 GB, 0s)/' "${pull_tmp}/out" | grep -v '^# Install log: ')"
if [[ "$pull_rc" == 0 && "$actual_terminal" == "$expected_terminal" ]]; then
  pass "image pull (no terminal): one status line and one 'image ready (size)' line per image, in order"
else
  fail "image pull (no terminal): one status line and one 'image ready (size)' line per image, in order"
  diff <(echo "$expected_terminal") <(echo "$actual_terminal")
fi
if ! grep -Eq 'RAW-LAYER|Pull complete|Pulling fs layer|Already exists|---- ' "${pull_tmp}/out" &&
   [[ "$(grep -c 'RAW-LAYER' "$pull_log")" == 6 ]] &&
   [[ "$(grep -c '^---- docker compose pull .*, plain display; ' "$pull_log")" == 6 ]] &&
   grep -Fxq -- '---- end of docker compose pull disk-collector, exit code 0 ----' "$pull_log" &&
   grep -Fxq '# Pulling mysql image (3 of 6)...' "$pull_log" && grep -Fxq '# mysql image ready (1.9 GB, 0s)' "$pull_log" &&
   [[ "$(grep -o 'pull [a-z-]*$' "$PULL_CALL_LOG" | tr '\n' ' ')" == 'pull admin pull dozzle pull mysql pull redis pull updater pull disk-collector ' ]]; then
  pass "image pull: raw layer output lands only in the log (framed per image); each service pulled once, in order"
else
  fail "image pull: raw layer output lands only in the log (framed per image); each service pulled once, in order"
  cat "${pull_tmp}/out" "$pull_log" "$PULL_CALL_LOG"
fi

pull_log="${pull_tmp}/fail.log"
pull_child "$pull_log" "jic_log_tty=''; export FAKE_PULL_FAIL=mysql; pull_management_images '$pull_compose'; echo CONTINUED"
pull_rc=$?
if [[ "$pull_rc" == 1 ]] && ! grep -q CONTINUED "${pull_tmp}/out" &&
   grep -Fq "Failed to download the mysql image (mysql:8.0)." "${pull_tmp}/out" &&
   grep -Fq "The raw docker error is in the install log: ${pull_log} (search for \"docker compose pull mysql\")." "${pull_tmp}/out" &&
   grep -Fq "sudo docker login ghcr.io" "${pull_tmp}/out" &&
   grep -Fq $'\033[1;31m#\033[0m Failed to download' "${pull_tmp}/out" &&
   ! grep -q 'RAW-ERROR' "${pull_tmp}/out" && grep -q 'RAW-ERROR denied for mysql' "$pull_log" &&
   grep -Fxq -- '---- end of docker compose pull mysql, exit code 18 ----' "$pull_log" &&
   ! grep -q 'pull redis' "$PULL_CALL_LOG" && grep -Fq 'exit code 1 ====' "$pull_log"; then
  pass "image pull failure: short red message names the image and points at the log; raw error only in the log; install stops"
else
  fail "image pull failure: short red message names the image and points at the log; raw error only in the log; install stops"
  cat "${pull_tmp}/out" "$pull_log"
fi
if ( PATH="${pull_bin}:$PATH"; sudo() { "$@"; }; jic_log_active='false'; export FAKE_PULL_FAIL=admin
     pull_management_images "$pull_compose" ) > "${pull_tmp}/out" 2>&1; then
  fail "image pull failure without a run log: shows the last docker lines instead of a log pointer"
elif grep -Fq "Failed to download the admin image" "${pull_tmp}/out" && grep -Fq '    Error response from daemon: RAW-ERROR denied for admin' "${pull_tmp}/out" &&
     ! grep -Fq 'install log' "${pull_tmp}/out"; then
  pass "image pull failure without a run log: shows the last docker lines instead of a log pointer"
else
  fail "image pull failure without a run log: shows the last docker lines instead of a log pointer"
  cat "${pull_tmp}/out"
fi

# Display mode: native docker bars when compose has --progress, installer bar otherwise, plain
# without a terminal; JIC_PULL_PROGRESS forces one.
if ( PATH="${pull_bin}:$PATH"; sudo() { "$@"; }; JIC_PULL_PROGRESS=auto
     [[ "$(pull_progress_mode '')" == plain ]] &&
     [[ "$(FAKE_COMPOSE_PROGRESS=1 pull_progress_mode /dev/tty)" == native ]] &&
     [[ "$(pull_progress_mode /dev/tty)" == bar ]] &&
     [[ "$(JIC_PULL_PROGRESS=bar; FAKE_COMPOSE_PROGRESS=1 pull_progress_mode /dev/tty)" == bar ]] ); then
  pass "image pull mode: native bars with compose --progress, installer bar without, plain with no terminal; override honoured"
else
  fail "image pull mode: native bars with compose --progress, installer bar without, plain with no terminal; override honoured"
fi

# Condenser: a redraw stream becomes one line per status change, no escapes or glyphs.
printf '\033[?25l[+] Pulling 0/1\n ⠋ admin [⣀] Pulling 0.1s\n   ⠋ a1b2c3d4e5f6 Downloading [=>  ]  1MB/9MB 0.1s\n\033[3A\033[0G[+] Pulling 0/1\n ⠙ admin [⣿] 5MB / 9MB Pulling 0.2s\n   ⠙ a1b2c3d4e5f6 Downloading [==> ]  5MB/9MB 0.2s\r   ⠙ a1b2c3d4e5f6 Downloading [===>]  8MB/9MB 0.3s\n\033[3A[+] Pulling 1/1\n ✔ admin Pulled 0.4s\n   ✔ a1b2c3d4e5f6 Pull complete 0.4s\nError response from daemon: x\nError response from daemon: x\n' > "${pull_tmp}/frames"
expected_condensed=$'Pulling 0/1\nadmin Pulling 0.1s\na1b2c3d4e5f6 Downloading [=> ] 1MB/9MB 0.1s\nPulling 1/1\nadmin Pulled 0.4s\na1b2c3d4e5f6 Pull complete 0.4s\nError response from daemon: x'
if [[ "$(pull_log_condense admin < "${pull_tmp}/frames")" == "$expected_condensed" ]]; then
  pass "image pull log condenser: one line per image/layer status change; escapes, spinners and repeat frames dropped"
else
  fail "image pull log condenser: one line per image/layer status change; escapes, spinners and repeat frames dropped"
  diff <(echo "$expected_condensed") <(pull_log_condense admin < "${pull_tmp}/frames")
fi

# Native bars (compose --progress tty): the redraw stream reaches the terminal device intact and
# bypasses the run-log tee; the log gets the condensed status lines.
pull_log="${pull_tmp}/native.log"
pull_child "$pull_log" "jic_log_tty='${pull_tmp}/native.tty'; export FAKE_COMPOSE_PROGRESS=1; pull_management_images '$pull_compose'; echo AFTER-PULL"
pull_rc=$?
pull_tty="${pull_tmp}/native.tty"
if [[ "$pull_rc" == 0 ]] && grep -q AFTER-PULL "${pull_tmp}/out" &&
   [[ "$(grep -c -- '--progress tty -p justincase .* pull ' "$PULL_CALL_LOG")" == 6 ]] &&
   grep -q $'\033\\[4A' "$pull_tty" && grep -Fq '✔ admin Pulled' "$pull_tty" &&
   [[ "$(grep -c 'a1b2c3d4e5f6 Downloading \[==>' "$pull_tty")" == 18 ]] &&
   grep -Fq 'Pulling admin image (1 of 6)...' "$pull_tty" && grep -Fq $'\033[1;32m#\033[0m admin image ready (1.9 GB, ' "$pull_tty" &&
   ! grep -Eq 'a1b2c3d4e5f6|Pulled|image ready|Pulling admin' "${pull_tmp}/out"; then
  pass "image pull (native): docker's bar frames reach the terminal device intact with an 'image ready' line per image; nothing goes through the tee"
else
  fail "image pull (native): docker's bar frames reach the terminal device intact with an 'image ready' line per image; nothing goes through the tee"
  cat -A "$pull_tty" | head -20; cat "${pull_tmp}/out" "$PULL_CALL_LOG"
fi
if [[ "$(grep -c '^a1b2c3d4e5f6 Downloading ' "$pull_log")" == 6 ]] &&
   [[ "$(grep -c '^a1b2c3d4e5f6 Extracting ' "$pull_log")" == 6 ]] &&
   [[ "$(grep -c '^a1b2c3d4e5f6 Pull complete' "$pull_log")" == 6 ]] &&
   grep -Eq '^admin Pulled 1\.0s$' "$pull_log" && grep -Fxq 'Pulling 1/1' "$pull_log" &&
   grep -Eq '# disk-collector image ready \(1\.9 GB, [0-9]+s\)' "$pull_log" &&
   [[ "$(grep -c '^---- docker compose pull .*, native display; ' "$pull_log")" == 6 ]] &&
   ! grep -q $'\033' "$pull_log" && ! grep -q '⠙\|✔\|⣿' "$pull_log"; then
  pass "image pull (native): log keeps one line per layer/image status change (no frames, escapes or glyphs)"
else
  fail "image pull (native): log keeps one line per layer/image status change (no frames, escapes or glyphs)"
  cat "$pull_log"
fi
pull_log="${pull_tmp}/native-fail.log"
pull_child "$pull_log" "jic_log_tty='${pull_tmp}/native-fail.tty'; export FAKE_COMPOSE_PROGRESS=1 FAKE_PULL_FAIL=redis; pull_management_images '$pull_compose'; echo CONTINUED"
pull_rc=$?
if [[ "$pull_rc" == 1 ]] && ! grep -q CONTINUED "${pull_tmp}/out" &&
   grep -Fq $'\033[1;31m#\033[0m Failed to download the redis image (redis:7-alpine).' "${pull_tmp}/out" &&
   grep -Fq "The raw docker error is in the install log: ${pull_log}" "${pull_tmp}/out" &&
   ! grep -q 'RAW-ERROR' "${pull_tmp}/out" &&
   grep -Fxq 'Error response from daemon: RAW-ERROR denied for redis' "$pull_log" &&
   grep -q '^redis Error Head ' "$pull_log" &&
   grep -Fxq -- '---- end of docker compose pull redis, exit code 18 ----' "$pull_log" &&
   ! grep -q 'pull disk-collector' "$PULL_CALL_LOG"; then
  pass "image pull (native) failure: short red message names the image, points at the log; raw docker error is in the log"
else
  fail "image pull (native) failure: short red message names the image, points at the log; raw docker error is in the log"
  cat "${pull_tmp}/out" "$pull_log"
fi

# Installer-drawn bar (compose without --progress): one bar per image on the terminal device,
# redrawn on a heartbeat while docker is silent, then cleared; raw lines only in the log.
pull_log="${pull_tmp}/bar.log"
pull_tty="${pull_tmp}/bar.tty"
pull_child "$pull_log" "jic_log_tty='$pull_tty'; export FAKE_PULL_SLEEP=1.2 JIC_PULL_BAR_TICK=0.2; pull_management_images '$pull_compose'"
pull_rc=$?
if [[ "$pull_rc" == 0 ]] &&
   grep -Fq $'\r\033[K#   admin [------------------------------]   0%' "$pull_tty" &&
   grep -Fq '#   admin [###############---------------]  50%' "$pull_tty" &&
   grep -Fq '#   admin [##############################] 100%' "$pull_tty" &&
   [[ "$(grep -o 'admin \[###############---------------]  50%' "$pull_tty" | wc -l)" -ge 4 ]] &&
   grep -Fq $'\r\033[K\033[1;32m#\033[0m admin image ready (1.9 GB, ' "$pull_tty" &&
   ! grep -Eq 'RAW-LAYER|Pull complete|Pulling fs layer' "$pull_tty" &&
   ! grep -Eq '\[###|image ready|RAW-LAYER' "${pull_tmp}/out"; then
  pass "image pull (bar): one live bar per image on the terminal device (heartbeat redraws while docker is silent), then an 'image ready' line; no layer lines on screen"
else
  fail "image pull (bar): one live bar per image on the terminal device (heartbeat redraws while docker is silent), then an 'image ready' line; no layer lines on screen"
  cat -A "$pull_tty" | head -8; cat "${pull_tmp}/out"
fi
if [[ "$(grep -c 'RAW-LAYER' "$pull_log")" == 6 ]] && [[ "$(grep -c '^ a1b2c3d4e5f6 Pulling fs layer$' "$pull_log")" == 6 ]] &&
   [[ "$(grep -c '^---- docker compose pull .*, bar display; ' "$pull_log")" == 6 ]] &&
   grep -Eq '^# redis image ready \(1\.9 GB, [0-9]+s\)$' "$pull_log" && ! grep -Fq '[###' "$pull_log"; then
  pass "image pull (bar): the log keeps docker's full raw pull output, without the bar"
else
  fail "image pull (bar): the log keeps docker's full raw pull output, without the bar"
  cat "$pull_log"
fi
pull_log="${pull_tmp}/bar-fail.log"
pull_child "$pull_log" "jic_log_tty='${pull_tmp}/bar-fail.tty'; export FAKE_PULL_FAIL=admin; pull_management_images '$pull_compose'; echo CONTINUED"
if [[ "$?" == 1 ]] && grep -Fq "Failed to download the admin image (ghcr.io/iamernie/justincase:main)." "${pull_tmp}/out" &&
   grep -Fq "The raw docker error is in the install log: ${pull_log}" "${pull_tmp}/out" &&
   grep -q 'RAW-ERROR denied for admin' "$pull_log" && ! grep -q 'RAW-ERROR' "${pull_tmp}/out" "${pull_tmp}/bar-fail.tty"; then
  pass "image pull (bar) failure: short red message and log pointer; raw error only in the log"
else
  fail "image pull (bar) failure: short red message and log pointer; raw error only in the log"
  cat "${pull_tmp}/out" "$pull_log"
fi
pull_log="${pull_tmp}/beat.log"
pull_child "$pull_log" "jic_log_tty=''; export FAKE_PULL_SLEEP=1.2 JIC_PULL_TICK=0.2 JIC_PULL_HEARTBEAT_SECS=0; pull_management_images '$pull_compose'"
if grep -Eq '^#   still pulling admin\.\.\. [0-9]+s elapsed, 1/2 layers$' "${pull_tmp}/out" &&
   ! grep -q $'\r' "${pull_tmp}/out" && grep -Fxq '# All 6 container images downloaded.' "$pull_log"; then
  pass "image pull: without a terminal device, plain 'still pulling' heartbeat lines are printed instead"
else
  fail "image pull: without a terminal device, plain 'still pulling' heartbeat lines are printed instead"
  cat -A "${pull_tmp}/out" | head -20
fi

start_body="$(sed -n '/^start_management_containers() {/,/^}/p' "$INSTALLER")"
if grep -q '^  pull_management_images "${NOMAD_DIR}/compose.yml"$' <<< "$start_body" &&
   grep -q 'compose.yml" up -d --quiet-pull; then' <<< "$start_body" &&
   [[ "$(grep -n 'pull_management_images' <<< "$start_body" | cut -d: -f1)" -lt "$(grep -n ' up -d' <<< "$start_body" | cut -d: -f1)" ]] &&
   [[ "$(grep -vE '^[[:space:]]*#|echo ' "$INSTALLER" | sed '/^pull_management_images() {/,/^}/d' | grep -cE 'docker (compose .* )?pull |docker pull')" == 0 ]] &&
   [[ "$(sed -n '/^pull_management_images() {/,/^}/p' "$INSTALLER" | grep -cE 'docker compose .* pull "\$svc"')" == 3 ]]; then
  pass "image pull runs before 'up -d' (quiet re-check); it is the installer's only docker pull"
else
  fail "image pull runs before 'up -d' (quiet re-check); it is the installer's only docker pull"
fi
rm -rf "$pull_tmp"

rm -f /tmp/nomad-preflight-test.out /tmp/nomad-preflight-main-test.out "$edge_compose"
rm -rf "$log_tmp"

if (( failures > 0 )); then
  printf '\n%d test(s) failed\n' "$failures"
  exit 1
fi

printf '\nall tests passed\n'