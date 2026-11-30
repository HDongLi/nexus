#!/bin/sh
# nexus trial launcher for Linux and macOS (T-0057, 2026-11-30). A thin wrapper: everything is in
# tools/trial.ts. Run it with `sh start.sh` or make it executable first (`chmod +x start.sh`).
#   no argument        start: install dependencies if missing, first-run admin, start, open the browser,
#                      seed the demo data once
#   --stop             stop only what the launcher started
#   --reset-password   new password for admin (the service must be stopped)
#   --dry-run          print the mode and the environment only
# Stand in this folder, then hand every argument to the TypeScript entry. No absolute paths here.
cd "$(dirname "$0")" || exit 1
exec node tools/trial.ts "$@"
