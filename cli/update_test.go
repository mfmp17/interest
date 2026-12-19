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
