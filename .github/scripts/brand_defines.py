#!/usr/bin/env python3
# Turns a resolved brand delivery (tool/ci/resolve_contract_delivery.mjs --output
# JSON) into one NAME=value line per --dart-define the build passes for it.
# Used by the determinism check (build-eapp-*.yml, determinism_check input).
import json
import sys

delivery = json.load(open(sys.argv[1]))
lines = []
for key, value in delivery.items():
    if not key.startswith('brand_') or value in (None, ''):
        continue
    if key == 'brand_id':
        name = 'BRAND_ID'
    elif key == 'brand_environment':
        name = 'ENVIRONMENT'
    else:
        name = key.upper()
    lines.append(f'{name}={value}')
open(sys.argv[2], 'w').write('\n'.join(lines) + '\n')
print(f'{len(lines)} define values written')
