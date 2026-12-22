#!/usr/bin/env bash
# Runs a command with the settings of an env file, which is read the way systemd reads an EnvironmentFile: one KEY=value
# per line, the value as it stands. Never source such a file (". file"): the shell would run it, so a ";" in a value
# starts a command, and a "(" makes the shell print the whole line, with the password or webhook URL in it.
# Usage: infra/shared-host/with-env.sh /opt/closari/indexer.env bun run db:migrate
set -euo pipefail
[ $# -ge 2 ] || {
  echo "usage: with-env.sh <env file> <command> [arguments]" >&2
  exit 2
}
file=$1
shift
n=0
while IFS= read -r line || [ -n "$line" ]; do
  n=$((n + 1))
  line=${line%$'\r'}
  case $line in '' | '#'* | ';'*) continue ;; esac
  key=${line%%=*}
  if [ "$key" = "$line" ] || [[ ! $key =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    echo "$file: line $n is not KEY=value" >&2
    exit 1
  fi
  value=${line#*=}
  case $value in \"*\" | \'*\') [ ${#value} -lt 2 ] || value=${value:1:${#value}-2} ;; esac
  export "$key=$value"
done <"$file"
exec "$@"
