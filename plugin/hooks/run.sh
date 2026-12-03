#!/bin/sh
# Starts session-hook.mjs only for a user's own interactive Claude Code, with the Node that `maitre setup` recorded.
# Everything else drains stdin and leaves, so a hook never costs a session more than a shell start.
set -u

if [ -n "${MAITRE_ROOM-}${MAITRE_RECEPTION-}${MAITRE_ROUTER-}" ]; then
  cat >/dev/null
  exit 0
fi

case "${CLAUDE_CODE_ENTRYPOINT-}" in
  cli | claude-desktop) ;;
  *)
    cat >/dev/null
    exit 0
    ;;
esac

# A relative or empty XDG_CONFIG_HOME is ignored, as the Node side does.
case "${XDG_CONFIG_HOME-}" in
  /*) cfg="$XDG_CONFIG_HOME" ;;
  *) cfg="${HOME-}/.config" ;;
esac
ptr="$cfg/maitre/runtime.json"

# A file another user could have written never picks what runs: a regular file owned by $2 (or the user), that
# neither group nor others may write. find's own failure (none installed, say) counts as a refusal.
private() {
  found=$(find -L "$1" -prune -type f \( -user "$uid" -o -user "$2" \) ! -perm -020 ! -perm -002 -print 2>/dev/null) || return 1
  [ "$found" = "$1" ]
}

uid=$(id -u 2>/dev/null) || uid=
if [ -z "$uid" ] || [ ! -f "$ptr" ] || [ ! -O "$ptr" ] || ! private "$ptr" "$uid"; then
  cat >/dev/null
  exit 0
fi

node=$(sed -n 's/^  "node": "\(.*\)",$/\1/p' "$ptr" 2>/dev/null)
if [ -z "$node" ] || [ ! -f "$node" ] || [ ! -x "$node" ] || ! private "$node" 0; then
  cat >/dev/null
  exit 0
fi

exec "$node" "$(dirname "$0")/session-hook.mjs"
