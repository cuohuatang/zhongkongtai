#!/usr/bin/env bash
# 启动中控台（在 1 号中控机上执行）
set -e
cd "$(dirname "$0")/.."
if [ ! -f .env ]; then echo "请先 cp .env.example .env 并填写"; exit 1; fi
if [ ! -f config/devices.yaml ]; then echo "请先 cp config/devices.example.yaml config/devices.yaml 并填写"; exit 1; fi
exec python -m server.main
