package main

import (
	"errors"
	"flag"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseUnitsRefusesAmbiguity(t *testing.T) {
	for in, want := range map[string]int64{"5000": 5_000_000_000, "0.25": 250_000, ".5": 500_000, " 1. ": 1_000_000} {
		got, err := parseUnits(in, 6)
		if err != nil || got.Int64() != want {
			t.Errorf("parseUnits(%q) = %v, %v; want %d", in, got, err, want)
		}
	}
	for _, in := range []string{"1,5", "5,000", "", ".", "-1", "+1", "1e6", "0x10", "abc", "1.2.3", "0", "0.0", "1.0000001"} {
		if got, err := parseUnits(in, 6); err == nil {
			t.Errorf("parseUnits(%q) = %v, want an error", in, got)
		}
	}
}

func TestNumbersReadNaturally(t *testing.T) {
	for _, c := range []struct {
		v      float64
		places int
		want   string
	}{{48253.5, 2, "48,253.50"}, {1000, 2, "1,000"}, {0.2583765, 8, "0.2583765"}, {1234567.891, 0, "1,234,568"}, {-1234, 0, "-1,234"}, {999, 0, "999"}} {
		if got := commas(c.v, c.places); got != c.want {
			t.Errorf("commas(%v, %d) = %q, want %q", c.v, c.places, got, c.want)
		}
	}
	usd := token{"USDC", "", 6}
	if got := compact(big.NewInt(140_400_000_000_000), "USDC", usd); got != "$140.4M" {
		t.Errorf("compact = %q", got)
	}
}

func TestOptionsWorkAfterTheAmount(t *testing.T) {
	fs := newFlags("borrow")
	ltv := fs.Float64("ltv", 50, "")
	words, err := flagsAnywhere(fs, []string{"5000", "--ltv", "40", "eurc"})
	if err != nil || strings.Join(words, " ") != "5000 eurc" || *ltv != 40 {
		t.Fatalf("words=%v ltv=%v err=%v", words, *ltv, err)
	}
	if _, err := flagsAnywhere(newFlags("x"), []string{"-h"}); !errors.Is(err, flag.ErrHelp) {
		t.Fatalf("help err=%v", err)
	}
}

func TestDepositsAreClosedEverywhere(t *testing.T) {
	t.Setenv("INTEREST_LOCAL", "")
	for _, args := range [][]string{{"deposit"}, {"lock"}, {"legacy", "deposit"}} {
		if err := run(args); err == nil || !strings.Contains(err.Error(), "closed") {
			t.Errorf("%v: err=%v", args, err)
		}
	}
}

func TestWalletIsRememberedAndChecked(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	if _, err := whose(nil); err == nil {
		t.Fatal("no wallet given, but one was used")
	}
	if _, err := whose([]string{"0x1234"}); err == nil {
		t.Fatal("a short address was accepted")
	}
	const w = "0x1111111111111111111111111111111111111111"
	if got, err := whose([]string{w}); err != nil || got != w {
		t.Fatalf("got=%q err=%v", got, err)
	}
	if got, err := whose(nil); err != nil || got != w {
		t.Fatalf("not remembered: got=%q err=%v", got, err)
	}
}

func TestReceiptsAreNeverOverwrittenWhenUnreadable(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	if err := saveReceipt(receipt{ID: "a", Token: "token-a"}); err != nil {
		t.Fatal(err)
	}
	const damaged = `{"active":"a","receipts":[{"id":"a","tok`
	if err := os.WriteFile(receiptPath(), []byte(damaged), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := saveReceipt(receipt{ID: "b", Token: "token-b"}); err == nil {
		t.Fatal("saved over a damaged receipt file")
	}
	if b, _ := os.ReadFile(receiptPath()); string(b) != damaged {
		t.Fatalf("damaged file was changed to %q", b)
	}
}

func TestSaveReceiptReportsFailure(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.WriteFile(filepath.Join(home, ".interest"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := saveReceipt(receipt{ID: "a", Token: "only-copy"}); err == nil {
		t.Fatal("a receipt that wasn't saved was reported as saved")
	}
}

func TestAppServesFilesToThisComputerOnly(t *testing.T) {
	h, err := appHandler(func(poolConfig) []string { return []string{"http://127.0.0.1:8555/key"} })
	if err != nil {
		t.Fatal(err)
	}
	get := func(method, host, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://"+host+path, nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	home := get("GET", appAddress, "/")
	if home.Code != 200 || !strings.Contains(home.Body.String(), "<title>") {
		t.Fatalf("home %d %q", home.Code, home.Body)
	}
	csp := home.Header().Get("Content-Security-Policy")
	for _, want := range []string{"default-src 'none'", "script-src 'self'", "connect-src 'self' http://127.0.0.1:8555;", "frame-ancestors 'none'"} {
		if !strings.Contains(csp, want) {
			t.Errorf("policy is missing %q: %s", want, csp)
		}
	}
	if w := get("GET", "evil.example:4180", "/"); w.Code != http.StatusForbidden {
		t.Errorf("answered to another site's name with %d", w.Code)
	}
	if w := get("POST", appAddress, "/"); w.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST got %d", w.Code)
	}
	if body := get("GET", appAddress, "/markets.json").Body.String(); !strings.Contains(body, "http://127.0.0.1:8555/key") || strings.Contains(body, "mainnet.base.org") {
		t.Errorf("markets.json ignores INTEREST_RPC: %s", body)
	}
}

func TestExportNeverReplacesABackupWithNothing(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	backup := filepath.Join(t.TempDir(), "backup.json")
	const good = `{"active":"a","receipts":[{"id":"a","token":"only-copy"}]}`
	if err := os.WriteFile(backup, []byte(good), 0o600); err != nil {
		t.Fatal(err)
	}
	receiptCommand([]string{"export", backup}) // nothing here to export
	if err := os.WriteFile(receiptPath(), []byte(`{"active":"a","rec`), 0o600); err != nil {
		t.Fatal(err)
	}
	receiptCommand([]string{"export", backup}) // damaged
	if b, _ := os.ReadFile(backup); string(b) != good {
		t.Fatalf("the only good backup was replaced with %s", b)
	}
}
