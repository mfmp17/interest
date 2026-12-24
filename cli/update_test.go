package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestReleaseArchRejectsNonMacHosts(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("this check is for the Linux CI runner")
	}
	if _, err := releaseArch(); err == nil || !strings.Contains(err.Error(), "macOS only") {
		t.Fatalf("err=%v", err)
	}
}

func TestDownloadUpdateWritesExecutableAndRejectsErrors(t *testing.T) {
	ok := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "#!/bin/sh\necho updated\n")
	}))
	defer ok.Close()

	path, err := downloadUpdate(ok.URL + "/fred.cash_darwin_amd64")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("downloaded file is not executable: %o", info.Mode().Perm())
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "updated") {
		t.Fatalf("body=%q", body)
	}

	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "missing asset", http.StatusNotFound)
	}))
	defer bad.Close()
	if _, err := downloadUpdate(bad.URL); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("err=%v", err)
	}
}

func TestInstallNoSudoReplacesBinaryAndKeepsLegacyAlias(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "download")
	if err := os.WriteFile(src, []byte("new-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "fred.cash")
	legacy := filepath.Join(dir, "interest")
	if err := os.WriteFile(target, []byte("old-binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := installNoSudo(src, target, legacy); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "new-binary" {
		t.Fatalf("target=%q", got)
	}
	link, err := os.Readlink(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if link != target {
		t.Fatalf("legacy link=%q", link)
	}
}

func TestInstallKeepsABinaryThatIsItsOwnAlias(t *testing.T) {
	dir := t.TempDir()
	src, target := filepath.Join(dir, "download"), filepath.Join(dir, "interest")
	for path, body := range map[string]string{src: "new-binary", target: "old-binary"} {
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := installNoSudo(src, target, target); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "new-binary" {
		t.Fatalf("after updating, the command is %q (%v)", got, err)
	}
}

func TestVerifyDownload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "download")
	if err := os.WriteFile(path, []byte("hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	const sum = "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03" // printf 'hello\n' | shasum -a 256
	var body string
	code := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
	}))
	defer srv.Close()

	body = sum + "  fred.cash_darwin_arm64\n" + strings.Repeat("0", 64) + "  other\n"
	if err := verifyDownload(path, "fred.cash_darwin_arm64", srv.URL); err != nil {
		t.Fatalf("a good download was refused: %v", err)
	}
	if err := verifyDownload(path, "other", srv.URL); err == nil || !strings.Contains(err.Error(), "doesn't match") {
		t.Fatalf("a bad download was accepted: %v", err)
	}
	if err := verifyDownload(path, "missing", srv.URL); err == nil {
		t.Fatal("an unlisted file was accepted")
	}
	code = http.StatusNotFound
	if err := verifyDownload(path, "fred.cash_darwin_arm64", srv.URL); err == nil {
		t.Fatal("a release without checksums was accepted")
	}
}

func TestLatestVersionReadsTheRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://github.com/mfmp17/interest/releases/tag/v0.4.0", http.StatusFound)
	}))
	defer srv.Close()
	if got, err := latestVersion(srv.URL); err != nil || got != "0.4.0" {
		t.Fatalf("got=%q err=%v", got, err)
	}
}
