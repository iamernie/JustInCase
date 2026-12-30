#!/bin/bash

# JustInCase Installation Script (personal fork of Project NOMAD)

###################################################################################################################################################################################################

# Script                | JustInCase Installation Script
# Version               | 1.0.0
# Author                | Crosstalk Solutions, LLC
# Website               | https://crosstalksolutions.com

###################################################################################################################################################################################################
#                                                                                                                                                                                                 #
#                                                                                           Color Codes                                                                                           #
#                                                                                                                                                                                                 #
###################################################################################################################################################################################################

RESET='\033[0m'
YELLOW='\033[1;33m'
WHITE_R='\033[39m' # Same as GRAY_R for terminals with white background.
GRAY_R='\033[39m'
RED='\033[1;31m' # Light Red.
GREEN='\033[1;32m' # Light Green.

###################################################################################################################################################################################################
#                                                                                                                                                                                                 #
#                                                                                  Constants & Variables                                                                                          #
#                                                                                                                                                                                                 #
###################################################################################################################################################################################################

WHIPTAIL_TITLE="JustInCase Installation"
NOMAD_DIR="/opt/justincase"
# JustInCase: the compose file + helper scripts ("bundled files") are copied from the directory this
# script lives in (repo-on-device flow). When they are not there, e.g. the single-curl install
#   curl -fsSL https://raw.githubusercontent.com/iamernie/JustInCase/main/install/install_nomad.sh | sudo bash
# they are fetched from JIC_RAW_BASE_URL into a temp dir instead (see resolve_bundled_files).
JIC_RAW_BASE_URL="${JIC_RAW_BASE_URL:-https://raw.githubusercontent.com/iamernie/JustInCase/main/install}"
JIC_CURL_INSTALL_CMD="curl -fsSL ${JIC_RAW_BASE_URL}/install_nomad.sh | sudo bash"
BUNDLED_FILES=(management_compose.yaml start_nomad.sh stop_nomad.sh update_nomad.sh fallback-hotspot/jic-fallback-hotspot.py fallback-hotspot/justincase-fallback-hotspot.service)
# BASH_SOURCE[0] is empty when bash reads the script from stdin (curl | bash) and a pipe path
# (/dev/fd/N) under bash <(curl ...); only a regular file has a usable sibling directory.
INSTALL_SCRIPT_FILE="${BASH_SOURCE[0]:-}"
if [[ -n "$INSTALL_SCRIPT_FILE" && -f "$INSTALL_SCRIPT_FILE" ]]; then
  INSTALL_SRC_DIR="$(cd "$(dirname "$INSTALL_SCRIPT_FILE")" && pwd)"
else
  INSTALL_SRC_DIR=''
fi
bundled_files_mode='local'   # local | fetched
fetched_files_dir=''
# Default paths for the repo-on-device flow; check_bundled_files re-points them (or fetches).
MANAGEMENT_COMPOSE_FILE_SRC="${INSTALL_SRC_DIR}/management_compose.yaml"
START_SCRIPT_SRC="${INSTALL_SRC_DIR}/start_nomad.sh"
STOP_SCRIPT_SRC="${INSTALL_SRC_DIR}/stop_nomad.sh"
UPDATE_SCRIPT_SRC="${INSTALL_SRC_DIR}/update_nomad.sh"
script_option_debug='true'
accepted_terms='false'
local_ip_address=''
preflight_compose_file=''
# JustInCase: optional data drive (USB SSD) that holds /opt/justincase + Docker's data-root.
data_mount_point='/mnt/justincase-data'
DATA_DRIVE_MIN_BYTES=$((4 * 1024 * 1024 * 1024))
FSTAB_FILE='/etc/fstab'
DOCKER_DAEMON_JSON='/etc/docker/daemon.json'
DOCKER_DATA_DRIVE_DROPIN='/etc/systemd/system/docker.service.d/justincase-data-drive.conf'
data_drive_dev=''
data_drive_type=''
data_drive_fstype=''
data_drive_desc=''
# JustInCase: optional Raspberry Pi preparation (offered right after the data-drive step).
PI_MODEL_FILE='/proc/device-tree/model'
PROC_SWAPS='/proc/swaps'
BOOT_CONFIG_TXT=''   # detected at runtime: /boot/firmware/config.txt (Bookworm+) or /boot/config.txt
PI_GPU_MEM_MB=16
ZRAM_GENERATOR_CONF='/etc/systemd/zram-generator.conf'
JOURNALD_DROPIN='/etc/systemd/journald.conf.d/90-justincase-volatile.conf'
JOURNALD_RUNTIME_MAX='64M'
NESPI_UDEV_RULE='/etc/udev/rules.d/70-justincase-nespi-reset.rules'
# RetroFlag NESPi 4 board: POWER switch on GPIO3 (low = off), RESET on GPIO2 (low = pressed),
# power-enable on GPIO4 (high = "Pi is running", the board cuts power once it drops), LED on GPIO14.
NESPI_CONFIG_LINES=(
  'dtoverlay=gpio-shutdown,gpio_pin=3,active_low=1,gpio_pull=up'
  'dtoverlay=gpio-poweroff,gpiopin=4,active_low=1'
  'dtoverlay=gpio-key,gpio=2,active_low=1,gpio_pull=up,keycode=408'
  'gpio=14=op,dh'
)
# systemd tags only KEY_POWER (116) gpio-keys as power switches; this lets logind see KEY_RESTART too.
NESPI_UDEV_RULE_LINE='SUBSYSTEM=="input", KERNEL=="event*", SUBSYSTEMS=="platform", ATTRS{keys}=="408", TAG+="power-switch"'
PI_PREP_STEPS=(update gpu swap logs nespi)
pi_prep_reboot_reasons=()
pi_prep_summary=()
# JustInCase: USB controller safety (Pi 4 VL805 xHCI). Set by eeprom_check.
eeprom_check_output=''
eeprom_check_state=''
# JustInCase: run log. Every run appends a header + everything printed (see start_install_log).
JIC_INSTALLER_VERSION='1.0.0'
JIC_INSTALL_LOG="${JIC_INSTALL_LOG:-/var/log/justincase-install.log}"
jic_log_active='false'
jic_log_start_line=0
jic_log_tee_pid=''
jic_log_tty=''        # where whiptail draws while output is tee'd (/dev/tty); empty = unchanged
jic_term_out=''       # the terminal's stdout/stderr, saved before the tee replaces them
jic_term_err=''

###################################################################################################################################################################################################
#                                                                                                                                                                                                 #
#                                                                                           Functions                                                                                             #
#                                                                                                                                                                                                 #
###################################################################################################################################################################################################

header() {
  if [[ "${script_option_debug}" != 'true' ]]; then clear; clear; fi
  echo -e "${GREEN}#########################################################################${RESET}\\n"
}

header_red() {
  if [[ "${script_option_debug}" != 'true' ]]; then clear; clear; fi
  echo -e "${RED}#########################################################################${RESET}\\n"
}

banner() {
  echo ""
  echo -e "${GREEN}"
  cat <<'JIC_ART'
     _           _   ___        ____
    | |_   _ ___| |_|_ _|_ __  / ___|__ _ ___  ___
 _  | | | | / __| __|| || '_ \| |   / _` / __|/ _ \
| |_| | |_| \__ \ |_ | || | | | |__| (_| \__ \  __/
 \___/ \__,_|___/\__|___|_| |_|\____\__,_|___/\___|
JIC_ART
  echo -e "${RESET}"
  echo -e "${WHITE_R}          Offline by design. Ready for anything.${RESET}\n"
  echo -e "${WHITE_R}          Offline knowledge and education server for Raspberry Pi 4 (arm64), no AI Assistant${RESET}\n"
  echo -e "${GREEN}#########################################################################${RESET}\n"
}

# True when bash is reading this script from stdin (curl ... | sudo bash) rather than from a file.
installer_read_from_stdin() {
  [[ -z "$INSTALL_SCRIPT_FILE" ]]
}

current_uid() {
  echo "${EUID:-$(id -u)}"
}

# How to (re)run the installer correctly, for error messages.
rerun_hint() {
  if installer_read_from_stdin; then
    printf '%s' "$JIC_CURL_INSTALL_CMD"
  else
    printf 'sudo bash %s' "$(basename "$INSTALL_SCRIPT_FILE")"
  fi
}

check_has_sudo() {
  # Piped installs must run as root: every sudo inside would otherwise need a password prompt
  # while stdin is the script itself.
  if installer_read_from_stdin && [[ "$(current_uid)" -ne 0 ]]; then
    header_red
    echo -e "${RED}#${RESET} The piped installer must run as root. Pipe it into 'sudo bash', not 'bash':\\n"
    echo -e "${RED}#${RESET}   ${JIC_CURL_INSTALL_CMD}"
    exit 1
  fi
  if sudo -n true 2>/dev/null; then
    echo -e "${GREEN}#${RESET} User has sudo permissions.\\n"
  else
    echo "User does not have sudo permissions"
    header_red
    echo -e "${RED}#${RESET} This script requires sudo permissions to run. Please run the script with sudo.\\n"
    echo -e "${RED}#${RESET} For example: $(rerun_hint)"
    exit 1
  fi
}

check_is_bash() {
  if [[ -z "$BASH_VERSION" ]]; then
    header_red
    echo -e "${RED}#${RESET} This script requires bash to run. Please run the script using bash.\\n"
    echo -e "${RED}#${RESET} For example: $(rerun_hint)"
    exit 1
  fi
    echo -e "${GREEN}#${RESET} This script is running in bash.\\n"
}

check_is_debian_based() {
  if [[ ! -f /etc/debian_version ]]; then
    header_red
    echo -e "${RED}#${RESET} This script is designed to run on Debian-based systems only.\\n"
    echo -e "${RED}#${RESET} Please run this script on a Debian-based system and try again."
    exit 1
  fi
    echo -e "${GREEN}#${RESET} This script is running on a Debian-based system.\\n"
}

check_is_aarch64() {
  local arch
  arch="$(uname -m)"
  if [[ "${arch}" != "aarch64" && "${arch}" != "arm64" ]]; then
    header_red
    echo -e "${RED}#${RESET} Detected architecture '${arch}'. JustInCase targets the Raspberry Pi 4 (aarch64) only.\\n"
    echo -e "${RED}#${RESET} Install a 64-bit OS (e.g. Raspberry Pi OS Lite 64-bit) and try again."
    exit 1
  fi
  # A 64-bit kernel can run a 32-bit (armhf) userland; Docker would then pull the wrong images.
  if command -v dpkg &> /dev/null && [[ "$(dpkg --print-architecture)" != "arm64" ]]; then
    header_red
    echo -e "${RED}#${RESET} Kernel is ${arch} but the userland is '$(dpkg --print-architecture)'. JustInCase needs a 64-bit (arm64) OS image."
    exit 1
  fi
  echo -e "${GREEN}#${RESET} Architecture check passed (${arch}).\\n"
}

# Points the *_SRC paths at DIR (the script's own directory, or the fetch temp dir).
set_bundled_file_paths() {
  local dir="$1"
  MANAGEMENT_COMPOSE_FILE_SRC="${dir}/management_compose.yaml"
  START_SCRIPT_SRC="${dir}/start_nomad.sh"
  STOP_SCRIPT_SRC="${dir}/stop_nomad.sh"
  UPDATE_SCRIPT_SRC="${dir}/update_nomad.sh"
}

# Prints how many of BUNDLED_FILES exist in DIR (0 for an empty DIR).
count_bundled_files_in() {
  local dir="$1" f n=0
  if [[ -n "$dir" ]]; then
    for f in "${BUNDLED_FILES[@]}"; do
      [[ -f "${dir}/${f}" ]] && n=$((n + 1))
    done
  fi
  echo "$n"
}

# Removes everything the installer created in /tmp and closes the run log. Registered as the EXIT trap.
cleanup_on_exit() {
  local rc=$?
  stop_pull_indicator
  [[ -n "$jic_pull_raw_file" ]] && rm -f "$jic_pull_raw_file"
  cleanup_preflight_compose_file
  if [[ -n "$fetched_files_dir" && -d "$fetched_files_dir" ]]; then
    rm -rf "$fetched_files_dir"
  fi
  finish_install_log "$rc"
}

###################################################################################################
# JustInCase: run log. From right after the root checks, stdout + stderr go to the terminal AND
# to $JIC_INSTALL_LOG (colour codes stripped), so crash-guard stops, failures and successes all
# leave a file to review. whiptail draws on /dev/tty directly (whiptail_tty), so dialogs never
# land in the log; read prompts are unaffected (stdin is never touched). No log = warn and go on.
###################################################################################################

# Removes terminal escape sequences (colours, clear) so the log reads cleanly in any editor.
strip_ansi() {
  sed -u -e 's/\x1b\[[0-9;?]*[A-Za-z]//g' -e 's/\x1b[()][A-Za-z0-9]//g' -e 's/\r$//'
}

install_log_header() {
  local invocation version commit model
  if installer_read_from_stdin; then
    invocation="piped (curl ... | sudo bash), companion files from ${JIC_RAW_BASE_URL}"
  else
    invocation="local (bash ${INSTALL_SRC_DIR}/$(basename "$INSTALL_SCRIPT_FILE"))"
  fi
  (( $# > 0 )) && invocation+=" args: $*"
  version="installer ${JIC_INSTALLER_VERSION}"
  if [[ -n "$INSTALL_SRC_DIR" ]] && command -v git &> /dev/null &&
     commit="$(git -C "$INSTALL_SRC_DIR" -c safe.directory='*' rev-parse --short HEAD 2>/dev/null)"; then
    version+=", git ${commit}"
  fi
  model="$(tr -d '\0' 2>/dev/null < "$PI_MODEL_FILE")"
  echo '========================================================================'
  echo "JustInCase install run started $(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo "Invocation: ${invocation}"
  echo "Version:    ${version}"
  echo "Host:       $(hostname 2>/dev/null) | $(uname -srm)${model:+ | ${model}}"
  echo "User:       $(id -un 2>/dev/null) (uid $(current_uid))${SUDO_USER:+ via sudo from ${SUDO_USER}}"
  echo '========================================================================'
}

start_install_log() {
  if ! { : >> "$JIC_INSTALL_LOG"; } 2>/dev/null; then
    echo -e "${YELLOW}#${RESET} Could not write the install log ${JIC_INSTALL_LOG}; continuing without a log file (run the installer as root to get one).\\n"
    return 0
  fi
  jic_log_start_line="$(wc -l < "$JIC_INSTALL_LOG")"
  install_log_header "$@" >> "$JIC_INSTALL_LOG"
  exec {jic_term_out}>&1 {jic_term_err}>&2
  # tee ignores Ctrl-C so it outlives the installer and the last lines still reach both outputs;
  # the outer subshell waits for the log writer, so finish_install_log sees a complete file.
  exec > >(trap '' INT; tee >(strip_ansi >> "$JIC_INSTALL_LOG"); wait "$!") 2>&1
  jic_log_tee_pid=$!
  jic_log_active='true'
  if { : > /dev/tty; } 2>/dev/null; then jic_log_tty='/dev/tty'; fi
  trap cleanup_on_exit EXIT
  echo -e "${GREEN}#${RESET} Logging this run to ${JIC_INSTALL_LOG}\\n"
}

# Called from the EXIT trap: restores the terminal, lets the tee drain, closes the run with a
# footer and prints one line saying where the log is.
finish_install_log() {
  local rc="${1:-0}" end colour="$GREEN"
  [[ "$jic_log_active" == 'true' ]] || return 0
  jic_log_active='false'
  exec 1>&"$jic_term_out" 2>&"$jic_term_err"
  wait "$jic_log_tee_pid" 2>/dev/null
  echo "==== run ended $(date '+%Y-%m-%d %H:%M:%S %Z'), exit code ${rc} ====" >> "$JIC_INSTALL_LOG"
  echo >> "$JIC_INSTALL_LOG"
  end="$(wc -l < "$JIC_INSTALL_LOG")"
  (( rc == 0 )) || colour="$YELLOW"
  echo -e "${colour}#${RESET} Install log: ${JIC_INSTALL_LOG} ($((end - jic_log_start_line)) lines from this run, starting at line $((jic_log_start_line + 1)))"
}

# whiptail draws its dialog on stdout and writes menu/input answers to stderr. While the run log
# tees stdout, the dialog is drawn on the terminal itself instead (real screen size, nothing in
# the log); answers keep flowing through the caller's own fd swap (3>&1 1>&2 2>&3) unchanged.
whiptail_tty() {
  if [[ -n "$jic_log_tty" ]]; then
    whiptail "$@" >> "$jic_log_tty"
  else
    whiptail "$@"
  fi
}

# Downloads URL to DEST with curl (or wget). Fails on HTTP errors and on an empty body.
fetch_url_to_file() {
  local url="$1" dest="$2"
  if command -v curl &> /dev/null; then
    curl -fsSL --retry 3 --connect-timeout 15 -o "$dest" "$url" || return 1
  elif command -v wget &> /dev/null; then
    wget -q --tries=3 --timeout=15 -O "$dest" "$url" || return 1
  else
    return 1
  fi
  [[ -s "$dest" ]]
}

# Fetches every bundled file from JIC_RAW_BASE_URL into a fresh temp dir and points the *_SRC
# paths at it. Exits loudly on the first failure (the temp dir is removed by the EXIT trap).
fetch_bundled_files() {
  local f url
  if ! command -v curl &> /dev/null && ! command -v wget &> /dev/null; then
    header_red
    echo -e "${RED}#${RESET} The installer's companion files are not next to it, and neither curl nor wget is installed to fetch them."
    echo -e "${RED}#${RESET} Install curl (sudo apt-get install -y curl) and run again: ${JIC_CURL_INSTALL_CMD}"
    exit 1
  fi
  if ! fetched_files_dir="$(mktemp -d "${TMPDIR:-/tmp}/justincase-install.XXXXXX")"; then
    echo -e "${RED}#${RESET} Could not create a temporary directory for the installer's companion files."
    exit 1
  fi
  trap cleanup_on_exit EXIT
  mkdir -p "${fetched_files_dir}/fallback-hotspot"   # JustInCase: BUNDLED_FILES has entries in this subdirectory
  echo -e "${YELLOW}#${RESET} Companion files not found next to the installer; fetching them from ${JIC_RAW_BASE_URL} ...\\n"
  for f in "${BUNDLED_FILES[@]}"; do
    url="${JIC_RAW_BASE_URL}/${f}"
    if ! fetch_url_to_file "$url" "${fetched_files_dir}/${f}"; then
      header_red
      echo -e "${RED}#${RESET} Failed to download ${url}"
      echo -e "${RED}#${RESET} Check the Pi's internet connection and DNS (try: curl -fsSI ${url}), then run again."
      echo -e "${RED}#${RESET} Nothing has been installed or changed yet."
      exit 1
    fi
    echo -e "${GREEN}#${RESET}   fetched ${f}"
  done
  bundled_files_mode='fetched'
  set_bundled_file_paths "$fetched_files_dir"
  echo -e "\\n${GREEN}#${RESET} Companion files downloaded.\\n"
}

# Local mode (all bundled files next to the script) is preferred and unchanged. With none of them
# there (piped install, or a lone downloaded script) they are fetched. A partial set means a broken
# checkout, which is reported rather than silently papered over with files from main.
check_bundled_files() {
  local present f
  present="$(count_bundled_files_in "$INSTALL_SRC_DIR")"
  if (( present == ${#BUNDLED_FILES[@]} )); then
    bundled_files_mode='local'
    set_bundled_file_paths "$INSTALL_SRC_DIR"
    return 0
  fi
  if (( present == 0 )); then
    fetch_bundled_files
    return 0
  fi
  for f in "${BUNDLED_FILES[@]}"; do
    if [[ ! -f "${INSTALL_SRC_DIR}/${f}" ]]; then
      echo -e "${RED}#${RESET} Missing bundled file: ${INSTALL_SRC_DIR}/${f}"
    fi
  done
  echo -e "${RED}#${RESET} The install/ directory next to this script is incomplete. Restore it (git checkout -- install/) or use: ${JIC_CURL_INSTALL_CMD}"
  exit 1
}

ensure_dependencies_installed() {
  local missing_deps=()

  # Check for curl
  if ! command -v curl &> /dev/null; then
    missing_deps+=("curl")
  fi

  # Check for gpg (upstream needed it for the NVIDIA keyring; JustInCase keeps it to stay close to upstream)
  if ! command -v gpg &> /dev/null; then
    missing_deps+=("gpg")
  fi

  # Check for whiptail (JustInCase: used by the data-drive dialogs)
  if ! command -v whiptail &> /dev/null; then
    missing_deps+=("whiptail")
  fi

  if [[ ${#missing_deps[@]} -gt 0 ]]; then
    echo -e "${YELLOW}#${RESET} Installing required dependencies: ${missing_deps[*]}...\\n"
    sudo apt-get update
    sudo apt-get install -y "${missing_deps[@]}"

    # Verify installation
    for dep in "${missing_deps[@]}"; do
      if ! command -v "$dep" &> /dev/null; then
        echo -e "${RED}#${RESET} Failed to install $dep. Please install it manually and try again."
        exit 1
      fi
    done
    echo -e "${GREEN}#${RESET} Dependencies installed successfully.\\n"
  else
    echo -e "${GREEN}#${RESET} All required dependencies are already installed.\\n"
  fi
}

check_is_debug_mode(){
  # Check if the script is being run in debug mode
  if [[ "${script_option_debug}" == 'true' ]]; then
    echo -e "${YELLOW}#${RESET} Debug mode is enabled, the script will not clear the screen...\\n"
  else
    clear; clear
  fi
}

generateRandomPass() {
  local length="${1:-32}"  # Default to 32
  local password
  
  # Generate random password using /dev/urandom
  password=$(tr -dc 'A-Za-z0-9' < /dev/urandom | head -c "$length")
  
  echo "$password"
}

ensure_docker_installed() {
  if ! command -v docker &> /dev/null; then
    echo -e "${YELLOW}#${RESET} Docker not found. Installing Docker...\\n"
    
    # Update package database
    sudo apt-get update
    
    # Install prerequisites
    sudo apt-get install -y ca-certificates curl
    
    # Create directory for keyrings
    # sudo install -m 0755 -d /etc/apt/keyrings
    
    # # Download Docker's official GPG key
    # sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
    # sudo chmod a+r /etc/apt/keyrings/docker.asc

    # # Add the repository to Apt sources
    # echo \
    #   "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian \
    #   $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
    #   sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

    # # Update the package database with the Docker packages from the newly added repo
    # sudo apt-get update

    # # Install Docker packages
    # sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

    # Download the Docker convenience script (JustInCase: to a temp file, not into the repo checkout)
    local get_docker_script
    get_docker_script="$(mktemp)"
    curl -fsSL https://get.docker.com -o "$get_docker_script"

    # Run the Docker installation script
    sudo sh "$get_docker_script"
    rm -f "$get_docker_script"

    # Check if Docker was installed successfully
    if ! command -v docker &> /dev/null; then
      echo -e "${RED}#${RESET} Docker installation failed. Please check the logs and try again."
      exit 1
    fi
    
    echo -e "${GREEN}#${RESET} Docker installation completed.\\n"
  else
    echo -e "${GREEN}#${RESET} Docker is already installed.\\n"
    
    # Check if Docker service is running
    if ! systemctl is-active --quiet docker; then
      echo -e "${YELLOW}#${RESET} Docker is installed but not running. Attempting to start Docker...\\n"
      sudo systemctl start docker
      if ! systemctl is-active --quiet docker; then
        echo -e "${RED}#${RESET} Failed to start Docker. Please check the Docker service status and try again."
        exit 1
      else
        echo -e "${GREEN}#${RESET} Docker service started successfully.\\n"
      fi
    else
      echo -e "${GREEN}#${RESET} Docker service is already running.\\n"
    fi
  fi
}

check_docker_compose() {
  # Check if 'docker compose' (v2 plugin) is available
  if ! docker compose version &>/dev/null; then
    echo -e "${RED}#${RESET} Docker Compose v2 is not installed or not available as a Docker plugin."
    echo -e "${YELLOW}#${RESET} This script requires 'docker compose' (v2), not 'docker-compose' (v1)."
    echo -e "${YELLOW}#${RESET} Please read the Docker documentation at https://docs.docker.com/compose/install/ for instructions on how to install Docker Compose v2."
    exit 1
  fi
}

get_install_confirmation(){
  echo -e "${YELLOW}#${RESET} This script will install JustInCase and its dependencies on your machine."
  echo -e "${YELLOW}#${RESET} If you already have JustInCase installed with customized config or data, please be aware that running this installation script may overwrite existing files and configurations. It is highly recommended to back up any important data/configs before proceeding."
  read -p "Are you sure you want to continue? (y/N): " choice
  case "$choice" in
    y|Y )
      echo -e "${GREEN}#${RESET} User chose to continue with the installation."
      ;;
    * )
      echo "User chose not to continue with the installation."
      exit 0
      ;;
  esac
}

accept_terms() {
  printf "\n\n"
  echo "License Agreement & Terms of Use"
  echo "__________________________"
  printf "\n\n"
  echo "JustInCase (a personal fork of Project NOMAD) is licensed under the Apache License 2.0. The full license can be found at https://www.apache.org/licenses/LICENSE-2.0 or in the LICENSE file of this repository."
  printf "\n"
  echo "By accepting this agreement, you acknowledge that you have read and understood the terms and conditions of the Apache License 2.0 and agree to be bound by them while using JustInCase"
  echo -e "\n\n"
  read -p "I have read and accept License Agreement & Terms of Use (y/N)? " choice
  case "$choice" in
    y|Y )
      accepted_terms='true'
      ;;
    * )
      echo "License Agreement & Terms of Use not accepted. Installation cannot continue."
      exit 1
      ;;
  esac
}

# JustInCase: the compose project was renamed from the upstream name. If containers from a
# previous (old-named) install are still running, remove them so the renamed stack can bind
# the same ports. Data is bind-mounted under /opt/justincase and is not touched.
cleanup_legacy_project_containers() {
  local legacy_ids
  legacy_ids=$(sudo docker ps -aq --filter "label=com.docker.compose.project=project-nomad" 2>/dev/null || true)
  if [[ -n "$legacy_ids" ]]; then
    echo -e "${YELLOW}#${RESET} Removing containers from a previous old-named install (your data in ${NOMAD_DIR} is kept)...\n"
    echo "$legacy_ids" | xargs sudo docker rm -f >/dev/null 2>&1 || true
  fi
}

create_nomad_directory(){
  # Ensure the main installation directory exists
  if [[ ! -d "$NOMAD_DIR" ]]; then
    echo -e "${YELLOW}#${RESET} Creating directory for JustInCase at $NOMAD_DIR...\\n"
    sudo mkdir -p "$NOMAD_DIR"
    sudo chown "$(whoami):$(whoami)" "$NOMAD_DIR"

    echo -e "${GREEN}#${RESET} Directory created successfully.\\n"
  else
    echo -e "${GREEN}#${RESET} Directory $NOMAD_DIR already exists.\\n"
  fi

  # Also ensure the directory has a /storage/logs/ subdirectory
  sudo mkdir -p "${NOMAD_DIR}/storage/logs"

  # Create a admin.log file in the logs directory
  sudo touch "${NOMAD_DIR}/storage/logs/admin.log"
}

download_management_compose_file() {
  local compose_file_path="${NOMAD_DIR}/compose.yml"
  local source_file="${1:-}"

  echo -e "${YELLOW}#${RESET} Copying docker-compose file for management...\\n"
  if [[ -n "$source_file" ]]; then
    # Redirection rather than cp so the file keeps the umask-derived mode that
    # the bundled-copy path below produces; cp would copy the temp file's 0600 instead.
    if ! cat "$source_file" > "$compose_file_path"; then
      echo -e "${RED}#${RESET} Failed to copy the preflighted docker compose file."
      exit 1
    fi
  elif ! cat "$MANAGEMENT_COMPOSE_FILE_SRC" > "$compose_file_path"; then
    echo -e "${RED}#${RESET} Failed to copy the bundled docker compose file from ${MANAGEMENT_COMPOSE_FILE_SRC}."
    exit 1
  fi
  echo -e "${GREEN}#${RESET} Docker compose file copied successfully to $compose_file_path.\\n"

  local app_key=$(generateRandomPass)
  local db_root_password=$(generateRandomPass)
  local db_user_password=$(generateRandomPass)

  # If MySQL data directory exists from a previous install attempt, remove it.
  # MySQL only initializes credentials on first startup when the data dir is empty.
  # If stale data exists, MySQL ignores the new passwords above and uses the old ones,
  # causing "Access denied" errors when the admin container tries to connect.
  if [[ -d "${NOMAD_DIR}/mysql" ]]; then
    echo -e "${YELLOW}#${RESET} Removing existing MySQL data directory to ensure credentials match...\\n"
    sudo rm -rf "${NOMAD_DIR}/mysql"
  fi

  # Inject dynamic env values into the compose file
  echo -e "${YELLOW}#${RESET} Configuring docker-compose file env variables...\\n"
  sed -i "s|URL=replaceme|URL=http://${local_ip_address}:8080|g" "$compose_file_path"
  sed -i "s|APP_KEY=replaceme|APP_KEY=${app_key}|g" "$compose_file_path"
  
  sed -i "s|DB_PASSWORD=replaceme|DB_PASSWORD=${db_user_password}|g" "$compose_file_path"
  sed -i "s|MYSQL_ROOT_PASSWORD=replaceme|MYSQL_ROOT_PASSWORD=${db_root_password}|g" "$compose_file_path"
  sed -i "s|MYSQL_PASSWORD=replaceme|MYSQL_PASSWORD=${db_user_password}|g" "$compose_file_path"
  
  echo -e "${GREEN}#${RESET} Docker compose file configured successfully.\\n"
}

download_helper_scripts() {
  local start_script_path="${NOMAD_DIR}/start.sh"
  local stop_script_path="${NOMAD_DIR}/stop.sh"
  local update_script_path="${NOMAD_DIR}/update.sh"

  echo -e "${YELLOW}#${RESET} Copying helper scripts...\\n"
  if ! cp "$START_SCRIPT_SRC" "$start_script_path"; then
    echo -e "${RED}#${RESET} Failed to copy the bundled start script from ${START_SCRIPT_SRC}."
    exit 1
  fi
  chmod +x "$start_script_path"

  if ! cp "$STOP_SCRIPT_SRC" "$stop_script_path"; then
    echo -e "${RED}#${RESET} Failed to copy the bundled stop script from ${STOP_SCRIPT_SRC}."
    exit 1
  fi
  chmod +x "$stop_script_path"

  if ! cp "$UPDATE_SCRIPT_SRC" "$update_script_path"; then
    echo -e "${RED}#${RESET} Failed to copy the bundled update script from ${UPDATE_SCRIPT_SRC}."
    exit 1
  fi
  chmod +x "$update_script_path"

  echo -e "${GREEN}#${RESET} Helper scripts copied successfully to $start_script_path, $stop_script_path, and $update_script_path.\\n"
}

# JustInCase: Fallback Hotspot host agent (install/fallback-hotspot/). Creates the channel directory
# the admin container bind-mounts at /app/net-shared (root-owned like ${NOMAD_DIR}/storage; the
# admin container runs as root), copies the agent + unit and enables the unit. Optional feature:
# failures warn and the install goes on. Re-runs overwrite the files and restart the unit; net-shared
# and its config.json are never removed or reset.
setup_fallback_hotspot() {
  local src_dir agent_dir="${NOMAD_DIR}/fallback-hotspot" shared_dir="${NOMAD_DIR}/net-shared"
  local unit_name='justincase-fallback-hotspot'
  local unit_dst="/etc/systemd/system/${unit_name}.service"
  local was_installed='false'
  src_dir="$(dirname "$MANAGEMENT_COMPOSE_FILE_SRC")/fallback-hotspot"

  echo -e "${YELLOW}#${RESET} Installing the fallback hotspot agent...\\n"
  if ! sudo install -d -m 750 -o root -g root "$shared_dir"; then
    echo -e "${YELLOW}#${RESET} Could not create ${shared_dir}; skipping the fallback hotspot agent.\\n"
    return 0
  fi
  if ! sudo test -e "${shared_dir}/config.json"; then
    printf '{"mode":"off"}\n' | sudo tee "${shared_dir}/config.json" > /dev/null
    sudo chown root:root "${shared_dir}/config.json"
    sudo chmod 640 "${shared_dir}/config.json"
  fi

  [[ -f "$unit_dst" ]] && was_installed='true'
  # Root-owned directory and files: a root unit must not run code the install user can edit.
  if ! sudo install -d -m 755 -o root -g root "$agent_dir" ||
     ! sudo install -m 755 -o root -g root "${src_dir}/jic-fallback-hotspot.py" "${agent_dir}/jic-fallback-hotspot.py" ||
     ! sudo install -m 644 -o root -g root "${src_dir}/${unit_name}.service" "${agent_dir}/${unit_name}.service"; then
    echo -e "${YELLOW}#${RESET} Failed to copy the fallback hotspot agent from ${src_dir}; skipping it.\\n"
    return 0
  fi

  if [[ ! -d /run/systemd/system ]] || ! command -v systemctl &> /dev/null; then
    echo -e "${YELLOW}#${RESET} systemd is not running here; the fallback hotspot agent was copied to ${agent_dir} but not enabled.\\n"
    return 0
  fi
  if [[ "$(current_uid)" -ne 0 ]] && ! sudo -n true 2>/dev/null; then
    echo -e "${YELLOW}#${RESET} Not running as root; the fallback hotspot agent was copied to ${agent_dir} but not enabled.\\n"
    return 0
  fi
  if ! sudo install -m 644 -o root -g root "${agent_dir}/${unit_name}.service" "$unit_dst" ||
     ! sudo systemctl daemon-reload ||
     ! sudo systemctl enable --now "$unit_name"; then
    echo -e "${YELLOW}#${RESET} Could not enable ${unit_name}; check: systemctl status ${unit_name}\\n"
    return 0
  fi
  if [[ "$was_installed" == 'true' ]]; then
    sudo systemctl restart "$unit_name" || echo -e "${YELLOW}#${RESET} Could not restart ${unit_name}; check: systemctl status ${unit_name}\\n"
  fi
  echo -e "${GREEN}#${RESET} Fallback hotspot agent installed (mode off; configure it in Settings > Fallback Hotspot)\\n"
}

###################################################################################################
# JustInCase: image pull presentation. Each image in the compose file is pulled on its own (same
# `docker compose pull`, same images, same pull policy). The terminal gets one status line per
# image, live progress bars while it downloads (see "Progress bars" below), and one "image ready"
# line; the pull's detail goes to the install log, never through the run-log tee. `up -d` then
# finds everything local (--quiet-pull keeps its always-policy re-check off the screen too).
###################################################################################################

JIC_PULL_TICK="${JIC_PULL_TICK:-1}"                       # seconds between indicator updates
JIC_PULL_HEARTBEAT_SECS="${JIC_PULL_HEARTBEAT_SECS:-30}"  # seconds between heartbeat lines (no terminal)
jic_pull_raw_file=''
jic_pull_indicator_pid=''

# Prints "<service> <image>" for every service with an image in a compose file, in file order.
compose_service_images() {
  awk '
    /^services:[[:space:]]*$/ { in_services = 1; next }
    in_services && /^[^[:space:]#]/ { in_services = 0 }
    in_services && /^  [A-Za-z0-9._-]+:[[:space:]]*$/ { svc = $1; sub(/:$/, "", svc); next }
    in_services && svc != "" && /^    image:[[:space:]]*[^[:space:]]/ {
      img = $0
      sub(/^    image:[[:space:]]*/, "", img); sub(/[[:space:]]+#.*$/, "", img); sub(/[[:space:]]*$/, "", img)
      gsub(/["\047]/, "", img)
      print svc, img; svc = ""
    }
  ' "$1"
}

# 1900000000 -> "1.9 GB" (decimal units, as `docker images` shows them).
format_bytes() {
  awk -v b="$1" 'BEGIN { if (b >= 1e9) printf "%.1f GB", b / 1e9; else if (b >= 1e6) printf "%d MB", b / 1e6 + 0.5; else printf "%d KB", b / 1e3 + 0.5 }'
}

# 192 -> "3m12s", 45 -> "45s".
format_elapsed() {
  local s="$1"
  if (( s >= 60 )); then printf '%dm%02ds' $((s / 60)) $((s % 60)); else printf '%ds' "$s"; fi
}

# Reads raw `docker compose pull` output and prints "<done>/<total> layers" (a layer is done once
# it is "Pull complete" or "Already exists"). Prints nothing if no layer lines are recognisable,
# so the indicator falls back to elapsed time only.
pull_layer_progress() {
  awk '
    {
      id = ""
      if (length($1) == 12 && $1 ~ /^[0-9a-f]+$/) id = $1
      else if (length($2) == 12 && $2 ~ /^[0-9a-f]+$/) id = $2
      if (id == "") next
      if (!(id in seen)) { seen[id] = 1; total++ }
      if (($0 ~ /Pull complete/ || $0 ~ /Already exists/) && !(id in done)) { done[id] = 1; finished++ }
    }
    END { if (total > 0) printf "%d/%d layers", finished, total }
  ' "$1" 2>/dev/null
}

# Where the live indicator is drawn: the terminal device while the run log tees stdout (so it never
# reaches the log), or stdout when that is a terminal and no log is active. Empty = no terminal:
# print a plain heartbeat line every JIC_PULL_HEARTBEAT_SECS instead.
pull_indicator_target() {
  if [[ "$jic_log_active" == 'true' ]]; then
    printf '%s' "$jic_log_tty"
  elif [[ -t 1 ]]; then
    printf '%s' /dev/stdout
  fi
}

# Background loop: "#   | pulling... 1m42s, 6/11 layers" redrawn in place on TARGET, or a
# "still pulling" line every heartbeat period. Exits by itself if the installer dies.
pull_indicator_loop() {
  local svc="$1" raw="$2" target="$3" parent="$4" start=$SECONDS last_beat=$SECONDS spin='|/-\' n=0 elapsed progress
  while kill -0 "$parent" 2>/dev/null; do
    sleep "$JIC_PULL_TICK"
    elapsed="$(format_elapsed $((SECONDS - start)))"
    progress="$(pull_layer_progress "$raw")"
    if [[ -n "$target" ]]; then
      printf '\r\033[K#   %s pulling... %s%s' "${spin:n++ % 4:1}" "$elapsed" "${progress:+, ${progress}}" >> "$target" 2>/dev/null
    elif (( SECONDS - last_beat >= JIC_PULL_HEARTBEAT_SECS )); then
      last_beat=$SECONDS
      echo "#   still pulling ${svc}... ${elapsed} elapsed${progress:+, ${progress}}"
    fi
  done
}

# Stops the indicator and clears its line (also called from the exit handler on Ctrl-C/failure).
stop_pull_indicator() {
  local target
  [[ -n "$jic_pull_indicator_pid" ]] || return 0
  kill "$jic_pull_indicator_pid" 2>/dev/null
  wait "$jic_pull_indicator_pid" 2>/dev/null
  jic_pull_indicator_pid=''
  target="$(pull_indicator_target)"
  [[ -n "$target" ]] && printf '\r\033[K' >> "$target" 2>/dev/null
  return 0
}

###################################################################################################
# Progress bars. With a terminal to draw on, each image's pull shows live bars there and nothing
# of it passes through the run-log tee:
#   native - docker's own bars (`docker compose --progress tty`, compose v2.17+). Docker's stdout
#            is the terminal so it sizes the bars to it; its stderr (the bar stream) is copied to
#            the terminal and, condensed (pull_log_condense), to the log.
#   bar    - compose without --progress: plain pull output, one installer-drawn bar (render_pull_bar),
#            raw lines to the log.
#   plain  - no terminal: raw output to the log, "still pulling" heartbeat lines (the indicator loop).
# JIC_PULL_PROGRESS=native|bar|plain forces a mode; auto (default) picks as above.
###################################################################################################

JIC_PULL_PROGRESS="${JIC_PULL_PROGRESS:-auto}"
JIC_PULL_BAR_TICK="${JIC_PULL_BAR_TICK:-1}"   # max seconds between bar redraws (heartbeat)

pull_progress_mode() {
  local target="$1"
  case "$JIC_PULL_PROGRESS" in
    native|bar|plain) echo "$JIC_PULL_PROGRESS"; return 0 ;;
  esac
  if [[ -z "$target" ]]; then
    echo plain
  elif sudo docker compose --help 2>/dev/null | grep -q -- '--progress'; then
    echo native
  else
    echo bar
  fi
}

# Docker's tty stream is a full redraw every ~100 ms. For the log: escape codes, spinners and
# braille bars removed, and a line written only when an image's or layer's status changes
# ("Downloading", "Extracting", "Pull complete", "Pulled", "Error ..."), so a long pull costs a few
# lines per layer instead of thousands of near-identical frames. Other lines (the "Pulling 0/1"
# header, daemon errors) are written once each.
pull_log_condense() {
  LC_ALL=C awk -v services="$1" '
    BEGIN { n = split(services, s, /[ \n]+/); for (i = 1; i <= n; i++) if (s[i] != "") is_service[s[i]] = 1 }
    function handle(line,   nf, f, i, key, sig, out) {
      nf = split(line, f, /[ \t]+/)
      key = ""; sig = ""; out = ""
      for (i = 1; i <= nf; i++) {
        if (f[i] == "" || f[i] ~ /[^ -~]/) continue       # spinners, ticks, braille bars
        if (key == "" && f[i] !~ /[A-Za-z0-9]/) continue    # "[+]"
        out = out (out == "" ? "" : " ") f[i]
        if (key == "") { key = f[i]; continue }
        if (f[i] ~ /^[A-Za-z]+:?$/) sig = sig " " f[i]
      }
      if (key == "") return
      if (!(key in is_service) && key !~ /^[0-9a-f]{12}$/) sig = out
      if ((key in seen) && seen[key] == sig) return
      seen[key] = sig
      print out
      fflush()
    }
    {
      gsub(/\033\[[0-9;?]*[A-Za-z]/, ""); gsub(/\033[()][A-Za-z0-9]/, "")
      n = split($0, parts, /\r/)
      for (p = 1; p <= n; p++) handle(parts[p])
    }
  '
}

# Sets REPLY to SIZE+UNIT ("12.3" "MB") in kB, integer math only.
pull_size_kb() {
  local num="$1" unit="$2" int frac=0 tenths
  int="${num%%.*}"
  if [[ "$num" == *.* ]]; then frac="${num#*.}"; frac="${frac:0:1}"; fi
  tenths=$(( 10#${int:-0} * 10 + 10#${frac:-0} ))
  case "$unit" in
    GB) REPLY=$(( tenths * 100000 )) ;;
    MB) REPLY=$(( tenths * 100 )) ;;
    kB|KB) REPLY=$(( tenths / 10 )) ;;
    *) REPLY=$(( tenths / 10000 )) ;;
  esac
}

# Fallback bar: reads one image's plain `docker compose pull` output on stdin, passes every line
# (escape codes removed) to stdout for the log, and redraws one bar on TERM_FD on every line and at
# least every JIC_PULL_BAR_TICK seconds (spinner + elapsed time), so a slow layer never looks
# frozen. Each layer counts half for its download and half for its extraction; the bar never moves
# backwards. Clears its line at the end.
render_pull_bar() {
  local term_fd="$1" svc="$2" line rc id rest num sum count pct=0 shown=0 tick=0 width=30 hashes dashes
  local -A layer_pct=()
  local spin='|/-\' start=$SECONDS re_size='([0-9.]+)([kKMG]?B)/([0-9.]+)([kKMG]?B)' esc=$'\033' cr=$'\r'
  while :; do
    if IFS= read -r -t "$JIC_PULL_BAR_TICK" line; then rc=0; else rc=$?; fi
    if (( rc == 0 )) || [[ -n "$line" ]]; then
      while [[ "$line" =~ ${esc}\[[0-9\;?]*[A-Za-z] ]]; do line="${line/"${BASH_REMATCH[0]}"/}"; done
      line="${line//${cr}/}"
      printf '%s\n' "$line"
      read -r id rest <<< "$line"
      if [[ "$id" =~ ^[0-9a-f]{12}$ ]]; then
        case "$rest" in
          'Already exists'*|'Pull complete'*) layer_pct[$id]=100 ;;
          'Download complete'*|'Verifying Checksum'*) layer_pct[$id]=50 ;;
          Downloading*|Extracting*)
            if [[ "$rest" =~ $re_size ]]; then
              pull_size_kb "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"; num=$REPLY
              pull_size_kb "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"
              if (( REPLY > 0 )); then num=$(( num * 50 / REPLY )); else num=0; fi
              (( num > 50 )) && num=50
              [[ "$rest" == Extracting* ]] && num=$(( num + 50 ))
              layer_pct[$id]=$num
            fi ;;
          *) [[ -n "${layer_pct[$id]:-}" ]] || layer_pct[$id]=0 ;;
        esac
      fi
    elif (( rc <= 128 )); then
      break   # end of the pull output
    fi
    sum=0; count=${#layer_pct[@]}
    for id in "${!layer_pct[@]}"; do sum=$(( sum + layer_pct[$id] )); done
    pct=0
    (( count > 0 )) && pct=$(( sum / count ))
    (( pct > shown )) && shown=$pct
    printf -v hashes '%*s' $(( shown * width / 100 )) ''
    printf -v dashes '%*s' $(( width - shown * width / 100 )) ''
    printf '\r\033[K#   %s [%s%s] %3d%%  %s %s' "$svc" "${hashes// /#}" "${dashes// /-}" "$shown" \
      "${spin:tick++ % 4:1}" "$(format_elapsed $((SECONDS - start)))" >&"$term_fd"
  done
  printf '\r\033[K' >&"$term_fd"
}

# Prints an echo -e style line. While bars are drawn straight on the terminal (pull_term), it goes
# straight there too, plus the log (colour stripped), so it cannot race the bars through the tee.
pull_say() {
  if [[ -n "$pull_term" ]]; then
    echo -e "$1" >&"$pull_term"
    echo -e "$1" | strip_ansi >> "$log_dest"
  else
    echo -e "$1"
  fi
}

pull_management_images() {
  local compose_file="${1:-${NOMAD_DIR}/compose.yml}" pairs=() pair svc image total i=0 rc start size log_dest=/dev/null
  local target mode pull_term=''
  mapfile -t pairs < <(compose_service_images "$compose_file")
  total=${#pairs[@]}
  (( total > 0 )) || return 0   # nothing recognisable: `up -d` pulls exactly as before
  local log_note=''
  if [[ "$jic_log_active" == 'true' ]]; then
    log_dest="$JIC_INSTALL_LOG"
    log_note='; the full docker output goes to the install log'
  fi

  target="$(pull_indicator_target)"
  mode="$(pull_progress_mode "$target")"
  [[ "$mode" != plain && -n "$target" ]] && exec {pull_term}>>"$target"
  [[ -n "$pull_term" ]] || mode=plain

  echo -e "${YELLOW}#${RESET} Downloading ${total} container images. On a first install this can take a while${log_note}.\\n"
  for pair in "${pairs[@]}"; do
    i=$((i + 1)); svc="${pair%% *}"; image="${pair#* }"
    pull_say "${YELLOW}#${RESET} Pulling ${svc} image (${i} of ${total})..."
    jic_pull_raw_file="$(mktemp)"
    echo "---- docker compose pull ${svc} (${image}), ${mode} display; the terminal shows progress bars / a summary ----" >> "$log_dest"
    start=$SECONDS
    # None of these touch stdout/stderr, so the run-log tee never sees the pull: bars are drawn
    # on the terminal fd, the log copy is appended straight to the log file.
    case "$mode" in
      native)
        { sudo docker compose --progress tty -p justincase -f "$compose_file" pull "$svc" 2>&1 >&"$pull_term"; } |
          tee -a "/dev/fd/${pull_term}" | pull_log_condense "$svc" | tee "$jic_pull_raw_file" >> "$log_dest"
        rc=${PIPESTATUS[0]} ;;
      bar)
        sudo docker compose -p justincase -f "$compose_file" pull "$svc" 2>&1 |
          render_pull_bar "$pull_term" "$svc" | tee "$jic_pull_raw_file" >> "$log_dest"
        rc=${PIPESTATUS[0]} ;;
      *)
        pull_indicator_loop "$svc" "$jic_pull_raw_file" "$target" "$$" &
        jic_pull_indicator_pid=$!
        sudo docker compose -p justincase -f "$compose_file" pull "$svc" 2>&1 | tee "$jic_pull_raw_file" | strip_ansi >> "$log_dest"
        rc=${PIPESTATUS[0]}
        stop_pull_indicator ;;
    esac
    echo "---- end of docker compose pull ${svc}, exit code ${rc} ----" >> "$log_dest"

    if (( rc != 0 )); then
      echo -e "${RED}#${RESET} Failed to download the ${svc} image (${image})."
      if [[ "$jic_log_active" == 'true' ]]; then
        echo -e "${RED}#${RESET} The raw docker error is in the install log: ${JIC_INSTALL_LOG} (search for \"docker compose pull ${svc}\")."
      else
        echo -e "${RED}#${RESET} Last lines from docker:"
        tail -n 15 "$jic_pull_raw_file" | strip_ansi | sed 's/^/    /'
      fi
      echo -e "${YELLOW}#${RESET} Check your network connection and try again. If the error is 'denied' or 'unauthorized' pulling ghcr.io/iamernie/justincase, make the GHCR packages public or run 'sudo docker login ghcr.io' first."
      rm -f "$jic_pull_raw_file"; jic_pull_raw_file=''
      exit 1
    fi
    rm -f "$jic_pull_raw_file"; jic_pull_raw_file=''

    size="$(sudo docker image inspect --format '{{.Size}}' "$image" 2>/dev/null)"
    [[ "$size" =~ ^[0-9]+$ ]] && size="$(format_bytes "$size"), " || size=''
    pull_say "${GREEN}#${RESET} ${svc} image ready (${size}$(format_elapsed $((SECONDS - start))))\\n"
  done
  [[ -n "$pull_term" ]] && exec {pull_term}>&-
  echo -e "${GREEN}#${RESET} All ${total} container images downloaded.\\n"
}

start_management_containers() {
  pull_management_images "${NOMAD_DIR}/compose.yml"
  echo -e "${YELLOW}#${RESET} Starting management containers using docker compose...\\n"
  cleanup_legacy_project_containers
  if ! sudo docker compose -p justincase -f "${NOMAD_DIR}/compose.yml" up -d --quiet-pull; then
    echo -e "${RED}#${RESET} Failed to start management containers. Please check the logs and try again."
    echo -e "${YELLOW}#${RESET} If the error is 'denied' or 'unauthorized' pulling ghcr.io/iamernie/justincase, make the GHCR packages public or run 'sudo docker login ghcr.io' first."
    exit 1
  fi
  echo -e "${GREEN}#${RESET} Management containers started successfully.\\n"
}

get_local_ip() {
  local_ip_address=$(hostname -I | awk '{print $1}')
  if [[ -z "$local_ip_address" ]]; then
    echo -e "${RED}#${RESET} Unable to determine local IP address. Please check your network configuration."
    exit 1
  fi
}

# Prints "<port> <protocol>" for every host port published by the compose file.
# Ranges such as "6333-6334:6333-6334" are expanded so each host port is checked.
get_published_management_ports() {
  local compose_file="$1"

  awk '
    /^[[:space:]]+ports:[[:space:]]*$/ { in_ports = 1; next }
    in_ports && /^[[:space:]]+-[[:space:]]*/ {
      value = $0
      sub(/^[[:space:]]+-[[:space:]]*"?/, "", value)
      sub(/"?[[:space:]]*(#.*)?$/, "", value)

      protocol = "tcp"
      if (value ~ /\//) {
        protocol = value
        sub(/^.*\//, "", protocol)
        sub(/\/.*$/, "", value)
      }

      count = split(value, parts, ":")
      if (count < 2) next
      host_ports = parts[count - 1]

      if (host_ports ~ /^[0-9]+-[0-9]+$/) {
        split(host_ports, bounds, "-")
        for (port = bounds[1]; port <= bounds[2]; port++) print port, protocol
      } else if (host_ports ~ /^[0-9]+$/) {
        print host_ports, protocol
      }
      next
    }
    in_ports && /^[[:space:]]+[[:alnum:]_-]+:/ { in_ports = 0 }
  ' "$compose_file" | sort -u -k1,1n -k2,2
}

get_propagation_mount_paths() {
  local compose_file="$1"

  awk '
    /:[^#]*:(ro,)?r?(shared|slave)(,|[[:space:]#]|$)/ {
      value = $0
      sub(/^[[:space:]]+-[[:space:]]*"?/, "", value)
      sub(/"?[[:space:]]*(#.*)?$/, "", value)
      sub(/:[^:]*:(ro,)?r?(shared|slave).*/, "", value)
      # Only host paths have mount propagation; a named volume is not inspectable.
      if (value ~ /^[\/.~]/) print value
    }
  ' "$compose_file" | sort -u
}

# Home directory Docker Compose expands "~" to. The management containers are
# started with `sudo docker compose`, so it is sudo's HOME, not the caller's.
compose_home_directory() {
  sudo sh -c 'printf "%s" "$HOME"' 2>/dev/null
}

# Prints the absolute host path Docker Compose binds for a volume source.
# Relative sources resolve against NOMAD_DIR, where the compose file is
# installed; "~" and "~/..." resolve against the Compose home directory.
resolve_compose_host_path() {
  local path="$1"
  local home_directory

  # shellcheck disable=SC2088 # literal "~" from the compose file, not a shell path
  case "$path" in
    "~"|"~/"*)
      home_directory=$(compose_home_directory)
      [[ -z "$home_directory" ]] && return 1
      path="${home_directory}${path:1}"
      ;;
    "~"*)
      return 1
      ;;
    /*)
      ;;
    *)
      path="${NOMAD_DIR}/${path}"
      ;;
  esac

  realpath -m -- "$path"
}

# findmnt needs a path that exists, and a fresh install has not created its
# directories yet. Docker creates a missing bind source on the mount that holds
# its nearest existing parent, so that parent is the one to inspect.
nearest_existing_path() {
  local path="$1"

  while [[ ! -e "$path" && "$path" != "/" ]]; do
    path=$(dirname "$path")
  done
  printf '%s\n' "$path"
}

mount_propagation_for_path() {
  findmnt -no PROPAGATION --target "$1" 2>/dev/null
}

is_port_in_use() {
  local port="$1"
  local protocol="${2:-tcp}"
  local family='-t'

  [[ "$protocol" == "udp" ]] && family='-u'
  ss -H -ln "$family" "sport = :${port}" 2>/dev/null | grep -q .
}

run_host_preflight() {
  local compose_file="$1"
  local mount_path host_path propagation port protocol
  local failed=false
  local port_conflict=false

  while IFS= read -r mount_path; do
    [[ -z "$mount_path" ]] && continue
    if ! host_path=$(resolve_compose_host_path "$mount_path") ||
       ! propagation=$(mount_propagation_for_path "$(nearest_existing_path "$host_path")"); then
      echo -e "${RED}#${RESET} Unable to inspect mount propagation for ${mount_path}. Ensure findmnt is installed and the path exists."
      failed=true
    elif [[ "$propagation" != shared* && "$propagation" != slave* ]]; then
      echo -e "${RED}#${RESET} Mount ${mount_path} uses '${propagation}' propagation; mount propagation must be shared or slave for the management containers."
      echo -e "${RED}#${RESET} Configure the host mount as shared, then rerun the installer."
      failed=true
    fi
  done < <(get_propagation_mount_paths "$compose_file")

  if ! command -v ss &> /dev/null; then
    echo -e "${RED}#${RESET} Unable to inspect management ports because the 'ss' command is unavailable. Install iproute2 and rerun the installer."
    failed=true
  else
    while read -r port protocol; do
      [[ -z "$port" ]] && continue
      if is_port_in_use "$port" "$protocol"; then
        echo -e "${RED}#${RESET} Port ${port}/${protocol} is already in use. Stop the listening service or free the port, then rerun the installer."
        port_conflict=true
        failed=true
      fi
    done < <(get_published_management_ports "$compose_file")

    if [[ "$port_conflict" == true ]]; then
      echo -e "${RED}#${RESET} If JustInCase is already installed on this host, these ports are expected to be in use. Rerunning the installer is not an update path and will reset the database."
    fi
  fi

  if [[ "$failed" == true ]]; then
    echo -e "${RED}#${RESET} JustInCase host preflight failed before installation resources were created."
    exit 1
  fi

  echo -e "${GREEN}#${RESET} Host mount propagation and management port checks passed.\\n"
}

cleanup_preflight_compose_file() {
  if [[ -n "$preflight_compose_file" ]]; then
    rm -f "$preflight_compose_file"
  fi
}

###################################################################################################
# JustInCase: data drive. Offers an unmounted extra drive (e.g. the USB SSD) and, if accepted,
# mounts it at $data_mount_point (fstab by UUID), bind-mounts ${data_mount_point}/justincase
# onto $NOMAD_DIR and points Docker's data-root at ${data_mount_point}/docker, so MySQL, Redis,
# content, logs, images and container layers all live on the drive instead of the SD card.
# Runs after the host preflight and before the first image pull. Never formats without a
# typed confirmation.
###################################################################################################

# Prints the whole-disk device (e.g. /dev/mmcblk0) backing PATH, walking up to the nearest
# existing directory. Falls back to the raw mount source when it is not a block device.
disk_of_path() {
  local path="$1" majmin disk
  while [[ ! -e "$path" && "$path" != "/" ]]; do path="$(dirname "$path")"; done
  majmin="$(findmnt -no MAJ:MIN --target "$path" 2>/dev/null | head -n 1)"
  majmin="${majmin//[[:space:]]/}"
  disk="$(lsblk -rnpo NAME,MAJ:MIN,PKNAME 2>/dev/null | awk -v m="$majmin" '$2 == m { print ($3 != "" ? $3 : $1); exit }')"
  if [[ -z "$disk" ]]; then
    disk="$(findmnt -no SOURCE --target "$path" 2>/dev/null | head -n 1)"
    disk="${disk%%\[*}"
  fi
  printf '%s\n' "$disk"
}

get_docker_root_dir() {
  local dir
  dir="$(sudo docker info -f '{{.DockerRootDir}}' 2>/dev/null)"
  printf '%s\n' "${dir:-/var/lib/docker}"
}

# Extracts KEY from one line of `lsblk -P` output, decoding lsblk's \xHH escapes.
lsblk_value() {
  local re="(^|[[:space:]])$2=\"([^\"]*)\""
  if [[ "$1" =~ $re ]]; then printf '%b' "${BASH_REMATCH[2]}"; fi
}

# Prints "device|type|fstype|size_bytes|label|model" for every device that could hold NOMAD data:
# an unmounted partition (or partition-less disk) of at least DATA_DRIVE_MIN_BYTES that is not on
# ROOT_DISK, not swap/zram/loop/eMMC-boot and not an LVM/RAID/LUKS/ZFS member.
list_data_drive_candidates() {
  local root_disk="$1" line name type fstype size mountpoint pkname label model
  local -a lines=()
  local -A disk_model=() has_parts=() skip_disk=()

  mapfile -t lines < <(lsblk -bPnpo NAME,TYPE,FSTYPE,SIZE,MOUNTPOINT,PKNAME,LABEL,MODEL 2>/dev/null)
  for line in "${lines[@]}"; do
    name="$(lsblk_value "$line" NAME)"
    type="$(lsblk_value "$line" TYPE)"
    pkname="$(lsblk_value "$line" PKNAME)"
    if [[ "$type" == "disk" ]]; then
      disk_model["$name"]="$(lsblk_value "$line" MODEL)"
      case "$name" in /dev/zram*|/dev/ram*|/dev/loop*|/dev/mmcblk*boot*) skip_disk["$name"]=1 ;; esac
      [[ "$name" == "$root_disk" ]] && skip_disk["$name"]=1
    elif [[ "$type" == "part" && -n "$pkname" ]]; then
      has_parts["$pkname"]=1
    fi
  done

  for line in "${lines[@]}"; do
    name="$(lsblk_value "$line" NAME)"
    type="$(lsblk_value "$line" TYPE)"
    fstype="$(lsblk_value "$line" FSTYPE)"
    size="$(lsblk_value "$line" SIZE)"
    mountpoint="$(lsblk_value "$line" MOUNTPOINT)"
    pkname="$(lsblk_value "$line" PKNAME)"
    label="$(lsblk_value "$line" LABEL)"
    case "$type" in
      disk)
        [[ -n "${skip_disk[$name]:-}" || -n "${has_parts[$name]:-}" ]] && continue
        model="${disk_model[$name]:-}"
        ;;
      part)
        [[ -z "$pkname" || -z "${disk_model[$pkname]+x}" || -n "${skip_disk[$pkname]:-}" ]] && continue
        model="${disk_model[$pkname]:-}"
        ;;
      *) continue ;;
    esac
    [[ -n "$mountpoint" ]] && continue
    case "$fstype" in swap|LVM2_member|linux_raid_member|crypto_LUKS|zfs_member|iso9660|udf|squashfs) continue ;; esac
    [[ "$size" =~ ^[0-9]+$ ]] && (( size >= DATA_DRIVE_MIN_BYTES )) || continue
    printf '%s|%s|%s|%s|%s|%s\n' "$name" "$type" "$fstype" "$size" "${label//|//}" "${model//|//}"
  done
}

describe_data_drive() {
  local type="$1" fstype="$2" size="$3" label="$4" model="$5" human
  human="$(numfmt --to=iec "$size" 2>/dev/null || printf '%s bytes' "$size")"
  printf '%s, %s' "$human" "${fstype:-no filesystem}"
  [[ "$type" == "disk" ]] && printf ', whole disk'
  [[ -n "$label" ]] && printf ', label "%s"' "$label"
  [[ -n "$model" ]] && printf ', %s' "$model"
  printf '\n'
}

# Lists the candidates and lets the user pick one. Sets data_drive_*; returns 1 if none/skipped.
choose_data_drive() {
  local root_disk="$1" c dev type fstype size label model desc choice
  local -a candidates=() menu_items=()

  mapfile -t candidates < <(list_data_drive_candidates "$root_disk")
  if (( ${#candidates[@]} == 0 )); then
    echo -e "${YELLOW}#${RESET} No unmounted additional drives found (the boot drive ${root_disk} is never offered).\\n"
    return 1
  fi

  for c in "${candidates[@]}"; do
    IFS='|' read -r dev type fstype size label model <<< "$c"
    desc="$(describe_data_drive "$type" "$fstype" "$size" "$label" "$model")"
    menu_items+=("$dev" "$desc")
    echo -e "${YELLOW}#${RESET} Found unmounted drive: ${dev} (${desc})"
  done
  echo ""

  if (( ${#candidates[@]} == 1 )); then
    if ! whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "Found an unmounted drive:\n\n  ${menu_items[0]}  (${menu_items[1]})\n\nMount it?\n\n(Next you'll be asked whether to keep all JustInCase data and containers on it, which saves the SD card from constant writes.)" 16 78; then
      return 1
    fi
    choice="${menu_items[0]}"
  else
    if ! choice="$(whiptail_tty --title "$WHIPTAIL_TITLE" --menu "Found ${#candidates[@]} unmounted drives. Pick one to mount, or Skip.\n\n(Next you'll be asked whether to keep all JustInCase data and containers on it.)" 20 78 8 "${menu_items[@]}" "skip" "Don't mount anything (keep everything on the SD card)" 3>&1 1>&2 2>&3)"; then
      return 1
    fi
    [[ "$choice" == "skip" ]] && return 1
  fi

  for c in "${candidates[@]}"; do
    IFS='|' read -r dev type fstype size label model <<< "$c"
    if [[ "$dev" == "$choice" ]]; then
      data_drive_dev="$dev"
      data_drive_type="$type"
      data_drive_fstype="$fstype"
      data_drive_desc="$(describe_data_drive "$type" "$fstype" "$size" "$label" "$model")"
      return 0
    fi
  done
  return 1
}

# Two-step confirmation (default-No warning, then type the device name). Returns 0 only on an exact match.
confirm_data_drive_format() {
  local dev="$1" type="$2" fstype="$3" reason scope typed
  if [[ -z "$fstype" ]]; then
    reason="it has no filesystem"
  else
    reason="its '${fstype}' filesystem can't hold Linux permissions or Docker layers"
  fi
  scope="${dev}"
  [[ "$type" == "disk" ]] && scope="the WHOLE disk ${dev} (it gets a new partition table)"

  whiptail_tty --title "$WHIPTAIL_TITLE" --defaultno --yesno "${dev} (${data_drive_desc}) can't be used as-is: ${reason}.\n\nIt can be formatted as ext4 for JustInCase.\n\nWARNING: formatting ERASES EVERYTHING on ${scope}. This cannot be undone.\n\nFormat it?" 18 78 || return 1

  typed="$(whiptail_tty --title "$WHIPTAIL_TITLE" --inputbox "Final confirmation.\n\nType the device name exactly (${dev}) to ERASE it and format it as ext4. Anything else cancels." 12 78 3>&1 1>&2 2>&3)" || return 1
  [[ "$typed" == "$dev" ]]
}

format_data_drive() {
  local dev="$1" type="$2" part="$1"
  if [[ "$type" == "disk" ]]; then
    if ! command -v sfdisk &> /dev/null; then
      echo -e "${RED}#${RESET} sfdisk is not installed (apt install fdisk); cannot partition ${dev}."
      return 1
    fi
    echo -e "${YELLOW}#${RESET} Creating a GPT partition table with one Linux partition on ${dev}...\\n"
    printf 'label: gpt\n,,L\n' | sudo sfdisk --wipe always "$dev" || return 1
    sudo udevadm settle
    part="$(lsblk -lnpo NAME,TYPE "$dev" | awk '$2 == "part" { print $1; exit }')"
    [[ -n "$part" ]] || return 1
  fi
  echo -e "${YELLOW}#${RESET} Formatting ${part} as ext4...\\n"
  sudo mkfs.ext4 -F -L justincase "$part" || return 1
  sudo udevadm settle
  data_drive_dev="$part"
  data_drive_fstype="ext4"
}

fstab_mountpoint_for_uuid() {
  awk -v u="$1" '$1 !~ /^#/ && ($1 == "UUID=" u || $1 == "UUID=\"" u "\"") { print $2; exit }' "$FSTAB_FILE" 2>/dev/null
}

fstab_source_for_mountpoint() {
  awk -v m="$1" '$1 !~ /^#/ && $2 == m { print $1; exit }' "$FSTAB_FILE" 2>/dev/null
}

backup_once() {
  if [[ -f "$1" && ! -f "$1.justincase.bak" ]]; then sudo cp -a "$1" "$1.justincase.bak"; fi
  return 0
}

# Mounts DEV at $data_mount_point and persists it in fstab by UUID. Idempotent: an existing fstab
# entry for the UUID is reused as-is (its mount point wins), never duplicated.
mount_data_drive() {
  local dev="$1" fstype="$2" uuid existing_mp existing_src pass=0 added=false
  uuid="$(sudo blkid -s UUID -o value "$dev" 2>/dev/null)"
  if [[ -z "$uuid" ]]; then
    echo -e "${RED}#${RESET} Could not read a filesystem UUID from ${dev}; not mounting it."
    exit 1
  fi

  existing_mp="$(fstab_mountpoint_for_uuid "$uuid")"
  if [[ -n "$existing_mp" ]]; then
    if [[ "$existing_mp" == "$NOMAD_DIR" || "$existing_mp" == "$NOMAD_DIR"/* ]]; then
      echo -e "${RED}#${RESET} ${FSTAB_FILE} already mounts UUID=${uuid} at ${existing_mp} (inside ${NOMAD_DIR}). Remove that line and rerun so the installer can manage the layout."
      exit 1
    fi
    data_mount_point="$existing_mp"
    echo -e "${GREEN}#${RESET} ${FSTAB_FILE} already has an entry for UUID=${uuid} (${existing_mp}); reusing it.\\n"
  else
    existing_src="$(fstab_source_for_mountpoint "$data_mount_point")"
    if [[ -n "$existing_src" ]]; then
      echo -e "${RED}#${RESET} ${FSTAB_FILE} already mounts ${existing_src} at ${data_mount_point}. Remove or fix that line, then rerun the installer."
      exit 1
    fi
    [[ "$fstype" == ext* ]] && pass=2
    backup_once "$FSTAB_FILE"
    printf '# JustInCase data drive (added by install_nomad.sh)\nUUID=%s %s %s defaults,noatime,nofail,x-systemd.device-timeout=30s 0 %s\n' \
      "$uuid" "$data_mount_point" "$fstype" "$pass" | sudo tee -a "$FSTAB_FILE" > /dev/null
    added=true
  fi

  sudo mkdir -p "$data_mount_point"
  sudo systemctl daemon-reload
  if ! mountpoint -q "$data_mount_point" && ! sudo mount "$data_mount_point"; then
    echo -e "${RED}#${RESET} Failed to mount ${dev} at ${data_mount_point}."
    if [[ "$added" == true ]]; then
      sudo sed -i "\|^UUID=${uuid} ${data_mount_point} |d" "$FSTAB_FILE"
      echo -e "${YELLOW}#${RESET} Removed the fstab entry that was just added."
    fi
    exit 1
  fi
  echo -e "${GREEN}#${RESET} Mounted ${dev} at ${data_mount_point} (persisted in ${FSTAB_FILE} by UUID=${uuid}).\\n"
}

# Merges data-root (and the classic overlay2 store, so image layers stay under data-root rather
# than containerd's /var/lib/containerd) into daemon.json, keeping any other settings.
write_docker_daemon_json() {
  local target="$1"
  if command -v python3 &> /dev/null; then
    sudo python3 - "$DOCKER_DAEMON_JSON" "$target" <<'PY'
import json, os, sys
path, root = sys.argv[1], sys.argv[2]
cfg = {}
if os.path.exists(path) and os.path.getsize(path) > 0:
    with open(path) as f:
        cfg = json.load(f)
cfg["data-root"] = root
cfg.setdefault("features", {})["containerd-snapshotter"] = False
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
PY
  elif [[ ! -s "$DOCKER_DAEMON_JSON" ]]; then
    printf '{\n  "data-root": "%s",\n  "features": {\n    "containerd-snapshotter": false\n  }\n}\n' "$target" | sudo tee "$DOCKER_DAEMON_JSON" > /dev/null
  else
    echo -e "${RED}#${RESET} ${DOCKER_DAEMON_JSON} already has settings and python3 is not available to merge data-root into it."
    return 1
  fi
}

configure_docker_data_root() {
  local target="$1" actual old_root old_images
  old_root="$(get_docker_root_dir)"
  [[ "$old_root" == "$target" ]] && { echo -e "${GREEN}#${RESET} Docker's data-root is already ${target}.\\n"; return 0; }
  old_images="$(sudo docker images -q 2>/dev/null | wc -l)"

  echo -e "${YELLOW}#${RESET} Moving Docker's data-root to ${target} (images and container layers) before the first image pull...\\n"
  sudo mkdir -p "$(dirname "$DOCKER_DAEMON_JSON")" "$target"
  backup_once "$DOCKER_DAEMON_JSON"
  if ! write_docker_daemon_json "$target"; then
    exit 1
  fi

  # Never let Docker start without the drive: a missing SSD at boot must not silently create a
  # fresh, empty install on the SD card.
  sudo mkdir -p "$(dirname "$DOCKER_DATA_DRIVE_DROPIN")"
  printf '[Unit]\n# JustInCase: Docker data lives on the data drive; do not start without it.\nRequiresMountsFor=%s %s\n' \
    "$data_mount_point" "$NOMAD_DIR" | sudo tee "$DOCKER_DATA_DRIVE_DROPIN" > /dev/null

  sudo systemctl daemon-reload
  sudo systemctl restart docker
  actual="$(get_docker_root_dir)"
  if [[ "$actual" != "$target" ]]; then
    echo -e "${RED}#${RESET} Docker did not pick up the new data-root (it reports '${actual}')."
    echo -e "${RED}#${RESET} Check ${DOCKER_DAEMON_JSON} and 'journalctl -u docker'. The previous file (if any) is at ${DOCKER_DAEMON_JSON}.justincase.bak."
    exit 1
  fi
  echo -e "${GREEN}#${RESET} Docker's data-root is now ${actual}.\\n"
  if (( old_images > 0 )); then
    echo -e "${YELLOW}#${RESET} ${old_images} image(s) under the old data-root ${old_root} were not migrated; they are left there unused. Delete that directory yourself once you no longer need it.\\n"
  fi
}

relocate_nomad_to_data_drive() {
  local src="${data_mount_point}/justincase" existing_src
  if [[ -n "$(ls -A "$src" 2>/dev/null)" ]]; then
    echo -e "${YELLOW}#${RESET} ${src} already has files (previous install?). Content is kept; the database is reset by this installer as usual.\\n"
  fi
  sudo mkdir -p "$src"
  sudo chown "$(whoami):$(whoami)" "$src"

  existing_src="$(fstab_source_for_mountpoint "$NOMAD_DIR")"
  if [[ -z "$existing_src" ]]; then
    if [[ -d "$NOMAD_DIR" ]] && ! mountpoint -q "$NOMAD_DIR" && [[ -n "$(ls -A "$NOMAD_DIR" 2>/dev/null)" ]]; then
      echo -e "${YELLOW}#${RESET} ${NOMAD_DIR} already has files on the SD card; they will be hidden (not deleted) under the data-drive mount.\\n"
    fi
    backup_once "$FSTAB_FILE"
    printf '# JustInCase: data on the data drive (added by install_nomad.sh)\n%s %s none bind,nofail,x-systemd.requires-mounts-for=%s 0 0\n' \
      "$src" "$NOMAD_DIR" "$data_mount_point" | sudo tee -a "$FSTAB_FILE" > /dev/null
  elif [[ "$existing_src" != "$src" ]]; then
    echo -e "${RED}#${RESET} ${FSTAB_FILE} already mounts ${existing_src} at ${NOMAD_DIR}. Remove or fix that line, then rerun the installer."
    exit 1
  else
    echo -e "${GREEN}#${RESET} ${FSTAB_FILE} already bind-mounts ${src} at ${NOMAD_DIR}.\\n"
  fi

  sudo mkdir -p "$NOMAD_DIR"
  sudo systemctl daemon-reload
  if ! mountpoint -q "$NOMAD_DIR" && ! sudo mount "$NOMAD_DIR"; then
    echo -e "${RED}#${RESET} Failed to bind-mount ${src} at ${NOMAD_DIR}."
    exit 1
  fi
  echo -e "${GREEN}#${RESET} ${NOMAD_DIR} now lives on the data drive (${src}).\\n"

  configure_docker_data_root "${data_mount_point}/docker"
}

warn_sd_card_wear() {
  local nomad_disk docker_root docker_disk item
  local -a on_sd=()
  nomad_disk="$(disk_of_path "$NOMAD_DIR")"
  docker_root="$(get_docker_root_dir)"
  docker_disk="$(disk_of_path "$docker_root")"
  [[ "$nomad_disk" == /dev/mmcblk* ]] && on_sd+=("JustInCase data in ${NOMAD_DIR} (MySQL, Redis, content, logs) on ${nomad_disk}")
  [[ "$docker_disk" == /dev/mmcblk* ]] && on_sd+=("Docker images and container layers in ${docker_root} on ${docker_disk}")
  (( ${#on_sd[@]} == 0 )) && return 0

  echo -e "${RED}#########################################################################${RESET}"
  echo -e "${RED}#${RESET} WARNING: SD CARD WEAR"
  for item in "${on_sd[@]}"; do
    echo -e "${RED}#${RESET}   - ${item}"
  done
  echo -e "${RED}#${RESET} MySQL, Redis and Docker write to disk constantly. On an SD card this wears it out and"
  echo -e "${RED}#${RESET} risks corruption. A USB SSD is strongly recommended. To move later: attach the drive"
  echo -e "${RED}#${RESET} unmounted, stop JustInCase (${NOMAD_DIR}/stop.sh), and rerun this installer"
  echo -e "${RED}#${RESET} (a rerun resets the JustInCase database)."
  echo -e "${RED}#########################################################################${RESET}\\n"
}

setup_data_drive() {
  local root_disk nomad_disk docker_root docker_disk use_for_all=false
  echo -e "${YELLOW}#${RESET} Checking for additional drives to keep JustInCase's heavy writes off the SD card...\\n"
  root_disk="$(disk_of_path /)"
  nomad_disk="$(disk_of_path "$NOMAD_DIR")"
  docker_root="$(get_docker_root_dir)"
  docker_disk="$(disk_of_path "$docker_root")"

  # Rerun or hand-made layout: NOMAD is already off the boot drive, so leave it alone.
  if [[ "$nomad_disk" != "$root_disk" ]]; then
    if [[ "$docker_disk" != "$root_disk" ]]; then
      echo -e "${GREEN}#${RESET} ${NOMAD_DIR} (${nomad_disk}) and Docker's data-root ${docker_root} (${docker_disk}) are already off the boot drive. Skipping drive setup.\\n"
    else
      echo -e "${YELLOW}#${RESET} ${NOMAD_DIR} is already on ${nomad_disk}, but Docker's data-root (${docker_root}) is on the boot drive. Leaving your layout unchanged; set \"data-root\" in ${DOCKER_DAEMON_JSON} to move it.\\n"
    fi
    warn_sd_card_wear
    return 0
  fi

  if ! choose_data_drive "$root_disk"; then
    echo -e "${YELLOW}#${RESET} Not using an additional drive.\\n"
    warn_sd_card_wear
    return 0
  fi

  if whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "Use ${data_drive_dev} for ALL JustInCase data and containers? (Recommended)\n\nThe drive is mounted at ${data_mount_point} (persisted in /etc/fstab) and holds:\n  - ${NOMAD_DIR} (MySQL, Redis, content, logs) via a bind mount\n  - Docker's data-root (images and container layers)\nExisting files on the drive are left alone.\n\nChoose No to only mount the drive and keep JustInCase on the SD card." 18 78; then
    use_for_all=true
  fi

  case "$data_drive_fstype" in
    ext4|ext3|xfs|btrfs)
      echo -e "${GREEN}#${RESET} ${data_drive_dev} has an existing ${data_drive_fstype} filesystem; mounting it as-is (nothing is formatted or deleted).\\n"
      ;;
    *)
      # Formatting is the heaviest sustained USB write of the install; make sure the USB
      # controller firmware is current first (may stop the installer for a reboot).
      check_firmware_before_format "$data_drive_dev"
      if ! confirm_data_drive_format "$data_drive_dev" "$data_drive_type" "$data_drive_fstype"; then
        echo -e "${YELLOW}#${RESET} Format not confirmed; ${data_drive_dev} was not touched.\\n"
        warn_sd_card_wear
        return 0
      fi
      if ! format_data_drive "$data_drive_dev" "$data_drive_type"; then
        # A controller crash mid-format gets its own recovery message (and stops the installer).
        check_usb_controller_alive
        echo -e "${RED}#${RESET} Formatting ${data_drive_dev} failed. Check the drive and rerun the installer."
        exit 1
      fi
      ;;
  esac

  mount_data_drive "$data_drive_dev" "$data_drive_fstype"
  if [[ "$use_for_all" == true ]]; then
    relocate_nomad_to_data_drive
  else
    echo -e "${YELLOW}#${RESET} ${data_mount_point} is mounted, but JustInCase stays on the SD card as requested.\\n"
  fi
  warn_sd_card_wear
}

###################################################################################################
# JustInCase: USB controller safety. On a Pi 4 every USB port hangs off the VL805 xHCI controller.
# Under sustained writes (formatting a USB SSD) old bootloader/VL805 firmware is the known cause
# of the controller crashing ("Host System Error" -> "HC died"): the drive vanishes mid-write and
# anything still writing to it hangs. Two guards:
#   - check_usb_controller_alive: early in main (and after a failed format). Stops the installer
#     if this boot's kernel log already shows the crash; the controller stays dead until a reboot.
#   - check_firmware_before_format: just before the format confirmation. Offers to stage a
#     pending firmware update and then stops so the user can reboot first.
# Both are no-ops off Pi hardware. The installer never reboots by itself.
###################################################################################################

# Prints this boot's kernel log (dmesg and/or the journal's kernel messages). Fails only if
# neither could be read.
kernel_log_this_boot() {
  local ok=1
  sudo dmesg 2>/dev/null && ok=0
  sudo journalctl -k -b 0 -q --no-pager 2>/dev/null && ok=0
  return $ok
}

# Reads kernel log text on stdin; prints each distinct xHCI crash line, trimmed to start at
# "xhci" (so dmesg and journal copies of the same message collapse into one).
xhci_crash_lines() {
  grep -iE 'xhci.*(host system error|hc died|host controller not responding)' |
    awk '{ line = substr($0, index(tolower($0), "xhci")) } !seen[line]++ { print line }'
}

check_usb_controller_alive() {
  local log line
  local -a crash=()
  is_raspberry_pi || return 0
  if ! log="$(kernel_log_this_boot)"; then
    echo -e "${YELLOW}#${RESET} Could not read the kernel log (dmesg / journalctl -k); skipping the USB controller health check.\\n"
    return 0
  fi
  mapfile -t crash < <(xhci_crash_lines <<< "$log" | head -n 5)
  if (( ${#crash[@]} == 0 )); then
    echo -e "${GREEN}#${RESET} USB controller check passed (no xHCI crash in this boot's kernel log).\\n"
    return 0
  fi

  header_red
  echo -e "${RED}#${RESET} STOP: the Pi's USB 3 controller (VL805, xHCI) has crashed during this boot. The kernel log shows:"
  for line in "${crash[@]}"; do
    echo -e "${RED}#${RESET}     ${line}"
  done
  echo -e "${RED}#${RESET}"
  echo -e "${RED}#${RESET} The controller stays dead until the Pi reboots: every USB drive on it (the SSD too) is gone,"
  echo -e "${RED}#${RESET} and anything still writing to it hangs. The installer cannot continue in this boot."
  echo -e "${RED}#${RESET}"
  echo -e "${RED}#${RESET} To recover:"
  echo -e "${RED}#${RESET}   1. Reboot: sudo reboot   (if it hangs while shutting down, cut the power)"
  echo -e "${RED}#${RESET}   2. Re-run the installer: $(rerun_hint)"
  echo -e "${RED}#${RESET}      Before formatting a drive it checks the bootloader / VL805 USB firmware and offers the update"
  echo -e "${RED}#${RESET}      (by hand: sudo rpi-eeprom-update -a, then reboot once more)."
  echo -e "${RED}#${RESET}   A drive that was being formatted when the controller died is not usable: let the re-run format it again."
  echo -e "${RED}#${RESET}"
  echo -e "${RED}#${RESET} Known Pi 4 cause: old VL805 firmware under sustained USB writes, such as formatting an SSD."
  echo -e "${RED}#${RESET} If it happens again with current firmware, check the power supply (official 5.1 V / 3 A) or use a powered USB hub."
  exit 1
}

# Classifies rpi-eeprom-update's check-mode output (stdin) and exit code ($1):
#   pending   - an update is already staged; the old firmware runs until the next reboot
#   available - a newer bootloader/VL805 image is available
#   current   - up to date
#   unknown   - anything else (tool error, unexpected output)
eeprom_state_from_output() {
  local rc="$1" out
  out="$(cat)"
  if grep -qi 'pending' <<< "$out"; then
    echo pending
  elif grep -qi 'update available' <<< "$out"; then
    echo available
  elif (( rc == 0 )) && grep -qi 'up to date' <<< "$out"; then
    echo current
  else
    echo unknown
  fi
}

# Runs rpi-eeprom-update in check mode (changes nothing) and sets eeprom_check_output/_state.
eeprom_check() {
  local rc=0
  eeprom_check_output="$(sudo rpi-eeprom-update 2>&1)" || rc=$?
  eeprom_check_state="$(eeprom_state_from_output "$rc" <<< "$eeprom_check_output")"
}

# Ends the install so a staged firmware update is applied before the drive is formatted.
stop_for_firmware_reboot() {
  local what="$1"
  echo -e "${YELLOW}#########################################################################${RESET}"
  echo -e "${YELLOW}#${RESET} ${what}"
  echo -e "${YELLOW}#${RESET} The installer stops here so the new firmware runs BEFORE the drive is formatted."
  echo -e "${YELLOW}#${RESET} Nothing has been formatted, and JustInCase itself is not installed yet."
  echo -e "${YELLOW}#${RESET}   1. Reboot: sudo reboot   (the update is flashed early in that boot; don't cut the power)"
  echo -e "${YELLOW}#${RESET}   2. Re-run the installer: $(rerun_hint)"
  echo -e "${YELLOW}#${RESET} The installer never reboots by itself."
  echo -e "${YELLOW}#########################################################################${RESET}\\n"
  exit 0
}

# Used when the firmware status is unknown or staging failed: continue only on confirmation.
firmware_continue_or_stop() {
  local dev="$1" problem="$2"
  if whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "Couldn't confirm the USB controller firmware\n\n${problem}\n\nFormatting ${dev} stresses the Pi 4's USB 3 controller, and old bootloader/VL805 firmware is the known cause of the controller crashing mid-format. You can check by hand later with: sudo rpi-eeprom-update\n\nContinue to the format confirmation anyway?\n\nNo stops the installer; nothing has been formatted." 18 78; then
    echo -e "${YELLOW}#${RESET} Continuing without a firmware check.\\n"
    return 0
  fi
  echo -e "${YELLOW}#${RESET} Stopped before formatting ${dev}; nothing has been formatted. Check the firmware (sudo rpi-eeprom-update), then re-run: $(rerun_hint)"
  exit 0
}

check_firmware_before_format() {
  local dev="$1"
  is_raspberry_pi || return 0
  if ! command -v rpi-eeprom-update &> /dev/null; then
    echo -e "${YELLOW}#${RESET} rpi-eeprom-update is not installed, so the bootloader / USB controller firmware can't be checked before formatting. Continuing.\\n"
    return 0
  fi

  echo -e "${YELLOW}#${RESET} Checking the bootloader / VL805 USB firmware before formatting ${dev} (rpi-eeprom-update, changes nothing)...\\n"
  eeprom_check
  printf '%s\n\n' "$eeprom_check_output"
  case "$eeprom_check_state" in
    current)
      echo -e "${GREEN}#${RESET} The bootloader and USB controller firmware are up to date.\\n"
      ;;
    available)
      if whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "USB controller firmware update available\n\nFormatting ${dev} writes to it non-stop for a while, which stresses the Pi 4's USB 3 controller (VL805). Old bootloader/VL805 firmware is the known cause of that controller crashing mid-format: the drive vanishes and the installer hangs.\n\nA newer bootloader/USB firmware is available. Staging it writes nothing to the drive; the Pi flashes it during the next reboot.\n\nStage the firmware update now? (Recommended)\n\n  Yes: stage it; the installer then stops so you can reboot and re-run it.\n  No:  format with the current firmware (not recommended)." 22 78; then
        echo -e "${YELLOW}#${RESET} Staging the firmware update (rpi-eeprom-update -a)...\\n"
        if sudo rpi-eeprom-update -a; then
          stop_for_firmware_reboot "Bootloader / VL805 USB firmware update staged."
        fi
        echo -e "${RED}#${RESET} Staging the firmware update failed (see the output above).\\n"
        firmware_continue_or_stop "$dev" "Staging the firmware update with 'rpi-eeprom-update -a' failed (see the output in the terminal)."
      else
        echo -e "${YELLOW}#${RESET} Not updating the firmware; formatting with the current one. If ${dev} disappears mid-format: reboot, run sudo rpi-eeprom-update -a, reboot again and re-run the installer.\\n"
      fi
      ;;
    pending)
      if whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "Firmware update staged, but not applied yet\n\nA bootloader/USB firmware update is already staged, but the Pi keeps running the old firmware until it reboots.\n\nFormatting ${dev} stresses the Pi 4's USB 3 controller (VL805), and old firmware is the known cause of that controller crashing mid-format.\n\nStop now so you can reboot first? (Recommended)\n\n  Yes: stop the installer (nothing has been formatted).\n  No:  format with the old firmware still running (not recommended)." 20 78; then
        stop_for_firmware_reboot "A bootloader / VL805 USB firmware update is staged but not applied yet."
      fi
      echo -e "${YELLOW}#${RESET} Formatting with the old firmware still running; the staged update is applied at the next reboot.\\n"
      ;;
    *)
      echo -e "${YELLOW}#${RESET} rpi-eeprom-update did not report a clear firmware status (output above).\\n"
      firmware_continue_or_stop "$dev" "rpi-eeprom-update did not report whether a firmware update is available (output in the terminal)."
      ;;
  esac
  return 0
}

###################################################################################################
# JustInCase: optional Raspberry Pi preparation. One menu, right after the data-drive step, offers
# five standard, reversible tweaks for a headless Pi 4 appliance. Nothing is applied without a
# choice in a dialog, anything already in place is reported and skipped, and the installer never
# reboots: changes that need a reboot are listed at the end.
###################################################################################################

is_raspberry_pi() {
  [[ -r "$PI_MODEL_FILE" ]] && tr -d '\0' < "$PI_MODEL_FILE" | grep -q 'Raspberry Pi'
}

find_boot_config_txt() {
  local f
  for f in /boot/firmware/config.txt /boot/config.txt; do
    if [[ -f "$f" ]]; then printf '%s\n' "$f"; return 0; fi
  done
  return 1
}

# Prints the non-comment lines of a config.txt that apply to a Pi 4: lines before any section
# filter and lines under [all] or [pi4]. Other filters ([pi5], [cm4], [none], ...) are skipped.
config_txt_effective_lines() {
  awk '
    BEGIN { active = 1 }
    { line = $0; gsub(/^[[:space:]]+|[[:space:]]+$/, "", line) }
    line == "" || line ~ /^#/ { next }
    line ~ /^\[.*\]$/ { s = tolower(line); active = (s == "[all]" || s == "[pi4]"); next }
    active { print line }
  ' "$1" 2>/dev/null
}

# Prints the effective (last) value of KEY in a config.txt, or nothing.
config_txt_value() {
  config_txt_effective_lines "$1" | awk -v k="$2" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { if (v != "") print v }'
}

config_txt_has_line() {
  config_txt_effective_lines "$1" | grep -Fxq -- "$2"
}

# GPIO2/GPIO3 double as the I2C pins; the NESPi buttons can't share them with an enabled I2C bus.
config_txt_i2c_enabled() {
  config_txt_effective_lines "$1" | grep -Eq '^dtparam=([^,]*,)*i2c(_arm)?(=(on|true|yes|1))?(,|$)'
}

# Comments out every effective KEY= line (keeping it visible, so the change is easy to undo).
config_txt_disable_key() {
  local file="$1" key="$2" tmp rc
  tmp="$(mktemp)"
  awk -v k="$key" '
    BEGIN { active = 1 }
    { line = $0; gsub(/^[[:space:]]+|[[:space:]]+$/, "", line) }
    line ~ /^\[.*\]$/ { s = tolower(line); active = (s == "[all]" || s == "[pi4]") }
    active && index(line, k "=") == 1 { print "#" $0 "  # disabled by JustInCase install_nomad.sh"; next }
    { print }
  ' "$file" > "$tmp" && sudo cp "$tmp" "$file"
  rc=$?
  rm -f "$tmp"
  return $rc
}

# Appends LINES under an explicit [all] filter, so they apply even if the file ends inside [cm4] etc.
append_config_txt_block() {
  local file="$1" comment="$2"
  shift 2
  backup_once "$file"
  { printf '\n[all]\n# JustInCase: %s (added by install_nomad.sh)\n' "$comment"; printf '%s\n' "$@"; } | sudo tee -a "$file" > /dev/null
}

pi_prep_queue_reboot() {
  local r
  for r in "${pi_prep_reboot_reasons[@]}"; do [[ "$r" == "$1" ]] && return 0; done
  pi_prep_reboot_reasons+=("$1")
}

pi_prep_note() {
  pi_prep_summary+=("$1")
}

# --- Step 1: full update + EEPROM/VL805 firmware -------------------------------------------------

# True if any of the given package names is a kernel/boot-firmware package (needs a reboot).
packages_need_reboot() {
  local p
  for p in "$@"; do
    case "$p" in linux-image-*|raspberrypi-kernel|raspi-firmware|raspberrypi-bootloader) return 0 ;; esac
  done
  return 1
}

apt_noninteractive() {
  sudo env DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
}

run_system_upgrade() {
  local -a upgrades=()
  echo -e "${YELLOW}#${RESET} Refreshing the package lists (apt-get update)...\\n"
  sudo apt-get update || return 1
  mapfile -t upgrades < <(apt-get -s full-upgrade 2>/dev/null | awk '$1 == "Inst" { print $2 }')
  if (( ${#upgrades[@]} == 0 )); then
    echo -e "${GREEN}#${RESET} All packages are already up to date.\\n"
    pi_prep_note "System packages: already up to date"
  else
    echo -e "${YELLOW}#${RESET} Upgrading ${#upgrades[@]} package(s) with apt-get full-upgrade. This can take a long time on the first run...\\n"
    apt_noninteractive full-upgrade || return 1
    echo -e "${GREEN}#${RESET} System packages upgraded.\\n"
    pi_prep_note "System packages: ${#upgrades[@]} upgraded"
    if packages_need_reboot "${upgrades[@]}" || [[ -f /var/run/reboot-required ]]; then
      pi_prep_queue_reboot "kernel / boot firmware packages were upgraded"
    fi
  fi
}

run_eeprom_update() {
  if ! command -v rpi-eeprom-update &> /dev/null; then
    echo -e "${YELLOW}#${RESET} Installing rpi-eeprom (bootloader + VL805 USB firmware updater)...\\n"
    apt_noninteractive install rpi-eeprom || { sudo apt-get update && apt_noninteractive install rpi-eeprom; } || return 1
  fi
  eeprom_check
  printf '%s\n\n' "$eeprom_check_output"
  case "$eeprom_check_state" in
    pending)
      echo -e "${YELLOW}#${RESET} An EEPROM update is already staged; it is applied at the next reboot.\\n"
      pi_prep_queue_reboot "EEPROM / VL805 USB firmware update (staged earlier)"
      pi_prep_note "EEPROM firmware: update staged earlier, reboot pending"
      ;;
    available)
      echo -e "${YELLOW}#${RESET} Staging the EEPROM / VL805 firmware update (rpi-eeprom-update -a)...\\n"
      sudo rpi-eeprom-update -a || return 1
      pi_prep_queue_reboot "EEPROM / VL805 USB firmware update (staged; flashed during the reboot)"
      pi_prep_note "EEPROM firmware: update staged, reboot pending"
      ;;
    current)
      echo -e "${GREEN}#${RESET} The bootloader EEPROM and VL805 firmware are already up to date.\\n"
      pi_prep_note "EEPROM firmware: already up to date"
      ;;
    *)
      echo -e "${RED}#${RESET} rpi-eeprom-update did not report a clear status (output above).\\n"
      return 1
      ;;
  esac
}

prep_step_update() {
  local mode="$1" choice='full'
  if [[ "$mode" != recommended ]]; then
    choice="$(whiptail_tty --title "$WHIPTAIL_TITLE" --default-item full --menu "Full system update + firmware\n\nRuns apt-get update + full-upgrade (every Raspberry Pi OS package, including the kernel and Docker), then checks the bootloader EEPROM with rpi-eeprom-update. On the Pi 4 the EEPROM also carries the VL805 USB 3 controller firmware, which matters for USB SSD stability.\n\nThe first run can take 10-30 minutes. A kernel or EEPROM update needs a reboot: the installer does NOT reboot, it lists what needs one at the end." 22 78 3 \
      "full" "Update packages + EEPROM/USB firmware (Recommended)" \
      "eeprom" "EEPROM/USB firmware only" \
      "skip" "Don't update now" 3>&1 1>&2 2>&3)" || choice='skip'
  fi
  case "$choice" in
    full)
      if ! run_system_upgrade; then
        echo -e "${RED}#${RESET} The system upgrade failed (see the apt output above). Continuing; rerun it later with: sudo apt-get update && sudo apt-get full-upgrade\\n"
        pi_prep_note "System packages: upgrade FAILED"
      fi
      ;;
    eeprom) ;;
    *) echo -e "${YELLOW}#${RESET} Skipping the system update.\\n"; pi_prep_note "System update: skipped"; return 0 ;;
  esac
  if ! run_eeprom_update; then
    echo -e "${RED}#${RESET} The EEPROM check failed. Continuing; rerun it later with: sudo rpi-eeprom-update -a\\n"
    pi_prep_note "EEPROM firmware: check FAILED"
  fi
}

# --- Step 2: GPU memory split ----------------------------------------------------------------------

running_gpu_mem_mb() {
  local out
  out="$(vcgencmd get_mem gpu 2>/dev/null)" || return 0
  out="${out#gpu=}"
  printf '%s\n' "${out%M}"
}

# applied | pending (set in config.txt, not yet booted with it) | not-applied | unavailable
gpu_mem_status() {
  local running
  [[ -n "$BOOT_CONFIG_TXT" ]] || { echo unavailable; return 0; }
  [[ "$(config_txt_value "$BOOT_CONFIG_TXT" gpu_mem)" == "$PI_GPU_MEM_MB" ]] || { echo not-applied; return 0; }
  running="$(running_gpu_mem_mb)"
  if [[ -n "$running" && "$running" != "$PI_GPU_MEM_MB" ]]; then echo pending; else echo applied; fi
}

prep_step_gpu() {
  local mode="$1" current
  case "$(gpu_mem_status)" in
    unavailable)
      echo -e "${YELLOW}#${RESET} No config.txt found (/boot/firmware/config.txt or /boot/config.txt); skipping the GPU memory split.\\n"
      pi_prep_note "GPU memory: skipped (no config.txt)"
      return 0 ;;
    applied)
      echo -e "${GREEN}#${RESET} GPU memory is already ${PI_GPU_MEM_MB} MB (gpu_mem in ${BOOT_CONFIG_TXT}). Nothing to do.\\n"
      pi_prep_note "GPU memory: already ${PI_GPU_MEM_MB} MB"
      return 0 ;;
    pending)
      echo -e "${YELLOW}#${RESET} gpu_mem=${PI_GPU_MEM_MB} is already set in ${BOOT_CONFIG_TXT}; it takes effect at the next reboot.\\n"
      pi_prep_queue_reboot "gpu_mem=${PI_GPU_MEM_MB} (GPU memory split)"
      pi_prep_note "GPU memory: already set, reboot pending"
      return 0 ;;
  esac

  current="$(config_txt_value "$BOOT_CONFIG_TXT" gpu_mem)"
  if [[ "$mode" != recommended ]] && ! whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "GPU memory split (headless)\n\nSets gpu_mem=${PI_GPU_MEM_MB} (the minimum) in ${BOOT_CONFIG_TXT}. Current: ${current:-firmware default, 76 MB on a Pi 4}.\n\nJustInCase runs headless (no desktop, camera or video decoding), so RAM reserved for the GPU is wasted. This hands roughly 60 MB back to MySQL and the containers.\n\nTakes effect after a reboot (listed at the end; the installer does not reboot). Undo: remove the JustInCase gpu_mem block from config.txt.\n\nApply it?" 20 78; then
    echo -e "${YELLOW}#${RESET} Leaving the GPU memory split unchanged.\\n"
    pi_prep_note "GPU memory: skipped"
    return 0
  fi

  backup_once "$BOOT_CONFIG_TXT"
  if { [[ -z "$current" ]] || config_txt_disable_key "$BOOT_CONFIG_TXT" gpu_mem; } &&
     append_config_txt_block "$BOOT_CONFIG_TXT" "headless GPU memory split" "gpu_mem=${PI_GPU_MEM_MB}"; then
    echo -e "${GREEN}#${RESET} gpu_mem=${PI_GPU_MEM_MB} written to ${BOOT_CONFIG_TXT} (backup: ${BOOT_CONFIG_TXT}.justincase.bak).\\n"
    pi_prep_queue_reboot "gpu_mem=${PI_GPU_MEM_MB} (GPU memory split)"
    pi_prep_note "GPU memory: set to ${PI_GPU_MEM_MB} MB, reboot pending"
  else
    echo -e "${RED}#${RESET} Could not update ${BOOT_CONFIG_TXT}. Continuing without the GPU memory change.\\n"
    pi_prep_note "GPU memory: FAILED"
  fi
}

# --- Step 3: swap in zram instead of on the SD card --------------------------------------------------

swap_disk_entries() {
  awk 'NR > 1 && $1 !~ /^\/dev\/zram/ { print $1 }' "$PROC_SWAPS" 2>/dev/null
}

swap_zram_active() {
  awk 'NR > 1 && $1 ~ /^\/dev\/zram/ { found = 1 } END { exit !found }' "$PROC_SWAPS" 2>/dev/null
}

dphys_swapfile_enabled() {
  systemctl is-enabled --quiet dphys-swapfile 2>/dev/null
}

# applied (zram, no dphys swap file) | no-swap (no SD swap file, no zram) | not-applied
swap_status() {
  if dphys_swapfile_enabled || swap_disk_entries | grep -Fxq /var/swap; then
    echo not-applied
  elif swap_zram_active; then
    echo applied
  else
    echo no-swap
  fi
}

setup_zram_swap() {
  if swap_zram_active; then
    echo -e "${GREEN}#${RESET} zram swap is already active.\\n"
    return 0
  fi
  echo -e "${YELLOW}#${RESET} Installing systemd-zram-generator...\\n"
  apt_noninteractive install systemd-zram-generator || { sudo apt-get update && apt_noninteractive install systemd-zram-generator; } || return 1
  if [[ ! -s "$ZRAM_GENERATOR_CONF" ]]; then
    printf '# JustInCase (install_nomad.sh): compressed swap in RAM instead of a swap file on the SD card\n[zram0]\nzram-size = ram / 2\nswap-priority = 100\n' \
      | sudo tee "$ZRAM_GENERATOR_CONF" > /dev/null
  else
    echo -e "${YELLOW}#${RESET} ${ZRAM_GENERATOR_CONF} already exists; using it as-is.\\n"
  fi
  sudo systemctl daemon-reload
  sudo systemctl start dev-zram0.swap
  swap_zram_active
}

disable_dphys_swapfile() {
  if dphys_swapfile_enabled || systemctl is-active --quiet dphys-swapfile 2>/dev/null; then
    sudo systemctl disable --now dphys-swapfile
  fi
  if swap_disk_entries | grep -Fxq /var/swap; then
    sudo swapoff /var/swap
  fi
  if command -v dphys-swapfile &> /dev/null; then
    sudo dphys-swapfile uninstall
  fi
  ! swap_disk_entries | grep -Fxq /var/swap
}

prep_step_swap() {
  local mode="$1" status choice='zram' current others
  status="$(swap_status)"
  current="$(swap_disk_entries | paste -sd ' ' -)"
  others="$(swap_disk_entries | grep -Fvx /var/swap | paste -sd ' ' -)"
  if [[ "$status" == applied ]]; then
    echo -e "${GREEN}#${RESET} Swap is already zram (in RAM); there is no swap file on the SD card. Nothing to do.\\n"
    [[ -n "$others" ]] && echo -e "${YELLOW}#${RESET} Other disk swap left alone: ${others}\\n"
    pi_prep_note "Swap: already zram"
    return 0
  fi

  if [[ "$mode" != recommended ]]; then
    choice="$(whiptail_tty --title "$WHIPTAIL_TITLE" --default-item zram --menu "Swap off the SD card\n\nCurrent disk swap: ${current:-none}$( [[ "$status" == no-swap ]] && printf ' (the SD swap file is already off, but there is no zram swap either)')\n\nRaspberry Pi OS swaps to a file on the SD card (dphys-swapfile, /var/swap); under memory pressure that is a stream of small writes that wears the card. zram keeps swap in compressed RAM: no disk writes, and faster than SD swap. It is set up with systemd-zram-generator (the standard systemd/Debian package) at half the RAM.\n\nThe SD swap file is switched off and deleted; dphys-swapfile stays installed (undo: sudo systemctl enable --now dphys-swapfile). Takes effect now." 24 78 3 \
      "zram" "Swap in compressed RAM, SD swap off (Recommended)" \
      "off" "SD swap off, no swap at all (risky with 2-4 GB RAM)" \
      "skip" "Leave swap as it is" 3>&1 1>&2 2>&3)" || choice='skip'
  fi

  case "$choice" in
    zram)
      if ! setup_zram_swap; then
        echo -e "${RED}#${RESET} zram swap could not be started; the SD swap file is left as it was.\\n"
        pi_prep_note "Swap: zram setup FAILED (SD swap unchanged)"
        return 1
      fi ;;
    off) ;;
    *) echo -e "${YELLOW}#${RESET} Leaving swap unchanged.\\n"; pi_prep_note "Swap: skipped"; return 0 ;;
  esac

  if disable_dphys_swapfile; then
    echo -e "${GREEN}#${RESET} The SD card swap file is off.$( [[ "$choice" == zram ]] && printf ' Swap now lives in zram.')\\n"
    pi_prep_note "Swap: $( [[ "$choice" == zram ]] && printf 'zram, SD swap file off' || printf 'SD swap file off, no swap')"
  else
    echo -e "${RED}#${RESET} /var/swap is still active; check 'swapon --show' and 'systemctl status dphys-swapfile'.\\n"
    pi_prep_note "Swap: turning off the SD swap file FAILED"
  fi
  [[ -n "$others" ]] && echo -e "${YELLOW}#${RESET} Other disk swap left alone: ${others}\\n"
  return 0
}

# --- Step 4: system logs in RAM ----------------------------------------------------------------------

# Prints the effective Storage= of journald from (concatenated) config text on stdin.
journald_storage_from_text() {
  awk '
    /^[[:space:]]*[#;]/ { next }
    /^[[:space:]]*\[/ { s = $0; gsub(/[[:space:]]/, "", s); in_journal = (s == "[Journal]"); next }
    in_journal && /^[[:space:]]*Storage[[:space:]]*=/ { v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); gsub(/[[:space:]]+$/, "", v); storage = v }
    END { print (storage == "" ? "auto" : storage) }
  '
}

journald_storage() {
  local text=''
  if command -v systemd-analyze &> /dev/null; then
    text="$(systemd-analyze cat-config systemd/journald.conf 2>/dev/null)"
  fi
  if [[ -z "$text" ]]; then
    text="$(cat /etc/systemd/journald.conf /etc/systemd/journald.conf.d/*.conf 2>/dev/null)"
  fi
  printf '%s\n' "$text" | journald_storage_from_text
}

rsyslog_active() {
  systemctl is-active --quiet rsyslog 2>/dev/null
}

# applied | not-applied (journal on disk) | rsyslog (journal in RAM, but rsyslog still writes /var/log)
logs_status() {
  case "$(journald_storage)" in
    volatile|none) if rsyslog_active; then echo rsyslog; else echo applied; fi ;;
    *) echo not-applied ;;
  esac
}

prep_step_logs() {
  local mode="$1" storage
  storage="$(journald_storage)"
  if [[ "$storage" == volatile || "$storage" == none ]]; then
    echo -e "${GREEN}#${RESET} journald already keeps the system logs in RAM (Storage=${storage}).\\n"
    pi_prep_note "System logs: already in RAM"
  else
    if [[ "$mode" != recommended ]] && ! whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "System logs to RAM\n\nsystemd-journald currently keeps the system logs on the SD card (Storage=${storage}, /var/log/journal). This switches it to Storage=volatile: the journal lives in RAM under /run, capped at ${JOURNALD_RUNTIME_MAX}, via the drop-in ${JOURNALD_DROPIN}.\n\nTrade-off: system logs are LOST ON EVERY REBOOT. That is acceptable for this appliance; JustInCase's own logs and database stay under ${NOMAD_DIR}.\n\nTakes effect now, no reboot. Undo: delete the drop-in and restart systemd-journald.\n\nApply it?" 20 78; then
      echo -e "${YELLOW}#${RESET} Leaving the system logs on disk.\\n"
      pi_prep_note "System logs: skipped"
      return 0
    fi
    sudo mkdir -p "$(dirname "$JOURNALD_DROPIN")"
    printf '# JustInCase (install_nomad.sh): keep the system journal in RAM so /var/log stops writing to the SD card.\n# Logs are lost on reboot. Delete this file and restart systemd-journald to undo.\n[Journal]\nStorage=volatile\nRuntimeMaxUse=%s\n' \
      "$JOURNALD_RUNTIME_MAX" | sudo tee "$JOURNALD_DROPIN" > /dev/null
    sudo systemctl restart systemd-journald
    storage="$(journald_storage)"
    if [[ "$storage" == volatile ]]; then
      echo -e "${GREEN}#${RESET} journald now keeps the system logs in RAM (max ${JOURNALD_RUNTIME_MAX}). Old files in /var/log/journal are left in place but no longer written.\\n"
      pi_prep_note "System logs: journald in RAM (${JOURNALD_RUNTIME_MAX} cap)"
    else
      echo -e "${RED}#${RESET} journald still reports Storage=${storage}; another drop-in may override ${JOURNALD_DROPIN} (check: systemd-analyze cat-config systemd/journald.conf).\\n"
      pi_prep_note "System logs: FAILED (Storage=${storage})"
      return 1
    fi
  fi

  if rsyslog_active; then
    if whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "rsyslog is also running. It copies the same messages into /var/log/syslog, messages, etc. on the SD card.\n\njournald already has them (now in RAM), so rsyslog is redundant here.\n\nStop and disable rsyslog? (Undo: sudo systemctl enable --now rsyslog)" 14 78; then
      sudo systemctl disable --now rsyslog
      echo -e "${GREEN}#${RESET} rsyslog stopped and disabled.\\n"
      pi_prep_note "System logs: rsyslog disabled"
    else
      echo -e "${YELLOW}#${RESET} rsyslog left running; it keeps writing /var/log/* to the SD card.\\n"
      pi_prep_note "System logs: rsyslog left running"
    fi
  fi
}

# --- Step 5: RetroFlag NESPi 4 safe shutdown ---------------------------------------------------------

nespi_missing_config_lines() {
  local line
  for line in "${NESPI_CONFIG_LINES[@]}"; do
    # With the UART on, GPIO14 is its TX pin, which idles high and lights the LED anyway.
    if [[ "$line" == gpio=14=* && "$(config_txt_value "$BOOT_CONFIG_TXT" enable_uart)" == 1 ]]; then continue; fi
    config_txt_has_line "$BOOT_CONFIG_TXT" "$line" || printf '%s\n' "$line"
  done
}

# Prints the reason when config.txt already drives these pins some other way.
nespi_conflict() {
  local line
  if config_txt_i2c_enabled "$BOOT_CONFIG_TXT"; then
    echo "I2C is enabled (dtparam=i2c_arm=on) and owns GPIO2/GPIO3, the NESPi button pins"
    return 0
  fi
  while IFS= read -r line; do
    case "$line" in
      dtoverlay=gpio-shutdown*|dtoverlay=gpio-poweroff*)
        if ! printf '%s\n' "${NESPI_CONFIG_LINES[@]}" | grep -Fxq -- "$line"; then
          echo "config.txt already has '${line}'"
          return 0
        fi ;;
    esac
  done < <(config_txt_effective_lines "$BOOT_CONFIG_TXT")
  return 1
}

# True once the running kernel has a gpio-keys power key (i.e. the overlays are live, post-reboot).
nespi_overlays_live() {
  grep -qx '116' /sys/bus/platform/drivers/gpio-keys/*/keys 2>/dev/null
}

# applied | pending | not-applied | conflict | unavailable
nespi_status() {
  [[ -n "$BOOT_CONFIG_TXT" ]] || { echo unavailable; return 0; }
  if [[ -n "$(nespi_missing_config_lines)" || ! -f "$NESPI_UDEV_RULE" ]]; then
    if nespi_conflict > /dev/null; then echo conflict; else echo not-applied; fi
  elif nespi_overlays_live; then
    echo applied
  else
    echo pending
  fi
}

prep_step_nespi() {
  local mode="$1" reason
  local -a missing=()
  case "$(nespi_status)" in
    unavailable)
      echo -e "${YELLOW}#${RESET} No config.txt found; skipping the NESPi safe-shutdown setup.\\n"
      pi_prep_note "NESPi safe shutdown: skipped (no config.txt)"
      return 0 ;;
    applied)
      echo -e "${GREEN}#${RESET} The NESPi safe-shutdown overlays are already configured and active. Nothing to do.\\n"
      pi_prep_note "NESPi safe shutdown: already active"
      return 0 ;;
    pending)
      echo -e "${YELLOW}#${RESET} The NESPi safe-shutdown overlays are already in ${BOOT_CONFIG_TXT}; they take effect at the next reboot.\\n"
      pi_prep_queue_reboot "NESPi safe-shutdown overlays (power/reset buttons)"
      pi_prep_note "NESPi safe shutdown: already configured, reboot pending"
      return 0 ;;
    conflict)
      reason="$(nespi_conflict)"
      echo -e "${YELLOW}#${RESET} Not setting up the NESPi buttons: ${reason}. Resolve that in ${BOOT_CONFIG_TXT}, then rerun.\\n"
      pi_prep_note "NESPi safe shutdown: skipped (${reason})"
      return 0 ;;
  esac

  # Asked in recommended mode too: this step only makes sense inside the case.
  if ! whiptail_tty --title "$WHIPTAIL_TITLE" --scrolltext --yesno "RetroFlag NESPi 4 safe shutdown\n\nOnly for a Pi in a RetroFlag NESPi 4 case with the SAFE SHUTDOWN switch on the case's board set to ON.\n\nThe POWER button then shuts the Pi down cleanly (MySQL closes its files) before the case cuts power, and RESET does a clean reboot. It uses the kernel's own GPIO overlays in config.txt, with no script or daemon:\n - POWER (GPIO3) -> power key -> systemd clean poweroff\n - GPIO4 held high while running and dropped at the final poweroff, so the case cuts power\n - RESET (GPIO2) -> restart key -> clean reboot (plus a one-line udev rule)\n - case LED (GPIO14) on while running\n\nTakes effect after a reboot (listed at the end). Undo: remove the JustInCase block from config.txt and ${NESPI_UDEV_RULE}.\n\nIs this Pi in a NESPi 4 case with SAFE SHUTDOWN set to ON?" 24 78; then
    echo -e "${YELLOW}#${RESET} Skipping the NESPi safe-shutdown setup.\\n"
    pi_prep_note "NESPi safe shutdown: skipped"
    return 0
  fi

  mapfile -t missing < <(nespi_missing_config_lines)
  if (( ${#missing[@]} > 0 )) && ! append_config_txt_block "$BOOT_CONFIG_TXT" "RetroFlag NESPi 4 safe shutdown: POWER=GPIO3 poweroff, power-enable=GPIO4, RESET=GPIO2 reboot, LED=GPIO14" "${missing[@]}"; then
    echo -e "${RED}#${RESET} Could not update ${BOOT_CONFIG_TXT}. Continuing without the NESPi setup.\\n"
    pi_prep_note "NESPi safe shutdown: FAILED"
    return 1
  fi
  if [[ ! -f "$NESPI_UDEV_RULE" ]]; then
    sudo mkdir -p "$(dirname "$NESPI_UDEV_RULE")"
    printf '# JustInCase (install_nomad.sh): let systemd-logind handle the NESPi RESET button (KEY_RESTART) as a clean reboot.\n%s\n' \
      "$NESPI_UDEV_RULE_LINE" | sudo tee "$NESPI_UDEV_RULE" > /dev/null
  fi
  echo -e "${GREEN}#${RESET} NESPi safe shutdown configured in ${BOOT_CONFIG_TXT} and ${NESPI_UDEV_RULE}.\\n"
  pi_prep_queue_reboot "NESPi safe-shutdown overlays (power/reset buttons)"
  pi_prep_note "NESPi safe shutdown: configured, reboot pending"
}

# --- Menu -------------------------------------------------------------------------------------------

pi_prep_step_title() {
  case "$1" in
    update) echo "1. Full update + EEPROM/USB firmware" ;;
    gpu)    echo "2. GPU memory split: gpu_mem=${PI_GPU_MEM_MB}" ;;
    swap)   echo "3. Swap in RAM (zram), off the SD card" ;;
    logs)   echo "4. System logs to RAM (journald)" ;;
    nespi)  echo "5. NESPi 4 case safe-shutdown buttons" ;;
  esac
}

pi_prep_step_status() {
  case "$1" in
    update) echo check ;;
    gpu)    gpu_mem_status ;;
    swap)   swap_status ;;
    logs)   logs_status ;;
    nespi)  nespi_status ;;
  esac
}

pi_prep_status_label() {
  case "$1" in
    applied)     echo "[done]" ;;
    pending)     echo "[set, reboot pending]" ;;
    rsyslog)     echo "[journal done, rsyslog on]" ;;
    conflict)    echo "[pin conflict]" ;;
    unavailable) echo "[no config.txt]" ;;
    check)       echo "[checks when run]" ;;
    *)           echo "[not applied]" ;;
  esac
}

pi_prep_run_recommended() {
  local step
  whiptail_tty --title "$WHIPTAIL_TITLE" --yesno "Apply the recommended set?\n\n 1. Full update: apt full-upgrade + EEPROM/USB3 firmware (long on a first run)\n 2. GPU memory: gpu_mem=${PI_GPU_MEM_MB} (after a reboot)\n 3. Swap: zram in RAM instead of the SD swap file\n 4. Logs: journald in RAM, ${JOURNALD_RUNTIME_MAX} cap (system logs lost on reboot)\n 5. NESPi 4 case buttons (asks first whether this Pi is in the case)\n\nSteps already in place are skipped. Choose No to go back and pick steps one by one, with details and variants." 20 78 || return 1
  for step in "${PI_PREP_STEPS[@]}"; do
    "prep_step_${step}" recommended
  done
  return 0
}

pi_prep_print_reboot_notice() {
  local r
  (( ${#pi_prep_reboot_reasons[@]} == 0 )) && return 0
  echo -e "${YELLOW}#########################################################################${RESET}"
  echo -e "${YELLOW}#${RESET} REBOOT NEEDED to finish the Raspberry Pi preparation (the installer never reboots by itself):"
  for r in "${pi_prep_reboot_reasons[@]}"; do
    echo -e "${YELLOW}#${RESET}   - ${r}"
  done
  echo -e "${YELLOW}#${RESET} Reboot when convenient with: sudo reboot   (JustInCase starts again on its own)"
  echo -e "${YELLOW}#########################################################################${RESET}\\n"
}

pi_prep_print_summary() {
  local line
  if (( ${#pi_prep_summary[@]} == 0 )); then
    echo -e "${YELLOW}#${RESET} Raspberry Pi preparation: nothing changed.\\n"
    return 0
  fi
  echo -e "${GREEN}#${RESET} Raspberry Pi preparation summary:"
  for line in "${pi_prep_summary[@]}"; do
    echo -e "${GREEN}#${RESET}   - ${line}"
  done
  echo ""
  pi_prep_print_reboot_notice
}

setup_pi_prep() {
  local choice default_item='recommended' step
  local -a items=()
  echo -e "${YELLOW}#${RESET} Raspberry Pi preparation (optional)...\\n"
  if ! is_raspberry_pi; then
    echo -e "${YELLOW}#${RESET} This doesn't look like a Raspberry Pi (no 'Raspberry Pi' in ${PI_MODEL_FILE}); skipping the Pi preparation steps.\\n"
    return 0
  fi
  BOOT_CONFIG_TXT="$(find_boot_config_txt)" || BOOT_CONFIG_TXT=''

  while true; do
    items=("recommended" "Apply the recommended set (all five, in this order)")
    for step in "${PI_PREP_STEPS[@]}"; do
      items+=("$step" "$(pi_prep_step_title "$step")  $(pi_prep_status_label "$(pi_prep_step_status "$step")")")
    done
    items+=("done" "Skip all / done: continue the installation")
    choice="$(whiptail_tty --title "$WHIPTAIL_TITLE" --default-item "$default_item" --menu "Raspberry Pi preparation (optional)\n\nStandard, reversible tweaks for a headless Pi 4 appliance. Pick a step to see what it does, apply the recommended set, or skip. Nothing changes without a confirmation, and the installer never reboots: anything that needs a reboot is listed at the end." 22 78 7 "${items[@]}" 3>&1 1>&2 2>&3)" || choice='done'
    case "$choice" in
      recommended) pi_prep_run_recommended && break ;;
      update|gpu|swap|logs|nespi) "prep_step_${choice}" ask; default_item='done' ;;
      *) break ;;
    esac
  done
  pi_prep_print_summary
}

success_message() {
  echo -e "${GREEN}#${RESET} Project JustInCase installation completed successfully!\\n"
  echo -e "${GREEN}#${RESET} Installation files are located at /opt/justincase\\n\n"
  echo -e "${GREEN}#${RESET} Data: ${NOMAD_DIR} is on $(disk_of_path "$NOMAD_DIR"); Docker data-root is $(get_docker_root_dir)\\n"
  echo -e "${GREEN}#${RESET} JustInCase's Command Center should automatically start whenever your device reboots. However, if you need to start it manually, you can always do so by running: ${WHITE_R}${NOMAD_DIR}/start.sh${RESET}\\n"
  echo -e "${GREEN}#${RESET} You can now access the management interface at http://localhost:8080 or http://${local_ip_address}:8080\\n"
  echo -e "${GREEN}#${RESET} Thank you for using Project JustInCase!\\n"
  warn_sd_card_wear
  pi_prep_print_reboot_notice
}

###################################################################################################################################################################################################
#                                                                                                                                                                                                 #
#                                                                                           Main Script                                                                                           #
#                                                                                                                                                                                                 #
###################################################################################################################################################################################################

main() {
  # Pre-flight checks
  check_is_debian_based
  check_is_aarch64
  check_is_bash
  check_has_sudo
  start_install_log "$@"   # from here on, everything printed is also in the run log
  check_bundled_files
  ensure_dependencies_installed
  check_is_debug_mode
  check_usb_controller_alive

  # Main install
  banner
  get_install_confirmation
  accept_terms
  ensure_docker_installed
  check_docker_compose
  get_local_ip

  preflight_compose_file=$(mktemp)
  trap cleanup_on_exit EXIT
  if ! cat "$MANAGEMENT_COMPOSE_FILE_SRC" > "$preflight_compose_file"; then
    echo -e "${RED}#${RESET} Failed to read the bundled management compose file for host preflight checks."
    exit 1
  fi
  run_host_preflight "$preflight_compose_file"

  setup_data_drive
  setup_pi_prep
  create_nomad_directory
  download_helper_scripts
  setup_fallback_hotspot   # JustInCase: before the containers start, so Docker never creates net-shared itself
  download_management_compose_file "$preflight_compose_file"
  start_management_containers
  success_message
}

# Under `curl ... | sudo bash`, bash reads this script from stdin, so any prompt (read, whiptail)
# would consume script text instead of keystrokes. Run main with stdin from the terminal and exit
# explicitly so bash never reads further "script" from it. Everything above is function definitions,
# so a truncated download cannot run a half-defined installer.
run_main_from_stdin_script() {
  if ! { : < /dev/tty; } 2> /dev/null; then
    echo -e "${RED}#${RESET} The installer asks questions, but there is no terminal to ask them on (/dev/tty is unavailable)."
    echo -e "${RED}#${RESET} Run it from an interactive SSH or console session: ${JIC_CURL_INSTALL_CMD}"
    exit 1
  fi
  main "$@" < /dev/tty
}

if [ "${BASH_SOURCE:-$0}" = "$0" ]; then
  if installer_read_from_stdin; then
    run_main_from_stdin_script "$@"
    exit $?
  fi
  main "$@"
fi

# free_space_check() {
#   if [[ "$(df -B1 / | awk 'NR==2{print $4}')" -le '5368709120' ]]; then
#     header_red
#     echo -e "${YELLOW}#${RESET} You only have $(df -B1 / | awk 'NR==2{print $4}' | awk '{ split( "B KB MB GB TB PB EB ZB YB" , v ); s=1; while( $1>1024 && s<9 ){ $1/=1024; s++ } printf "%.1f %s", $1, v[s] }') of disk space available on \"/\"... \\n"
#     while true; do
#       read -rp $'\033[39m#\033[0m Do you want to proceed with running the script? (y/N) ' yes_no
#       case "$yes_no" in
#          [Nn]*|"")
#             free_space_check_response="Cancel script"
#             free_space_check_date="$(date +%s)"
#             echo -e "${YELLOW}#${RESET} OK... Please free up disk space before running the script again..."
#             cancel_script
#             break;;
#          [Yy]*)
#             free_space_check_response="Proceed at own risk"
#             free_space_check_date="$(date +%s)"
#             echo -e "${YELLOW}#${RESET} OK... Proceeding with the script.. please note that failures may occur due to not enough disk space... \\n"; sleep 10
#             break;;
#          *) echo -e "\\n${RED}#${RESET} Invalid input, please answer Yes or No (y/n)...\\n"; sleep 3;;
#       esac
#     done
#     if [[ -n "$(command -v jq)" ]]; then
#       if [[ "$(dpkg-query --showformat='${version}' --show jq 2> /dev/null | sed -e 's/.*://' -e 's/-.*//g' -e 's/[^0-9.]//g' -e 's/\.//g' | sort -V | tail -n1)" -ge "16" && -e "${eus_dir}/db/db.json" ]]; then
#         jq '.scripts."'"${script_name}"'" += {"warnings": {"low-free-disk-space": {"response": "'"${free_space_check_response}"'", "detected-date": "'"${free_space_check_date}"'"}}}' "${eus_dir}/db/db.json" > "${eus_dir}/db/db.json.tmp" 2>> "${eus_dir}/logs/eus-database-management.log"
#       else
#         jq '.scripts."'"${script_name}"'" = (.scripts."'"${script_name}"'" | . + {"warnings": {"low-free-disk-space": {"response": "'"${free_space_check_response}"'", "detected-date": "'"${free_space_check_date}"'"}}})' "${eus_dir}/db/db.json" > "${eus_dir}/db/db.json.tmp" 2>> "${eus_dir}/logs/eus-database-management.log"
#       fi
#       eus_database_move
#     fi
#   fi
# }
