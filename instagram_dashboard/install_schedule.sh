#!/bin/bash
# Sets up two automatic jobs with macOS launchd:
#   1. Daily full fetch at 7:12am           (run.sh)
#   2. Early-signal readings every 15 min    (run_snapshot.sh) - Reels under 48h old only
# Run once:   bash install_schedule.sh
# To remove:  bash install_schedule.sh --remove
# To check:   bash install_schedule.sh --status
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
DAILY="com.aisocialseller.instagram-insights"
SNAP="com.aisocialseller.instagram-snapshots"
AGENTS="$HOME/Library/LaunchAgents"

unload() { launchctl unload "$AGENTS/$1.plist" 2>/dev/null || true; }

if [ "$1" == "--remove" ]; then
  unload "$DAILY"; unload "$SNAP"
  rm -f "$AGENTS/$DAILY.plist" "$AGENTS/$SNAP.plist"
  echo "Both scheduled jobs removed."
  exit 0
fi

if [ "$1" == "--status" ]; then
  for L in "$DAILY" "$SNAP"; do
    if launchctl list | grep -q "$L"; then echo "running:     $L"; else echo "not running: $L"; fi
  done
  echo; echo "Last lines of logs/fetch.log:"; tail -n 5 "$DIR/logs/fetch.log" 2>/dev/null || echo "  (none yet)"
  echo; echo "Last lines of logs/snapshot.log:"; tail -n 5 "$DIR/logs/snapshot.log" 2>/dev/null || echo "  (none yet)"
  exit 0
fi

chmod +x "$DIR/run.sh" "$DIR/run_snapshot.sh"
mkdir -p "$AGENTS" "$DIR/logs"

cat > "$AGENTS/$DAILY.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$DAILY</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$DIR/run.sh</string></array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>7</integer><key>Minute</key><integer>12</integer></dict>
  <key>RunAtLoad</key><false/>
  <key>StandardErrorPath</key><string>$DIR/logs/launchd.err</string>
</dict>
</plist>
EOF

cat > "$AGENTS/$SNAP.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$SNAP</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$DIR/run_snapshot.sh</string></array>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>$DIR/logs/launchd_snapshot.err</string>
</dict>
</plist>
EOF

unload "$DAILY"; unload "$SNAP"
launchctl load "$AGENTS/$DAILY.plist"
launchctl load "$AGENTS/$SNAP.plist"
echo "Scheduled:"
echo "  - full fetch every day at 7:12am (runs when the Mac wakes if it was asleep)"
echo "  - early-signal readings every 15 minutes while the Mac is awake"
echo "Check on them any time with:  bash install_schedule.sh --status"
echo "Run the daily fetch now with: launchctl start $DAILY"
