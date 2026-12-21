#!/bin/bash

# Project NOMAD — Disk Collector Migration Script
#
# Script                | Project NOMAD Disk Collector Migration Script
# Version               | 1.0.0
# Author                | Crosstalk Solutions, LLC
# Website               | https://crosstalksolutions.com
#
# PURPOSE:
#   One-time migration from the host-based disk info collector to the
#   disk-collector Docker sidecar. The old approach used a nohup background
#   process that wrote to /tmp/nomad-disk-info.json, which was bind-mounted
#   into the admin container. This broke on host reboots because /tmp is
#   cleared and Docker would create a directory at the mount point instead of a file.
#
#   The new approach uses a disk-collector sidecar container that reads host
#   disk info via the /:/host:ro,rslave bind-mount pattern (same pattern as Prometheus
#   node-exporter, and no SYS_ADMIN or privileged capabilities required) and writes directly to
#   /opt/justincase/storage/nomad-disk-info.json, which the admin container
#   already reads via its existing storage bind-mount. Thus, no admin image update
#   or new volume mounts required.

echo "This script is obsolete on JustInCase: the fork's images and compose file already ship the disk-collector sidecar. Nothing to do."
exit 0
