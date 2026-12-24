package main

import (
	"context"
	"encoding/json"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

func TestTreasurySendsDoNotOverlap(t *testing.T) {
	fake := newFakeChain()
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	fake.beforeSend = func() {
		entered <- struct{}{}
		<-release
	}
	app := newTestApp(t, fake)
	seedConfirmed(t, app, "pos-gas", PlanClassic8, big.NewInt(1_000_000), "sekrit")
	seedConfirmed(t, app, "pos-claim", PlanClassic8, big.NewInt(1_000_000), "sekrit")

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if _, err := app.Claim(context.Background(), "pos-claim", "sekrit", testTo.Hex()); err != nil {
			t.Errorf("treasury send: %v", err)
		}
	}()
	go func() {
		defer wg.Done()
		p, ok := app.store.Get("pos-gas")
		if !ok {
			t.Error("missing position")
			return
		}
		if err := app.TrySweep(context.Background(), p); err != nil {
			t.Errorf("sweep: %v", err)
		}
	}()

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("first treasury send did not start")
	}
	select {
	case <-entered:
		close(release)
		wg.Wait()
		t.Fatal("a second treasury send ran before the first finished")
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("second treasury send did not start after the first finished")
	}
	wg.Wait()
	if fake.sendCount() != 1 || fake.ethSends != 1 {
		t.Fatalf("erc20 sends=%d eth sends=%d", fake.sendCount(), fake.ethSends)
	}
}

func TestPositionLocksStayInFixedStripes(t *testing.T) {
	if positionLockStripes < 32 {
		t.Fatalf("stripes=%d", positionLockStripes)
	}
	seen := map[uint32]struct{}{}
	for i := 0; i < 1000; i++ {
		s := positionStripe(strings.Repeat("x", i%40) + string(rune(i)))
		if s >= positionLockStripes {
			t.Fatalf("stripe %d out of range", s)
		}
		seen[s] = struct{}{}
	}
	if len(seen) < 16 {
		t.Fatalf("only %d stripes used", len(seen))
	}
	if positionStripe("same") != positionStripe("same") {
		t.Fatal("stripe changed for the same id")
	}
}

func TestHTTPServerLimitsSlowHeaders(t *testing.T) {
	srv := newHTTPServer(":8090", http.NewServeMux())
	// ReadTimeout stays unset. It deadlines the connection for the whole
	// handler, and a claim or withdraw can sit on Base RPC longer than that.
	if srv.ReadHeaderTimeout != 5*time.Second || srv.ReadTimeout != 0 || srv.IdleTimeout != 60*time.Second {
		t.Fatalf("timeouts header=%s read=%s idle=%s", srv.ReadHeaderTimeout, srv.ReadTimeout, srv.IdleTimeout)
	}
	if srv.MaxHeaderBytes != 1<<20 {
		t.Fatalf("max header bytes=%d", srv.MaxHeaderBytes)
	}
}

func TestDepositBodyIsSizeLimited(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	before := len(app.store.All())
	body := `{"amount":"1","asset":"USDC","plan":"classic8","pad":"` + strings.Repeat("a", maxRequestBody) + `"}`
	rec := serve(h, http.MethodPost, "/v1/deposits", body, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
	}
	if len(app.store.All()) != before {
		t.Fatal("oversized body created a position")
	}
}

func TestGetPositionAcceptsHeaderAndDoesNotScanOthers(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	create := func() CreateDepositResult {
		t.Helper()
		rec := serve(h, http.MethodPost, "/v1/deposits", `{"amount":"1","asset":"USDC","plan":"classic8"}`, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("create status=%d body=%q", rec.Code, rec.Body.String())
		}
		var out CreateDepositResult
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	first := create()
	second := create()
	dep := common.HexToAddress(second.Position.DepositAddress)
	fake.addTransfer(dep, &InboundTransfer{
		TxHash: common.HexToHash("0xbb"),
		Token:  testUSDC,
		From:   testFrom,
		To:     dep,
		Amount: big.NewInt(1_000_000),
		Block:  100,
	})

	rec := serve(h, http.MethodGet, "/v1/positions/"+first.Position.ID, "", map[string]string{"X-Claim-Token": first.ClaimToken})
	if rec.Code != http.StatusOK {
		t.Fatalf("header get status=%d body=%q", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), first.ClaimToken) {
		t.Fatal("response echoed the claim token")
	}
	other, ok := app.store.Get(second.Position.ID)
	if !ok || other.Principal != "0" || other.Status != StatusPending {
		t.Fatalf("balance check scanned the other deposit: %+v", other)
	}

	rec = serve(h, http.MethodGet, "/v1/positions/"+first.Position.ID, "", map[string]string{"Authorization": "Bearer " + first.ClaimToken})
	if rec.Code != http.StatusOK {
		t.Fatalf("bearer get status=%d body=%q", rec.Code, rec.Body.String())
	}
}

func TestCORSAllowsClaimAndAdminHeaders(t *testing.T) {
	h := (&Server{app: newTestApp(t, newFakeChain())}).routes()
	rec := serve(h, http.MethodOptions, "/v1/positions/any", "", map[string]string{
		"Origin":                         "https://example.test",
		"Access-Control-Request-Method":  "GET",
		"Access-Control-Request-Headers": "X-Claim-Token",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("options status=%d", rec.Code)
	}
	allow := rec.Header().Get("Access-Control-Allow-Headers")
	for _, want := range []string{"Content-Type", "Authorization", "X-Claim-Token", "X-Admin-Token"} {
		if !strings.Contains(allow, want) {
			t.Fatalf("allow-headers=%q missing %s", allow, want)
		}
	}
}

func TestHTTPClaimAndWithdrawBodiesAreSizeLimited(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	const token = "sekrit"
	seedConfirmed(t, app, "pos-limit", PlanClassic8, big.NewInt(1_000_000), token)
	body := `{"token":"` + token + `","to":"` + testTo.Hex() + `","pad":"` + strings.Repeat("a", maxRequestBody) + `"}`

	rec := serve(h, http.MethodPost, "/v1/positions/pos-limit/claim", body, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("claim status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-limit/withdraw", body, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("withdraw status=%d body=%q", rec.Code, rec.Body.String())
	}
	if fake.sendCount() != 0 {
		t.Fatalf("oversized payout body sent %d transfers", fake.sendCount())
	}
}

func TestHTTPWithdrawRejectsLockedPrincipal(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	h := (&Server{app: app}).routes()
	const token = "sekrit"
	p := NewPosition("pos-locked", "USDC", 6, big.NewInt(1_000_000), PlanClassic8, time.Now().UTC(), app.cfg.LockSeconds, 1, testDep.Hex())
	p.ClaimTokenHash = HashToken(token)
	if !p.AddFunding("0xlocked", testFrom.Hex(), big.NewInt(1_000_000), 1, time.Now().UTC()) {
		t.Fatal("funding rejected")
	}
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}

	rec := serve(h, http.MethodPost, "/v1/positions/pos-locked/withdraw", `{"token":"`+token+`","to":"`+testTo.Hex()+`"}`, nil)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "principal still locked") {
		t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
	}
	if fake.sendCount() != 0 {
		t.Fatalf("locked withdraw sent %d transfers", fake.sendCount())
	}
}
