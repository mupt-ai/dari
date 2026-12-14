#!/usr/bin/env bash
set -euo pipefail

repo="mupt-ai/dari"
version="${DARI_CLI_VERSION:-}"
install_dir="${DARI_INSTALL_DIR:-${INSTALL_DIR:-}}"
pair_code=""
pair_url=""

# --pair CODE pairs this computer with Dari Link once installed, with the
# Dari service --url names (default: production):
#   curl -fsSL https://dari.dev/install.sh | sh -s -- --pair K7Q-4XP
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pair)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "--pair needs the code Dari Link shows" >&2
        exit 1
      fi
      pair_code="$2"
      shift 2
      ;;
    --pair=*)
      pair_code="${1#--pair=}"
      shift
      ;;
    --url)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "--url needs the Dari service to pair with" >&2
        exit 1
      fi
      pair_url="$2"
      shift 2
      ;;
    --url=*)
      pair_url="${1#--url=}"
      shift
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 1
      ;;
  esac
done
if [[ -n "$pair_url" && -z "$pair_code" ]]; then
  echo "--url applies only with --pair" >&2
  exit 1
fi

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "dari installer requires '$1'" >&2
    exit 1
  fi
}

need curl
need install
need tar
need mktemp

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$os" in
  darwin) archive_os="macOS" ;;
  linux) archive_os="linux" ;;
  *)
    echo "unsupported OS for Dari CLI install: $os" >&2
    exit 1
    ;;
esac

case "$(uname -m)" in
  x86_64|amd64) arch="x86_64" ;;
  aarch64|arm64) arch="arm64" ;;
  *)
    echo "unsupported architecture for Dari CLI install: $(uname -m)" >&2
    exit 1
    ;;
esac

if [[ -z "$version" ]]; then
  latest_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${repo}/releases/latest")"
  version="${latest_url##*/}"
fi
if [[ "$version" != v* ]]; then
  version="v${version}"
fi
if [[ ! "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+][A-Za-z0-9._+-]+)?$ ]]; then
  echo "could not resolve Dari CLI release version: $version" >&2
  exit 1
fi
archive_version="${version#v}"
archive="dari_${archive_version}_${archive_os}_${arch}.tar.gz"
checksums="dari_${archive_version}_checksums.txt"
base_url="https://github.com/${repo}/releases/download/${version}"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

curl -fsSL "${base_url}/${archive}" -o "${tmpdir}/${archive}"
curl -fsSL "${base_url}/${checksums}" -o "${tmpdir}/${checksums}"

expected="$(awk -v file="$archive" '$NF == file || $NF == "*" file { print $1; exit }' "${tmpdir}/${checksums}")"
if [[ -z "$expected" ]]; then
  echo "checksum file does not contain ${archive}" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmpdir}/${archive}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "${tmpdir}/${archive}" | awk '{print $1}')"
else
  echo "dari installer requires 'sha256sum' or 'shasum' to verify downloads" >&2
  exit 1
fi
actual_lower="$(printf '%s' "$actual" | tr '[:upper:]' '[:lower:]')"
expected_lower="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
if [[ "$actual_lower" != "$expected_lower" ]]; then
  echo "checksum mismatch for ${archive}" >&2
  exit 1
fi

tar -xzf "${tmpdir}/${archive}" -C "$tmpdir"
if [[ ! -f "${tmpdir}/dari" ]]; then
  echo "release archive does not contain a dari binary" >&2
  exit 1
fi

if [[ -z "$install_dir" ]]; then
  if [[ "$(id -u)" == "0" || -w "/usr/local/bin" ]]; then
    install_dir="/usr/local/bin"
  else
    install_dir="${HOME:-$PWD}/.local/bin"
  fi
fi

mkdir -p "$install_dir"
install -m 0755 "${tmpdir}/dari" "${install_dir}/dari"

# Only a floating install belongs to the automatic updater. A pin replaces
# any previous enrollment, including when reinstalling in the same folder.
marker="${install_dir}/dari.auto-update"
rm -f "$marker"
if [[ -z "${DARI_CLI_VERSION:-}" && -z "${CI:-}" ]]; then
  install -m 0644 /dev/null "$marker"
  echo "Automatic updates enabled for this install unless disabled with dari update --disable-auto."
fi

echo "Dari CLI ${version} installed at ${install_dir}/dari"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$install_dir" >> "$GITHUB_PATH"
fi
if ! command -v dari >/dev/null 2>&1; then
  echo "Add ${install_dir} to your PATH to run 'dari' from anywhere."
fi
"${install_dir}/dari" --version
if [[ -n "$pair_code" ]]; then
  if [[ -n "$pair_url" ]]; then
    "${install_dir}/dari" link pair "$pair_code" --url "$pair_url"
  else
    "${install_dir}/dari" link pair "$pair_code"
  fi
fi
