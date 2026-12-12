#!/usr/bin/env python3
# Hashes the parts of a built APK that the Dart build controls: the compiled
# Dart (lib/<abi>/libapp.so, one per ABI) and every flutter_assets entry. The
# native application id and signature are not included. Used by the
# determinism check (build-eapp-*.yml, determinism_check input).
import hashlib
import sys
import zipfile

apk, out = sys.argv[1], sys.argv[2]
lines = []
with zipfile.ZipFile(apk) as z:
    for name in sorted(z.namelist()):
        if name.startswith('lib/') and name.endswith('/libapp.so') or \
           name.startswith('assets/flutter_assets/'):
            digest = hashlib.sha256(z.read(name)).hexdigest()
            lines.append(f'{digest}  {name}')
open(out, 'w').write('\n'.join(lines) + '\n')
print(f'{len(lines)} hashed entries ({sum(1 for l in lines if "libapp.so" in l)} libapp.so)')
