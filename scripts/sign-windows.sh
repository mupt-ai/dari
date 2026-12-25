#!/usr/bin/env bash
# Sign the Windows files in place before their ZIP or tarball and checksum
# are made. Azure login uses GitHub OIDC. Jsign runs on the Linux builder.
set -euo pipefail

: "${WINDOWS_SIGNING_ENDPOINT:?Set the regional Artifact Signing host, e.g. eus.codesigning.azure.net}"
: "${WINDOWS_SIGNING_ACCOUNT:?Set the Artifact Signing account name}"
: "${WINDOWS_SIGNING_PROFILE:?Set the Public Trust certificate profile name}"

if [[ ! "$WINDOWS_SIGNING_ENDPOINT" =~ ^[a-z0-9-]+[.]codesigning[.]azure[.]net$ ]]; then
  echo "Expected a regional Artifact Signing host without a URL scheme or path" >&2
  exit 1
fi

jar="${RUNNER_TEMP:?}/jsign-7.6.jar"
if [[ ! -f "$jar" ]]; then
  curl --fail --silent --show-error --location --retry 3 \
    https://github.com/ebourg/jsign/releases/download/7.6/jsign-7.6.jar -o "$jar"
fi
echo "6cf58aa080e7ff82656f320cff8d4a3bff30408df8766806dcba3740dd839fa5  $jar" | shasum -a 256 -c -

SIGNING_TOKEN="$(az account get-access-token --resource https://codesigning.azure.net --query accessToken -o tsv)"
export SIGNING_TOKEN
java -jar "$jar" --storetype TRUSTEDSIGNING --storepass env:SIGNING_TOKEN \
  --keystore "$WINDOWS_SIGNING_ENDPOINT" --alias "$WINDOWS_SIGNING_ACCOUNT/$WINDOWS_SIGNING_PROFILE" \
  --alg SHA-256 --tsmode RFC3161 --tsaurl http://timestamp.acs.microsoft.com "$@"
