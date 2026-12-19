package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAPIBaseDefaultsAndHonorsOverride(t *testing.T) {
	t.Setenv("INTEREST_API", "")
	if got := apiBase(); got != "https://api.fred.cash" {
		t.Fatalf("default api=%q", got)
	}
	t.Setenv("INTEREST_API", "http://127.0.0.1:8080")
	if got := apiBase(); got != "http://127.0.0.1:8080" {
		t.Fatalf("override api=%q", got)
	}
}

func TestFetchStatusReadsLiveAccounting(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/status" {
			t.Errorf("path=%s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"service":"fred","apr":8,"lock_days":365,"assets":["USDC"],"tvl":"1.00","status":"operational","network":"base-mainnet","chain_id":8453,"principal_liability":"1.00","claimable_liability":"0.08","total_liability":"1.08","reserve_ratio":"2.00","underfunded":false,"treasury_usdc":"2.16","treasury_eth":"0.01","server_time":"2026-12-19T00:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("INTEREST_API", srv.URL)

	got, err := fetchStatus()
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != "operational" || got.APR != 8 || got.TotalLiability != "1.08" || got.TreasuryUSDC != "2.16" {
		t.Fatalf("status=%+v", got)
	}
}

func TestFetchStatusSurfacesHTTPAndJSONErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusBadGateway)
	}))
	defer srv.Close()
	t.Setenv("INTEREST_API", srv.URL)
	if _, err := fetchStatus(); err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("http err=%v", err)
	}

	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "{")
	}))
	defer bad.Close()
	t.Setenv("INTEREST_API", bad.URL)
	if _, err := fetchStatus(); err == nil {
		t.Fatal("invalid json was accepted")
	}
}

func TestAPIJSONPostsClaimWithoutPuttingTokenInTheURL(t *testing.T) {
	const token = "sekrit-claim-token"
	var gotPath, gotBody, gotType string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.RequestURI()
		gotType = r.Header.Get("Content-Type")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		if r.Method != http.MethodPost {
			t.Errorf("method=%s", r.Method)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"tx_hash":"0xabc","amount":"50000","asset":"USDC"}`)
	}))
	defer srv.Close()
	t.Setenv("INTEREST_API", srv.URL+"/")

	var out txResp
	err := apiJSON("POST", "/v1/positions/pos-1/claim", map[string]string{"token": token, "to": "0x1111111111111111111111111111111111111111"}, &out, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(gotPath, token) || strings.Contains(gotPath, "token=") {
		t.Fatalf("claim token leaked into URL %s", gotPath)
	}
	if gotPath != "/v1/positions/pos-1/claim" {
		t.Fatalf("path=%s", gotPath)
	}
	if gotType != "application/json" {
		t.Fatalf("content-type=%q", gotType)
	}
	if !strings.Contains(gotBody, token) {
		t.Fatalf("body=%s", gotBody)
	}
	if out.TxHash != "0xabc" || out.Amount != "50000" || out.Asset != "USDC" {
		t.Fatalf("out=%+v", out)
	}
}

func TestAPIJSONSurfacesServerErrorBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "invalid payout address", http.StatusBadRequest)
	}))
	defer srv.Close()
	t.Setenv("INTEREST_API", srv.URL)

	err := apiJSON("POST", "/v1/positions/pos-1/withdraw", map[string]string{"token": "t", "to": "nope"}, nil, nil)
	if err == nil || !strings.Contains(err.Error(), "400") || !strings.Contains(err.Error(), "invalid payout address") {
		t.Fatalf("err=%v", err)
	}
}

func TestReceiptStoreRoundTripKeepsClaimTokenOnDiskOnly(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	saveReceipt(receipt{ID: "pos-a", Token: "token-a", Asset: "USDC", Plan: "classic8", DepositAddress: "0xabc"})
	saveReceipt(receipt{ID: "pos-b", Token: "token-b", Asset: "USDC", Plan: "instant5", DepositAddress: "0xdef"})

	info, err := os.Stat(filepath.Join(home, ".interest", "receipts.json"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode=%o", info.Mode().Perm())
	}

	got, ok := activeReceipt()
	if !ok || got.ID != "pos-b" || got.Token != "token-b" {
		t.Fatalf("active=%+v ok=%v", got, ok)
	}

	st := loadReceipts()
	if st.Active != "pos-b" || len(st.Receipts) != 2 {
		t.Fatalf("store=%+v", st)
	}
	raw, err := os.ReadFile(receiptPath())
	if err != nil {
		t.Fatal(err)
	}
	var decoded receiptStore
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Receipts[0].Token != "token-a" {
		t.Fatalf("decoded=%+v", decoded)
	}
}

func TestSelectReceiptRejectsEmptyAndAmbiguousPrefix(t *testing.T) {
	st := receiptStore{Receipts: []receipt{{ID: "alpha-1"}, {ID: "alpha-2"}}}
	if _, err := SelectReceipt(&st, ""); err == nil {
		t.Fatal("empty query accepted")
	}
	if _, err := SelectReceipt(&st, "alpha"); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("ambiguous err=%v", err)
	}
	if _, err := SelectReceipt(nil, "alpha-1"); err == nil {
		t.Fatal("nil store accepted")
	}
}

func TestPlanLabelAndHelpers(t *testing.T) {
	if planLabel(planInstant) != "Instant 5%" || planLabel(planClassic) != "Classic 8%" {
		t.Fatalf("labels instant=%q classic=%q", planLabel(planInstant), planLabel(planClassic))
	}
	if valueOrUnknown("") != "unknown" || valueOrUnknown("1.00") != "1.00" {
		t.Fatal("valueOrUnknown")
	}
	if join(nil) != "" || join([]string{"USDC", "USDT"}) != "USDC, USDT" {
		t.Fatalf("join=%q", join([]string{"USDC", "USDT"}))
	}
	if short("0x1234") != "0x1234" {
		t.Fatalf("short=%q", short("0x1234"))
	}
	if got := short("0x1111111111111111111111111111111111111111"); got != "0x1111…1111" {
		t.Fatalf("short=%q", got)
	}
}
