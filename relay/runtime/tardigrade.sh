#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Blood rejects relative dependencies inside a .Git package. Keep upstream's
# sibling paths intact and verify the whole archive before extracting sources.
rev=7f6f01e859aaa757f549ba08a4f460b9be7d36d8
digest=95b01d052bbd8d46e9dd49e41d1d5f7706af3e9613b46fd28663dc31b288c777
dest=dist/tardigrade
if [ -f "$dest/$rev" ]; then exit 0; fi
mkdir -p dist
tmp=$(mktemp -d dist/tardigrade.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://codeload.github.com/clavia-labs/tardigrade/tar.gz/$rev" -o "$tmp/src.tgz"
echo "$digest  $tmp/src.tgz" | shasum -a 256 -c -
tar -xzf "$tmp/src.tgz" -C "$tmp" "tardigrade-$rev/LICENSE" "tardigrade-$rev/blood"
touch "$tmp/tardigrade-$rev/$rev"
rm -rf "$dest"
mv "$tmp/tardigrade-$rev" "$dest"
