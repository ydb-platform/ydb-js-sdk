#!/usr/bin/env bash
set -euo pipefail

# The pinned local-ydb launcher predates YDB_ENABLE_STRICT_SERIALIZABLE_ISOLATION.
docker exec "$1" /ydbd -s "localhost:$2" admin console configs update '
  Actions {
    AddConfigItem {
      ConfigItem {
        Config { TableServiceConfig { EnableStrictSerializableIsolation: true } }
      }
    }
  }'
