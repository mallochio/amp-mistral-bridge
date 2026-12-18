#!/bin/sh
set -eu
# New Linux user/network namespace: only loopback, no default route.
exec env -i PATH="$PATH" ACP_BINARY="${ACP_BINARY:-vibe-acp}" unshare -Urn sh -ec '
python3 - <<'"'"'PY'"'"'
import socket,fcntl,struct
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
r=fcntl.ioctl(s,0x8913,struct.pack("16sh",b"lo",0)); flags=struct.unpack("16sh",r[:18])[1]
fcntl.ioctl(s,0x8914,struct.pack("16sh",b"lo",flags|1))
assert [line.split(":")[0].strip() for line in open("/proc/net/dev") if ":" in line] == ["lo"]
print("Offline network namespace: only loopback")
PY
exec node --test test-live/*.test.mjs
'
