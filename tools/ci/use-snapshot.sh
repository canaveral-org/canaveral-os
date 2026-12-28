#!/bin/sh
# Lets apt in a fresh Debian container use the snapshot that the image is built
# from, so that its tools match.
set -eu
rm /etc/apt/sources.list.d/*
# The container has no certificate authorities yet. apt checks the signatures of
# the archives either way.
sed 's/https:/http:/' mkosi.sandbox/etc/apt/sources.list.d/mkosi.sources > /etc/apt/sources.list.d/snapshot.sources
echo 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/90-snapshot
apt-get update -qq
