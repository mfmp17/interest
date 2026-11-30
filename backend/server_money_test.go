package main

import (
	"bytes"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

func TestHTTPDepositValidation(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	oversized := bytes.Repeat([]byte("x"), 1<<20)

	cases := []struct {
		name, method, path, body, want string
		status                         int
	}{
		{name: "wrong method", method: http.MethodGet, path: "/v1/deposits", status: http.StatusMethodNotAllowed, want: "method"},
		{name: "put", method: http.MethodPut, path: "/v1/deposits", body: `{"amount":"1","asset":"USDC","plan":"classic8"}`, status: http.StatusMethodNotAllowed, want: "method"},
		{name: "empty", method: http.MethodPost, path: "/v1/deposits", status: http.StatusBadRequest},
		{name: "garbage", method: http.MethodPost, path: "/v1/deposits", body: "{", status: http.StatusBadRequest},
		{name: "number amount", method: http.MethodPost, path: "/v1/deposits", body: `{"amount":10,"asset":"USDC","plan":"classic8"}`, status: http.StatusBadRequest},
		{name: "missing amount", method: http.MethodPost, path: "/v1/deposits", body: `{"asset":"USDC","plan":"classic8"}`, status: http.StatusBadRequest, want: "empty amount"},
		{name: "bad amount", method: http.MethodPost, path: "/v1/deposits", body: `{"amount":"12a","asset":"USDC","plan":"classic8"}`, status: http.StatusBadRequest},
		{name: "too many decimals", method: http.MethodPost, path: "/v1/deposits", body: `{"amount":"1.2345678","asset":"USDC","plan":"classic8"}`, status: http.StatusBadRequest, want: "too many decimal places"},
		{name: "bad plan", method: http.MethodPost, path: "/v1/deposits", body: `{"amount":"10","asset":"USDC","plan":"yolo"}`, status: http.StatusBadRequest, want: "invalid plan"},
		{name: "bad asset", method: http.MethodPost, path: "/v1/deposits", body: `{"amount":"10","asset":"DOGE","plan":"classic8"}`, status: http.StatusBadRequest, want: "unsupported asset DOGE"},
		{name: "oversized", method: http.MethodPost, path: "/v1/deposits", body: string(oversized), status: http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := serve(h, tc.method, tc.path, tc.body, nil)
			if rec.Code != tc.status {
				t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
			}
			if rec.Header().Get("Access-Control-Allow-Origin") != "*" {
				t.Fatalf("cors=%q", rec.Header().Get("Access-Control-Allow-Origin"))
			}
			if tc.want != "" && strings.TrimSpace(rec.Body.String()) != tc.want && !strings.Contains(rec.Body.String(), tc.want) {
				t.Fatalf("body=%q want %q", rec.Body.String(), tc.want)
			}
		})
	}

	before := len(app.store.All())
	rec := serve(h, http.MethodOptions, "/v1/deposits", `{"amount":"10","asset":"USDC","plan":"classic8"}`, nil)
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Fatalf("options status=%d body=%q", rec.Code, rec.Body.String())
	}
	if len(app.store.All()) != before {
		t.Fatal("options created a position")
	}

	rec = serve(h, http.MethodPost, "/v1/deposits", `{"amount":"0","asset":"usdc","plan":"classic8"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("zero deposit status=%d body=%q", rec.Code, rec.Body.String())
	}
	var zero CreateDepositResult
	if err := json.Unmarshal(rec.Body.Bytes(), &zero); err != nil {
		t.Fatal(err)
	}
	if zero.Position.ExpectedPrincipal != "0" || zero.Position.Principal != "0" || zero.Position.Status != StatusPending {
		t.Fatalf("zero position=%+v", zero.Position)
	}
}

func TestHTTPDepositDetectsPartialFunding(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()

	rec := serve(h, http.MethodPost, "/v1/deposits", `{"amount":"10","asset":"usdc","plan":"instant5"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status=%d body=%q", rec.Code, rec.Body.String())
	}
	var created CreateDepositResult
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ClaimToken == "" || created.Position == nil || created.ChainID != 8453 || created.Network != "test" {
		t.Fatalf("created=%+v", created)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("create cache-control=%q", rec.Header().Get("Cache-Control"))
	}
	if created.Position.ClaimTokenHash == created.ClaimToken || !CheckToken(created.Position.ClaimTokenHash, created.ClaimToken) {
		t.Fatal("claim token was not stored as a hash")
	}
	if created.Position.Principal != "0" || created.Position.ExpectedPrincipal != "10000000" || created.Position.StartBlock != 100 {
		t.Fatalf("position=%+v", created.Position)
	}
	if !strings.Contains(created.DepositURI, "10000000") {
		t.Fatalf("uri=%s", created.DepositURI)
	}

	id := created.Position.ID
	rec = serve(h, http.MethodGet, "/v1/positions/"+id, "", nil)
	if rec.Code != http.StatusForbidden || strings.TrimSpace(rec.Body.String()) != "bad claim token" {
		t.Fatalf("missing token status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = serve(h, http.MethodGet, "/v1/positions/"+id+"?token=nope", "", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bad token status=%d", rec.Code)
	}
	// A token in the body does not authenticate a GET.
	rec = serve(h, http.MethodGet, "/v1/positions/"+id, `{"token":"`+created.ClaimToken+`"}`, nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("body token status=%d", rec.Code)
	}

	dep := common.HexToAddress(created.Position.DepositAddress)
	fake.addTransfer(dep, &InboundTransfer{
		TxHash: common.HexToHash("0xabc"),
		Token:  testUSDC,
		From:   testFrom,
		To:     dep,
		Amount: big.NewInt(4_000_000),
		Block:  100,
	})
	fake.setERC20(testUSDC, dep, big.NewInt(4_000_000))

	rec = serve(h, http.MethodGet, "/v1/positions/"+id+"?token="+created.ClaimToken, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get status=%d body=%q", rec.Code, rec.Body.String())
	}
	var view struct {
		Position struct {
			Status    string `json:"status"`
			Principal string `json:"principal"`
		} `json:"position"`
		Claimable        string `json:"claimable"`
		MissingDisplay   string `json:"missing_display"`
		PrincipalDisplay string `json:"principal_display"`
		DepositBalance   string `json:"deposit_balance"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view.Position.Status != string(StatusConfirmed) || view.Position.Principal != "4000000" {
		t.Fatalf("view=%+v", view)
	}
	if view.Claimable != "200000" || view.MissingDisplay != "6.00" || view.PrincipalDisplay != "4.00" || view.DepositBalance != "4000000" {
		t.Fatalf("amounts=%+v", view)
	}

	// Same log on a later block must not double the principal.
	fake.mu.Lock()
	fake.latest = 110
	fake.mu.Unlock()
	fake.addTransfer(dep, &InboundTransfer{
		TxHash: common.HexToHash("0xabc"),
		Token:  testUSDC,
		From:   testFrom,
		To:     dep,
		Amount: big.NewInt(4_000_000),
		Block:  105,
	})
	rec = serve(h, http.MethodGet, "/v1/positions/"+id+"?token="+created.ClaimToken, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("rescan status=%d body=%q", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view.Position.Principal != "4000000" {
		t.Fatalf("replayed deposit principal=%s", view.Position.Principal)
	}
}

func TestHTTPClaimAndWithdrawReplay(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	const token = "sekrit"
	seedConfirmed(t, app, "pos-http", PlanClassic8, big.NewInt(1_000_000), token)
	body := `{"token":"` + token + `","to":"` + testTo.Hex() + `"}`

	rec := serve(h, http.MethodGet, "/v1/positions/pos-http?token="+token, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get status=%d body=%q", rec.Code, rec.Body.String())
	}
	var view struct {
		Claimable string `json:"claimable"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view.Claimable != "80000" {
		t.Fatalf("claimable=%s", view.Claimable)
	}

	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/claim", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty claim status=%d", rec.Code)
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/claim", `{"token":"nope","to":"`+testTo.Hex()+`"}`, nil)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "bad claim token") {
		t.Fatalf("bad claim status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = serve(h, http.MethodGet, "/v1/positions/pos-http/claim", body, nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("get claim status=%d", rec.Code)
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/nope", body, nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown action status=%d", rec.Code)
	}
	rec = serve(h, http.MethodGet, "/v1/positions/missing?token="+token, "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing status=%d", rec.Code)
	}

	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/claim", body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("claim status=%d body=%q", rec.Code, rec.Body.String())
	}
	var paid TxResult
	if err := json.Unmarshal(rec.Body.Bytes(), &paid); err != nil {
		t.Fatal(err)
	}
	if paid.Amount != "80000" || paid.Asset != "USDC" || paid.TxHash == "" {
		t.Fatalf("paid=%+v", paid)
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/claim", body, nil)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "nothing claimable") {
		t.Fatalf("replay claim status=%d body=%q", rec.Code, rec.Body.String())
	}

	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/withdraw", `{"token":"nope","to":"`+testTo.Hex()+`"}`, nil)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "bad claim token") {
		t.Fatalf("bad withdraw status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/withdraw", body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("withdraw status=%d body=%q", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &paid); err != nil {
		t.Fatal(err)
	}
	if paid.Amount != "1000000" {
		t.Fatalf("withdraw amount=%s", paid.Amount)
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-http/withdraw", body, nil)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "position not confirmed") {
		t.Fatalf("replay withdraw status=%d body=%q", rec.Code, rec.Body.String())
	}
	if fake.sendCount() != 2 {
		t.Fatalf("sends=%d", fake.sendCount())
	}
}

func TestHTTPAdminToken(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	p := NewPosition("pos-admin", "USDC", 6, big.NewInt(1), PlanClassic8, time.Unix(1_000, 0).UTC(), 100, 0, testDep.Hex())
	p.AddAdminAlert(AdminAlert{Kind: "unsupported_token", TxHash: "0x1", Token: testDAI.Hex(), Message: "review"})
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}

	rec := serve(h, http.MethodGet, "/v1/admin/positions/pos-admin/alerts", "", nil)
	if rec.Code != http.StatusForbidden || strings.TrimSpace(rec.Body.String()) != "forbidden" {
		t.Fatalf("no token status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = serve(h, http.MethodGet, "/v1/admin/positions/pos-admin/alerts", "", map[string]string{"x-admin-token": "nope"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("wrong token status=%d", rec.Code)
	}
	rec = serve(h, http.MethodGet, "/v1/admin/positions/missing/alerts", "", map[string]string{"x-admin-token": app.cfg.AdminToken})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing position status=%d", rec.Code)
	}
	rec = serve(h, http.MethodGet, "/v1/admin/positions/pos-admin", "", map[string]string{"x-admin-token": app.cfg.AdminToken})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing action status=%d", rec.Code)
	}
	rec = serve(h, http.MethodPost, "/v1/admin/positions/pos-admin/alerts", `{"x":1}`, map[string]string{"x-admin-token": app.cfg.AdminToken})
	if rec.Code != http.StatusOK {
		t.Fatalf("alerts status=%d body=%q", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "unsupported_token") {
		t.Fatalf("alerts body=%s", rec.Body.String())
	}

	rec = serve(h, http.MethodPost, "/v1/admin/positions/pos-admin/export-key", "", map[string]string{"x-admin-token": app.cfg.AdminToken})
	if rec.Code != http.StatusOK {
		t.Fatalf("export status=%d body=%q", rec.Code, rec.Body.String())
	}
	var exported struct {
		DepositAddress string `json:"deposit_address"`
		PrivateKeyHex  string `json:"private_key_hex"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &exported); err != nil {
		t.Fatal(err)
	}
	if len(exported.PrivateKeyHex) != 64 || !strings.HasPrefix(exported.DepositAddress, "0x") {
		t.Fatalf("export address prefix ok=%v key length=%d", strings.HasPrefix(exported.DepositAddress, "0x"), len(exported.PrivateKeyHex))
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("export cache-control=%q", rec.Header().Get("Cache-Control"))
	}

	app.cfg.AdminToken = ""
	rec = serve(h, http.MethodGet, "/v1/admin/positions/pos-admin/alerts", "", map[string]string{"x-admin-token": "admin-test-token"})
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "admin disabled") {
		t.Fatalf("disabled status=%d body=%q", rec.Code, rec.Body.String())
	}
}

func TestHTTPStatusTreasuryWarnings(t *testing.T) {
	t.Run("empty treasury", func(t *testing.T) {
		fake := newFakeChain()
		app := newTestApp(t, fake)
		h := (&Server{app: app}).routes()
		rec := serve(h, http.MethodGet, "/v1/status", "", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body["apr"] != float64(8) || body["underfunded"] != false {
			t.Fatalf("body=%v", body)
		}
		warning, _ := body["treasury_warning"].(string)
		if !strings.Contains(warning, "0.00 ETH") || !strings.Contains(warning, "0.00 USDC") {
			t.Fatalf("warning=%q", warning)
		}
	})

	t.Run("underfunded", func(t *testing.T) {
		fake := newFakeChain()
		app := newTestApp(t, fake)
		seedConfirmed(t, app, "pos-status", PlanClassic8, big.NewInt(1_000_000), "sekrit")
		h := (&Server{app: app}).routes()
		rec := serve(h, http.MethodGet, "/v1/status", "", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
		}
		var body struct {
			Underfunded bool   `json:"underfunded"`
			Shortfall   string `json:"shortfall"`
			Warning     string `json:"treasury_warning"`
			Claimable   string `json:"claimable_liability"`
			Principal   string `json:"principal_liability"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if !body.Underfunded || body.Principal != "1.00" || body.Claimable != "0.08" || body.Shortfall != "1.08" {
			t.Fatalf("accounting=%+v", body)
		}
		if !strings.Contains(body.Warning, "underfunded by 1.08 USDC") {
			t.Fatalf("warning=%q", body.Warning)
		}
	})
}

func TestHealth(t *testing.T) {
	h := (&Server{app: newTestApp(t, newFakeChain())}).routes()
	rec := serve(h, http.MethodGet, "/health", "", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "ok" {
		t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
	}
}

func serve(h http.Handler, method, path, body string, header map[string]string) *httptest.ResponseRecorder {
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, r)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}
