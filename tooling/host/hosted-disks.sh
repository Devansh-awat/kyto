#!/bin/bash
# The disks of the apps kyto hosts (tooling/host/hosting.yaml): five volumes of
# 1 GB, each a file with its own filesystem, so an app that fills its /data
# stops itself and not this server. The cluster's own storage has no limit.
#
# Run as root. Safe to run again: it makes what is missing, and empties the
# volume of an app that was deleted so the next one can use it. Root's crontab
# runs it at every boot and every 15 minutes (.claude/OPS.md).
set -euo pipefail

ROOT=/var/lib/kyto-hosted
COUNT=5
kube() { /usr/local/bin/k3s kubectl "$@"; }

mkdir -p "$ROOT"
chmod 711 "$ROOT"
for n in $(seq "$COUNT"); do
  image=$ROOT/$n.img
  mount=$ROOT/$n
  if [ ! -f "$image" ]; then
    truncate -s 1G "$image.new"
    mkfs.ext4 -q -m 0 "$image.new"
    mv "$image.new" "$image"
  fi
  mkdir -p "$mount"
  mountpoint -q "$mount" || mount -o loop,nodev,nosuid "$image" "$mount"
  mkdir -p "$mount/data"

  volume=kyto-hosted-$n
  phase=$(kube get pv "$volume" -o jsonpath='{.status.phase}' 2>/dev/null || true)
  if [ -z "$phase" ]; then
    kube apply -f - <<YAML
apiVersion: v1
kind: PersistentVolume
metadata:
  name: $volume
spec:
  accessModes: [ReadWriteOnce]
  capacity: { storage: 1Gi }
  hostPath: { path: $mount/data, type: Directory }
  persistentVolumeReclaimPolicy: Retain
  storageClassName: kyto-hosted
YAML
  elif [ "$phase" = Released ]; then
    find "$mount/data" -mindepth 1 -delete
    kube patch pv "$volume" --type json -p '[{"op":"remove","path":"/spec/claimRef"}]'
  fi
done
