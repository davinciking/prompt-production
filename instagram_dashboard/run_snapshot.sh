#!/bin/bash
# The 15-minute job: reads Reels under 48 hours old. Quiet unless something happens.
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/anaconda3/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
mkdir -p logs
OUT=$(python3 fetch_insights.py --snapshot 2>&1)
case "$OUT" in
  *"for 0 Reel"*) ;;                                   # nothing young to track: don't fill the log
  *) echo "$(date '+%Y-%m-%d %H:%M') $OUT" >> logs/snapshot.log ;;
esac
# keep the log small
tail -n 500 logs/snapshot.log > logs/snapshot.tmp 2>/dev/null && mv logs/snapshot.tmp logs/snapshot.log
