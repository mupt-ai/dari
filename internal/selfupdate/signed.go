package selfupdate

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"regexp"
	"runtime"
	"strings"
)

// The public half of the release key used by macos/Info.plist. The signed
// first line separates this message from a Sparkle zip and binds the version
// to its hashes. Neither the download host nor a key comes from the feed.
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

// Only extract these two regular files, never a path supplied by the zip.
func windowsBundle(data []byte) (tray, cli []byte, err error) {
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, nil, err
	}
	for _, f := range z.File {
		var target *[]byte
		switch f.Name {
		case "Dari.exe":
			target = &tray
		case "bin/dari.exe":
			target = &cli
		default:
			continue
		}
		if *target != nil || !f.Mode().IsRegular() || f.UncompressedSize64 == 0 || f.UncompressedSize64 > maxDownloadBytes {
			return nil, nil, fmt.Errorf("invalid Windows update entry %s", f.Name)
		}
		r, err := f.Open()
		if err != nil {
			return nil, nil, err
		}
		*target, err = io.ReadAll(io.LimitReader(r, maxDownloadBytes+1))
		r.Close()
		if err != nil || len(*target) > maxDownloadBytes {
			return nil, nil, fmt.Errorf("cannot read Windows update entry %s", f.Name)
		}
	}
	if tray == nil || cli == nil {
		return nil, nil, errors.New("incomplete Windows update")
	}
	return tray, cli, nil
}

type Bundle struct {
	Version            string
	CLI, Tray, Gateway []byte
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
	if platform == "windows" {
		data, err := c.signedAsset(ctx, release, "Dari-"+release.version+"-windows-"+arch+".zip")
		if err != nil {
			return nil, err
		}
		b.Tray, b.CLI, err = windowsBundle(data)
		if err != nil {
			return nil, err
		}
	} else {
		b.CLI, err = unpack("dari")
		if err != nil {
			return nil, err
		}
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
