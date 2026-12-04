#!/bin/bash
# Runs the fetch and logs the output. Used by the daily schedule; you can also run it by hand.
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/anaconda3/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
mkdir -p logs
{
  echo "=== $(date) ==="
  python3 fetch_insights.py
  echo
} >> logs/fetch.log 2>&1
