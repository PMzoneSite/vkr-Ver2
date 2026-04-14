FROM gitpod/openvscode-server:latest

USER root

# C++ toolchain (g++, gdb, cmake, make) + git
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential gdb cmake git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

USER openvscode

EXPOSE 3000

