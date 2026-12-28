package selfupdate

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strings"
)

// The public half of the release key, which the desktop apps verify with too.
// The signed first line separates this message from their feeds and binds the
// version to its hashes. Neither the download host nor a key comes from the feed.
const (
	updateKey  = "ZYDdkRDAebnAyFrrcQVctqIB0kCpcLuSSrYGph7O5SQ="
	downloads  = "https://github.com/mupt-ai/dari/releases"
	feedHeader = "Dari update v1 "
)

var stable = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

type signedRelease struct {
	version   string
	checksums []byte
}

func verifyFeed(data []byte, key ed25519.PublicKey) (signedRelease, error) {
	line, body, _ := bytes.Cut(data, []byte("\n"))
	sig, err := base64.StdEncoding.DecodeString(string(line))
	if err != nil || len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, body, sig) {
		return signedRelease{}, errors.New("invalid Dari update signature")
	}
	header, sums, _ := bytes.Cut(body, []byte("\n"))
	v, ok := strings.CutPrefix(string(header), feedHeader)
	if !ok || !stable.MatchString(v) || !IsReleaseVersion(v) {
		return signedRelease{}, errors.New("invalid Dari update version")
	}
	return signedRelease{v, sums}, nil
}

func (c *Client) signedAsset(ctx context.Context, release signedRelease, name string) ([]byte, error) {
	want, ok := checksumForAsset(release.checksums, name)
	if !ok {
		return nil, fmt.Errorf("missing signed checksum for %s", name)
	}
	data, err := c.download(ctx, downloads+"/download/v"+release.version+"/"+name)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != want {
		return nil, fmt.Errorf("signed checksum mismatch for %s", name)
	}
	return data, nil
}

type Bundle struct {
	Version      string
	CLI, Gateway []byte
}

// LatestBundle returns nil for an up-to-date install. All downloads finish
// and verify before anything on disk changes or the gateway is asked to exit.
func LatestBundle(ctx context.Context, current, installedGateway string) (*Bundle, error) {
	key, err := base64.StdEncoding.DecodeString(updateKey)
	if err != nil {
		return nil, err
	}
	return NewClient(current).bundle(ctx, current, installedGateway, runtime.GOOS, runtime.GOARCH, key)
}

func (c *Client) bundle(ctx context.Context, current, installedGateway string, platform, arch string, key ed25519.PublicKey) (*Bundle, error) {
	raw, err := c.download(ctx, downloads+"/latest/download/dari-update.txt")
	if err != nil {
		return nil, err
	}
	release, err := verifyFeed(raw, key)
	if err != nil {
		return nil, err
	}
	if !IsNewerVersion(release.version, current) {
		return nil, nil
	}
	osName, err := archiveOSName(platform)
	if err != nil {
		return nil, err
	}
	cpu, err := archiveArchName(arch)
	if err != nil {
		return nil, err
	}
	unpack := func(project string) ([]byte, error) {
		data, err := c.signedAsset(ctx, release, fmt.Sprintf("%s_%s_%s_%s.tar.gz", project, release.version, osName, cpu))
		if err != nil {
			return nil, err
		}
		binary, _, err := extractBinary(data, project)
		return binary, err
	}
	b := &Bundle{Version: release.version}
	b.CLI, err = unpack("dari")
	if err != nil {
		return nil, err
	}
	// A shared gateway installed by another app may already be ahead of
	// this stable release. Update the CLI independently and leave it running.
	if installedGateway != "" && (!IsReleaseVersion(installedGateway) || IsNewerVersion(release.version, installedGateway)) {
		b.Gateway, err = unpack("dari-gateway")
		if err != nil {
			return nil, err
		}
	}
	return b, nil
}
