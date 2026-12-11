#!/usr/bin/env bash
set -euo pipefail
output_directory=".artifacts/lead-alerts"
rm -rf "$output_directory"
mkdir -p "$output_directory"
python3 -m pip install --quiet --requirement lead-alerts/requirements.txt --target "$output_directory" \
  --platform manylinux2014_x86_64 --implementation cp --python-version 3.12 --only-binary=:all:
cp lead-alerts/lead_alert_handler.py "$output_directory/"
cp -R lead-alerts/config "$output_directory/config"
