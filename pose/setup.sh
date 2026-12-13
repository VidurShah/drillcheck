#!/usr/bin/env bash
# One-time setup for the pose verifier (MediaPipe Pose, Python 3.12).
set -euo pipefail
cd "$(dirname "$0")"
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python mediapipe opencv-python-headless numpy
[ -f pose_landmarker_heavy.task ] || curl -fL -o pose_landmarker_heavy.task \
  https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task
echo "pose verifier ready"
