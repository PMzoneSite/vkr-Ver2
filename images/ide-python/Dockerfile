FROM gitpod/openvscode-server:latest

USER root

# Python toolchain
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip python3-venv git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

USER openvscode

EXPOSE 3000

# OpenVSCode Server listens on 0.0.0.0:3000 by default in base image
