#!/bin/bash

echo "Finding JustInCase containers..."

# -a to include all containers (running and stopped)
containers=$(docker ps -a --filter "name=^justincase_" --filter "name=^nomad_" --format "{{.Names}}")

if [ -z "$containers" ]; then
    echo "No JustInCase containers found. Is it installed?"
    exit 0
fi

echo "Found the following containers:"
echo "$containers"
echo ""

for container in $containers; do
    echo "Starting container: $container"
    if docker start "$container"; then
        echo "✓ Successfully started $container"
    else
        echo "✗ Failed to start $container"
    fi
    echo ""
done

echo "Finished initiating start of all JustInCase containers."
