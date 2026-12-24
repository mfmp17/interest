package main

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

func TestScanOnceAccumulatesPartialTopUpAndIgnoresReplay(t *testing.T) {
	fake := newFakeChain()
	fake.latest = 100
	app := newTestApp(t, fake)
	ctx := context.Background()

	p := NewPosition("pos-scan", "USDC", 6, big.NewInt(10_000_000), PlanInstant5, time.Unix(1_000, 0).UTC(), app.cfg.LockSeconds, 3, testDep.Hex())
	p.StartBlock = 100
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}

	fake.addTransfer(testDep, transfer(testUSDC, "0x01", 4_000_000, 100))
	if err := app.ScanOnce(ctx); err != nil {
		t.Fatal(err)
	}
	got := mustPosition(t, app, "pos-scan")
	if got.Status != StatusConfirmed || got.Principal != "4000000" || len(got.Fundings) != 1 {
		t.Fatalf("after partial: status=%s principal=%s fundings=%d", got.Status, got.Principal, len(got.Fundings))
	}
	if got.MissingPrincipal().String() != "6000000" {
		t.Fatalf("missing=%s", got.MissingPrincipal())
	}
	if got.Claimable(time.Now()).String() != "200000" { // 5% of 4 USDC
		t.Fatalf("instant=%s", got.Claimable(time.Now()))
	}
	if got.DepositorAddress != testFrom.Hex() {
		t.Fatalf("depositor=%s", got.DepositorAddress)
	}

	// Replay the same tx hash inside a later range, plus the rest of the target.
	fake.mu.Lock()
	fake.latest = 110
	fake.mu.Unlock()
	fake.addTransfer(testDep, transfer(testUSDC, "0x02", 6_000_000, 105))
	fake.addTransfer(testDep, transfer(testUSDC, "0x01", 9_000_000, 106))
	if err := app.ScanOnce(ctx); err != nil {
		t.Fatal(err)
	}
	got = mustPosition(t, app, "pos-scan")
	if got.Principal != "10000000" || len(got.Fundings) != 2 || got.ExtraPrincipal().Sign() != 0 {
		t.Fatalf("after top-up: principal=%s fundings=%d extra=%s", got.Principal, len(got.Fundings), got.ExtraPrincipal())
	}
	if got.Claimable(time.Now()).String() != "500000" {
		t.Fatalf("instant after top-up=%s", got.Claimable(time.Now()))
	}

	fake.mu.Lock()
	fake.latest = 120
	fake.mu.Unlock()
	fake.addTransfer(testDep, transfer(testUSDC, "0x03", 1_000_000, 115))
	fake.addTransfer(testDep, transfer(testUSDC, "0x02", 6_000_000, 116)) // duplicate of the top-up
	if err := app.ScanOnce(ctx); err != nil {
		t.Fatal(err)
	}
	got = mustPosition(t, app, "pos-scan")
	if got.Principal != "11000000" || got.ExtraPrincipal().String() != "1000000" || len(got.Fundings) != 3 {
		t.Fatalf("after extra: principal=%s extra=%s fundings=%d", got.Principal, got.ExtraPrincipal(), len(got.Fundings))
	}
	if got.Claimable(time.Now()).String() != "550000" {
		t.Fatalf("instant after extra=%s", got.Claimable(time.Now()))
	}
}

func TestScanOnceAlertsOnUnsupportedAndCountsAlternateStable(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	p := NewPosition("pos-alert", "USDC", 6, big.NewInt(10_000_000), PlanClassic8, time.Unix(1_000, 0).UTC(), 100, 4, testDep.Hex())
	p.StartBlock = 100
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	random := common.HexToAddress("0x0000000000000000000000000000000000000099")
	fake.addTransfer(testDep, transfer(testUSDT, "0x10", 1_000_000, 100))
	fake.addTransfer(testDep, transfer(testDAI, "0x11", 5, 100))
	fake.addTransfer(testDep, transfer(random, "0x12", 7, 100))
	fake.addTransfer(testDep, transfer(testUSDC, "0x13", 0, 100))
	fake.addTransfer(testDep, transfer(testUSDT, "0x10", 1_000_000, 100))

	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := mustPosition(t, app, "pos-alert")
	if got.Principal != "1000000" || got.Status != StatusConfirmed {
		t.Fatalf("principal=%s status=%s", got.Principal, got.Status)
	}
	if len(got.AdminAlerts) != 3 {
		t.Fatalf("alerts=%d %#v", len(got.AdminAlerts), got.AdminAlerts)
	}
	if !got.HasAlert("alternate_stable_accepted", common.HexToHash("0x10").Hex(), testUSDT.Hex()) {
		t.Fatal("missing alternate stable alert")
	}
	if !got.HasAlert("unsupported_token_decimals", common.HexToHash("0x11").Hex(), testDAI.Hex()) {
		t.Fatal("missing decimals alert")
	}
	if !got.HasAlert("unsupported_token", common.HexToHash("0x12").Hex(), random.Hex()) {
		t.Fatal("missing unsupported alert")
	}
}

func TestScanOnceSkipsClosedAndStopsOnChainErrors(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	p := NewPosition("pos-closed", "USDC", 6, big.NewInt(1), PlanClassic8, time.Unix(1_000, 0).UTC(), 100, 5, testDep.Hex())
	p.StartBlock = 50
	p.Status = StatusClosed
	p.PrincipalPaid = true
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	fake.addTransfer(testDep, transfer(testUSDC, "0x20", 5_000_000, 100))
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := mustPosition(t, app, "pos-closed")
	if got.Principal != "0" || len(got.Fundings) != 0 || got.LastScannedBlock != 0 {
		t.Fatalf("closed position changed: principal=%s scanned=%d", got.Principal, got.LastScannedBlock)
	}

	fake.latestErr = errors.New("no head")
	if err := app.ScanOnce(context.Background()); err == nil {
		t.Fatal("expected latest-block error")
	}
	fake.latestErr = nil
	fake.inboundErr = errors.New("rpc down")
	open := NewPosition("pos-open", "USDC", 6, big.NewInt(1), PlanClassic8, time.Unix(1_000, 0).UTC(), 100, 6, testDep.Hex())
	open.StartBlock = 100
	if err := app.store.Upsert(open); err != nil {
		t.Fatal(err)
	}
	if err := app.ScanOnce(context.Background()); err == nil {
		t.Fatal("expected log error")
	}
	if mustPosition(t, app, "pos-open").Status != StatusPending {
		t.Fatal("position confirmed despite log error")
	}
}

func TestScanOnceCreditsEveryLogSharingATransaction(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	p := NewPosition("pos-multi", "USDC", 6, big.NewInt(10_000_000), PlanClassic8, time.Unix(1_000, 0).UTC(), 100, 7, testDep.Hex())
	p.StartBlock = 100
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	fake.addTransfer(testDep, transfer(testUSDC, "0x77", 1_000_000, 100))
	fake.addTransfer(testDep, transfer(testUSDT, "0x77", 2_000_000, 100))
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := mustPosition(t, app, "pos-multi")
	if got.Principal != "3000000" {
		t.Fatalf("principal=%s want 3000000 from both logs in tx 0x77", got.Principal)
	}
	if !got.HasAlert("alternate_stable_accepted", common.HexToHash("0x77").Hex(), testUSDT.Hex()) {
		t.Fatal("second stable in the same transaction raised no alert")
	}

	// Replaying both logs under the same tx hash must not credit them again.
	fake.mu.Lock()
	fake.latest = 110
	fake.mu.Unlock()
	fake.addTransfer(testDep, transfer(testUSDC, "0x77", 1_000_000, 105))
	fake.addTransfer(testDep, transfer(testUSDT, "0x77", 2_000_000, 105))
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	got = mustPosition(t, app, "pos-multi")
	if got.Principal != "3000000" || len(got.Fundings) != 2 || len(got.AdminAlerts) != 1 {
		t.Fatalf("replay principal=%s fundings=%d alerts=%d", got.Principal, len(got.Fundings), len(got.AdminAlerts))
	}

	// Two legs of the same token are different logs and both count.
	fake.mu.Lock()
	fake.latest = 120
	fake.mu.Unlock()
	leg1 := transfer(testUSDC, "0x88", 4, 115)
	leg1.LogIndex = 1
	leg2 := transfer(testUSDC, "0x88", 5, 115)
	leg2.LogIndex = 2
	fake.addTransfer(testDep, leg1)
	fake.addTransfer(testDep, leg2)
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	got = mustPosition(t, app, "pos-multi")
	if got.Principal != "3000009" || len(got.Fundings) != 4 {
		t.Fatalf("same-token legs principal=%s fundings=%d", got.Principal, len(got.Fundings))
	}
	fake.mu.Lock()
	fake.latest = 130
	fake.mu.Unlock()
	again1 := transfer(testUSDC, "0x88", 4, 125)
	again1.LogIndex = 1
	again2 := transfer(testUSDC, "0x88", 5, 125)
	again2.LogIndex = 2
	fake.addTransfer(testDep, again1)
	fake.addTransfer(testDep, again2)
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	got = mustPosition(t, app, "pos-multi")
	if got.Principal != "3000009" || len(got.Fundings) != 4 {
		t.Fatalf("same-token replay principal=%s fundings=%d", got.Principal, len(got.Fundings))
	}
}

func transfer(token common.Address, tx string, amount int64, block uint64) *InboundTransfer {
	amt := big.NewInt(amount)
	return &InboundTransfer{
		TxHash: common.HexToHash(tx),
		Token:  token,
		From:   testFrom,
		To:     testDep,
		Amount: amt,
		Block:  block,
	}
}

func mustPosition(t *testing.T, app *App, id string) *Position {
	t.Helper()
	p, ok := app.store.Get(id)
	if !ok {
		t.Fatalf("missing position %s", id)
	}
	return p
}
