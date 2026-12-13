"""Measure body mechanics in a video with MediaPipe Pose.

Usage: pose.py VIDEO [--fps 8] [--box x0,y0,x1,y1]
Prints JSON: {"fps", "width", "height", "frames": [{"t", "ok", "vis", "box", "m": {metric: value}}]}

Metrics (2D, image plane, degrees or fractions of body height):
  knee_angle   hip-knee-ankle angle, 180 = straight leg, ~90 = deep squat
  hip_angle    shoulder-hip-knee angle, 180 = upright, small = folded at the hips
  trunk_lean   angle of the hip->shoulder line from vertical, 0 = upright back
  hip_height   (ankle_y - hip_y) / body height, ~0.5 standing, lower = squatting
  wrist_height (ankle_y - wrist_y) / body height, ~0.45 hands at hips, ~1 overhead, ~0.1 at floor
  hands_out    horizontal wrist-to-hip distance / torso length, small = load close to body
  twist        yaw difference between shoulder line and hip line (3D world landmarks), 0 = square
"""

import argparse
import json
import math
import os
import sys

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pose_landmarker_heavy.task")

# MediaPipe landmark indices
NOSE, L_SH, R_SH, L_HIP, R_HIP, L_KNEE, R_KNEE, L_ANK, R_ANK, L_WR, R_WR = 0, 11, 12, 23, 24, 25, 26, 27, 28, 15, 16
KEY = [L_SH, R_SH, L_HIP, R_HIP, L_KNEE, R_KNEE, L_ANK, R_ANK]


def angle(a, b, c):
    """Angle at b (degrees) between b->a and b->c."""
    v1, v2 = a - b, c - b
    n = np.linalg.norm(v1) * np.linalg.norm(v2)
    if n == 0:
        return None
    return math.degrees(math.acos(float(np.clip(np.dot(v1, v2) / n, -1, 1))))


def side_avg(vals_vis):
    """Visibility-weighted mean of per-side values; ignores sides the model can't see."""
    good = [(v, w) for v, w in vals_vis if v is not None and w >= 0.4]
    if not good:
        return None
    return sum(v * w for v, w in good) / sum(w for _, w in good)


def metrics(lm, world, W, H):
    p = {i: np.array([lm[i].x * W, lm[i].y * H]) for i in range(len(lm))}
    vis = {i: (lm[i].visibility or 0.0) for i in range(len(lm))}
    sh = (p[L_SH] + p[R_SH]) / 2
    hip = (p[L_HIP] + p[R_HIP]) / 2
    ank = (p[L_ANK] + p[R_ANK]) / 2
    wr = (p[L_WR] + p[R_WR]) / 2
    body_h = max(ank[1] - p[NOSE][1], 1e-6)
    torso = max(np.linalg.norm(sh - hip), 1e-6)

    def side(a, b, c):
        return angle(p[a], p[b], p[c]), min(vis[a], vis[b], vis[c])

    m = {
        "knee_angle": side_avg([side(L_HIP, L_KNEE, L_ANK), side(R_HIP, R_KNEE, R_ANK)]),
        "hip_angle": side_avg([side(L_SH, L_HIP, L_KNEE), side(R_SH, R_HIP, R_KNEE)]),
        "trunk_lean": math.degrees(math.atan2(abs(sh[0] - hip[0]), max(hip[1] - sh[1], 1e-6))),
        "hip_height": float((ank[1] - hip[1]) / body_h),
        "wrist_height": float((ank[1] - wr[1]) / body_h),
        "hands_out": float(abs(wr[0] - hip[0]) / torso),
    }
    if world:
        w = {i: np.array([world[i].x, world[i].z]) for i in (L_SH, R_SH, L_HIP, R_HIP)}
        s, h = w[R_SH] - w[L_SH], w[R_HIP] - w[L_HIP]
        d = math.degrees(math.atan2(s[1], s[0]) - math.atan2(h[1], h[0]))
        m["twist"] = abs((d + 180) % 360 - 180)
    return m, float(np.mean([vis[i] for i in KEY]))


def bbox(lm):
    xs = [l.x for l in lm]
    ys = [l.y for l in lm]
    return [max(0, min(xs)), max(0, min(ys)), min(1, max(xs)), min(1, max(ys))]


def center(b):
    return ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--fps", type=float, default=8)
    ap.add_argument("--box", help="normalized x0,y0,x1,y1 of the actor, to pick the right person")
    args = ap.parse_args()

    cap = cv2.VideoCapture(args.video)
    src_fps = cap.get(cv2.CAP_PROP_FPS) or 24
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    step = max(1, round(src_fps / args.fps))

    opts = vision.PoseLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=MODEL),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=3,
        min_pose_detection_confidence=0.4,
        min_tracking_confidence=0.4,
    )
    target = center([float(v) for v in args.box.split(",")]) if args.box else None
    frames = []
    with vision.PoseLandmarker.create_from_options(opts) as det:
        i = 0
        while True:
            ok, img = cap.read()
            if not ok:
                break
            if i % step == 0:
                t = i / src_fps
                rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
                res = det.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), int(t * 1000))
                f = {"t": round(t, 3), "ok": False}
                if res.pose_landmarks:
                    boxes = [bbox(lm) for lm in res.pose_landmarks]
                    if target:  # follow the person nearest the actor (tracked frame to frame)
                        k = min(range(len(boxes)), key=lambda j: math.dist(center(boxes[j]), target))
                    else:  # otherwise the largest person
                        k = max(range(len(boxes)), key=lambda j: boxes[j][3] - boxes[j][1])
                    target = center(boxes[k])
                    world = res.pose_world_landmarks[k] if res.pose_world_landmarks else None
                    m, vis = metrics(res.pose_landmarks[k], world, W, H)
                    f.update(ok=vis >= 0.5, vis=round(vis, 3), box=[round(v, 4) for v in boxes[k]],
                             m={a: (round(b, 3) if b is not None else None) for a, b in m.items()})
                frames.append(f)
            i += 1
    json.dump({"fps": args.fps, "width": W, "height": H, "frames": frames}, sys.stdout)


if __name__ == "__main__":
    main()
