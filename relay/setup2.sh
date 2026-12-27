#!/usr/bin/env bash
# Second relay, next to the first one:  sudo bash setup2.sh
# Port 8788, service bid-relay2, its own token (token2.txt). Prints its PAIRING CODE.
exec bash "$(cd "$(dirname "$0")" && pwd)/setup.sh" 2
