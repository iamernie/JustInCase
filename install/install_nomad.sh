#!/bin/bash

# Project NOMAD Installation Script

###################################################################################################################################################################################################

# Script                | Project NOMAD Installation Script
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

WHIPTAIL_TITLE="JustInCase (Project NOMAD) Installation"
NOMAD_DIR="/opt/project-nomad"
# JustInCase: the repo is private, so the install/ directory ships alongside this script and the
# compose file + helper scripts are copied from it instead of downloaded from raw URLs.
INSTALL_SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
MANAGEMENT_COMPOSE_FILE_SRC="${INSTALL_SRC_DIR}/management_compose.yaml"
START_SCRIPT_SRC="${INSTALL_SRC_DIR}/start_nomad.sh"
STOP_SCRIPT_SRC="${INSTALL_SRC_DIR}/stop_nomad.sh"
UPDATE_SCRIPT_SRC="${INSTALL_SRC_DIR}/update_nomad.sh"
script_option_debug='true'
accepted_terms='false'
local_ip_address=''
preflight_compose_file=''
# JustInCase: optional data drive (USB SSD) that holds /opt/project-nomad + Docker's data-root.
data_mount_point='/mnt/justincase-data'
DATA_DRIVE_MIN_BYTES=$((4 * 1024 * 1024 * 1024))
FSTAB_FILE='/etc/fstab'
DOCKER_DAEMON_JSON='/etc/docker/daemon.json'
DOCKER_DATA_DRIVE_DROPIN='/etc/systemd/system/docker.service.d/justincase-data-drive.conf'
data_drive_dev=''
data_drive_type=''
data_drive_fstype=''
data_drive_desc=''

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
  cat <<'NOMAD_ART'
                             P R O J E C T
                    _   _  ___  __  __    _    ____
                   | \ | |/ _ \|  \/  |  / \  |  _ \
                   |  \| | | | | |\/| | / _ \ | | | |
                   | |\  | |_| | |  | |/ ___ \| |_| |
                   |_| \_|\___/|_|  |_/_/   \_\____/
NOMAD_ART
  echo -e "${RESET}"
  echo -e "${WHITE_R}                 Offline knowledge and education server${RESET}\n"
  echo -e "${WHITE_R}          JustInCase edition: Raspberry Pi 4 (arm64), no AI Assistant${RESET}\n"
  echo -e "${GREEN}#########################################################################${RESET}\n"
}

check_has_sudo() {
  if sudo -n true 2>/dev/null; then
    echo -e "${GREEN}#${RESET} User has sudo permissions.\\n"
  else
    echo "User does not have sudo permissions"
    header_red
    echo -e "${RED}#${RESET} This script requires sudo permissions to run. Please run the script with sudo.\\n"
    echo -e "${RED}#${RESET} For example: sudo bash $(basename "$0")"
    exit 1
  fi
}

check_is_bash() {
  if [[ -z "$BASH_VERSION" ]]; then
    header_red
    echo -e "${RED}#${RESET} This script requires bash to run. Please run the script using bash.\\n"
    echo -e "${RED}#${RESET} For example: bash $(basename "$0")"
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

check_bundled_files() {
  local f
  for f in "$MANAGEMENT_COMPOSE_FILE_SRC" "$START_SCRIPT_SRC" "$STOP_SCRIPT_SRC" "$UPDATE_SCRIPT_SRC"; do
    if [[ ! -f "$f" ]]; then
      echo -e "${RED}#${RESET} Missing bundled file: ${f}"
      echo -e "${RED}#${RESET} Run this installer from inside the repo's install/ directory (it ships alongside the script)."
      exit 1
    fi
  done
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
  echo -e "${YELLOW}#${RESET} This script will install Project NOMAD and its dependencies on your machine."
  echo -e "${YELLOW}#${RESET} If you already have Project NOMAD installed with customized config or data, please be aware that running this installation script may overwrite existing files and configurations. It is highly recommended to back up any important data/configs before proceeding."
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
  echo "Project NOMAD is licensed under the Apache License 2.0. The full license can be found at https://www.apache.org/licenses/LICENSE-2.0 or in the LICENSE file of this repository."
  printf "\n"
  echo "By accepting this agreement, you acknowledge that you have read and understood the terms and conditions of the Apache License 2.0 and agree to be bound by them while using Project NOMAD"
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

create_nomad_directory(){
  # Ensure the main installation directory exists
  if [[ ! -d "$NOMAD_DIR" ]]; then
    echo -e "${YELLOW}#${RESET} Creating directory for Project NOMAD at $NOMAD_DIR...\\n"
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
  local start_script_path="${NOMAD_DIR}/start_nomad.sh"
  local stop_script_path="${NOMAD_DIR}/stop_nomad.sh"
  local update_script_path="${NOMAD_DIR}/update_nomad.sh"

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

start_management_containers() {
  echo -e "${YELLOW}#${RESET} Starting management containers using docker compose...\\n"
  if ! sudo docker compose -p project-nomad -f "${NOMAD_DIR}/compose.yml" up -d; then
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
  local mount_path propagation port protocol
  local failed=false
  local port_conflict=false

  while IFS= read -r mount_path; do
    [[ -z "$mount_path" ]] && continue
    if ! propagation=$(mount_propagation_for_path "$mount_path"); then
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
      echo -e "${RED}#${RESET} If Project NOMAD is already installed on this host, these ports are expected to be in use. Rerunning the installer is not an update path and will reset the database."
    fi
  fi

  if [[ "$failed" == true ]]; then
    echo -e "${RED}#${RESET} Project NOMAD host preflight failed before installation resources were created."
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
# mounts it at $data_mount_point (fstab by UUID), bind-mounts ${data_mount_point}/project-nomad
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
    if ! whiptail --title "$WHIPTAIL_TITLE" --yesno "Found an unmounted drive:\n\n  ${menu_items[0]}  (${menu_items[1]})\n\nMount it?\n\n(Next you'll be asked whether to keep all NOMAD data and containers on it, which saves the SD card from constant writes.)" 16 78; then
      return 1
    fi
    choice="${menu_items[0]}"
  else
    if ! choice="$(whiptail --title "$WHIPTAIL_TITLE" --menu "Found ${#candidates[@]} unmounted drives. Pick one to mount, or Skip.\n\n(Next you'll be asked whether to keep all NOMAD data and containers on it.)" 20 78 8 "${menu_items[@]}" "skip" "Don't mount anything (keep everything on the SD card)" 3>&1 1>&2 2>&3)"; then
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

  whiptail --title "$WHIPTAIL_TITLE" --defaultno --yesno "${dev} (${data_drive_desc}) can't be used as-is: ${reason}.\n\nIt can be formatted as ext4 for JustInCase.\n\nWARNING: formatting ERASES EVERYTHING on ${scope}. This cannot be undone.\n\nFormat it?" 18 78 || return 1

  typed="$(whiptail --title "$WHIPTAIL_TITLE" --inputbox "Final confirmation.\n\nType the device name exactly (${dev}) to ERASE it and format it as ext4. Anything else cancels." 12 78 3>&1 1>&2 2>&3)" || return 1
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
  local src="${data_mount_point}/project-nomad" existing_src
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
    printf '# JustInCase: NOMAD data on the data drive (added by install_nomad.sh)\n%s %s none bind,nofail,x-systemd.requires-mounts-for=%s 0 0\n' \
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
  [[ "$nomad_disk" == /dev/mmcblk* ]] && on_sd+=("NOMAD data in ${NOMAD_DIR} (MySQL, Redis, content, logs) on ${nomad_disk}")
  [[ "$docker_disk" == /dev/mmcblk* ]] && on_sd+=("Docker images and container layers in ${docker_root} on ${docker_disk}")
  (( ${#on_sd[@]} == 0 )) && return 0

  echo -e "${RED}#########################################################################${RESET}"
  echo -e "${RED}#${RESET} WARNING: SD CARD WEAR"
  for item in "${on_sd[@]}"; do
    echo -e "${RED}#${RESET}   - ${item}"
  done
  echo -e "${RED}#${RESET} MySQL, Redis and Docker write to disk constantly. On an SD card this wears it out and"
  echo -e "${RED}#${RESET} risks corruption. A USB SSD is strongly recommended. To move later: attach the drive"
  echo -e "${RED}#${RESET} unmounted, stop NOMAD (${NOMAD_DIR}/stop_nomad.sh), and rerun this installer"
  echo -e "${RED}#${RESET} (a rerun resets the NOMAD database)."
  echo -e "${RED}#########################################################################${RESET}\\n"
}

setup_data_drive() {
  local root_disk nomad_disk docker_root docker_disk use_for_all=false
  echo -e "${YELLOW}#${RESET} Checking for additional drives to keep NOMAD's heavy writes off the SD card...\\n"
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

  if whiptail --title "$WHIPTAIL_TITLE" --yesno "Use ${data_drive_dev} for ALL NOMAD data and containers? (Recommended)\n\nThe drive is mounted at ${data_mount_point} (persisted in /etc/fstab) and holds:\n  - ${NOMAD_DIR} (MySQL, Redis, content, logs) via a bind mount\n  - Docker's data-root (images and container layers)\nExisting files on the drive are left alone.\n\nChoose No to only mount the drive and keep NOMAD on the SD card." 18 78; then
    use_for_all=true
  fi

  case "$data_drive_fstype" in
    ext4|ext3|xfs|btrfs)
      echo -e "${GREEN}#${RESET} ${data_drive_dev} has an existing ${data_drive_fstype} filesystem; mounting it as-is (nothing is formatted or deleted).\\n"
      ;;
    *)
      if ! confirm_data_drive_format "$data_drive_dev" "$data_drive_type" "$data_drive_fstype"; then
        echo -e "${YELLOW}#${RESET} Format not confirmed; ${data_drive_dev} was not touched.\\n"
        warn_sd_card_wear
        return 0
      fi
      if ! format_data_drive "$data_drive_dev" "$data_drive_type"; then
        echo -e "${RED}#${RESET} Formatting ${data_drive_dev} failed. Check the drive and rerun the installer."
        exit 1
      fi
      ;;
  esac

  mount_data_drive "$data_drive_dev" "$data_drive_fstype"
  if [[ "$use_for_all" == true ]]; then
    relocate_nomad_to_data_drive
  else
    echo -e "${YELLOW}#${RESET} ${data_mount_point} is mounted, but NOMAD stays on the SD card as requested.\\n"
  fi
  warn_sd_card_wear
}

success_message() {
  echo -e "${GREEN}#${RESET} Project NOMAD installation completed successfully!\\n"
  echo -e "${GREEN}#${RESET} Installation files are located at /opt/project-nomad\\n\n"
  echo -e "${GREEN}#${RESET} Data: ${NOMAD_DIR} is on $(disk_of_path "$NOMAD_DIR"); Docker data-root is $(get_docker_root_dir)\\n"
  echo -e "${GREEN}#${RESET} Project NOMAD's Command Center should automatically start whenever your device reboots. However, if you need to start it manually, you can always do so by running: ${WHITE_R}${NOMAD_DIR}/start_nomad.sh${RESET}\\n"
  echo -e "${GREEN}#${RESET} You can now access the management interface at http://localhost:8080 or http://${local_ip_address}:8080\\n"
  echo -e "${GREEN}#${RESET} Thank you for supporting Project NOMAD!\\n"
  warn_sd_card_wear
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
  check_bundled_files
  ensure_dependencies_installed
  check_is_debug_mode

  # Main install
  banner
  get_install_confirmation
  accept_terms
  ensure_docker_installed
  check_docker_compose
  get_local_ip

  preflight_compose_file=$(mktemp)
  trap cleanup_preflight_compose_file EXIT
  if ! cat "$MANAGEMENT_COMPOSE_FILE_SRC" > "$preflight_compose_file"; then
    echo -e "${RED}#${RESET} Failed to read the bundled management compose file for host preflight checks."
    exit 1
  fi
  run_host_preflight "$preflight_compose_file"

  setup_data_drive
  create_nomad_directory
  download_helper_scripts
  download_management_compose_file "$preflight_compose_file"
  start_management_containers
  success_message
}

if [ "${BASH_SOURCE:-$0}" = "$0" ]; then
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
