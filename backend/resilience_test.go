package main

import (
	"context"
	"errors"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

func TestServerWontStartWithoutItsLedger(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can read anything")
	}
	path := filepath.Join(t.TempDir(), "state.json")
	const ledger = `{"next_derive_index":7,"positions":[{"id":"customer","principal":"10000000"}]}`
	if err := os.WriteFile(path, []byte(ledger), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0); err != nil { // what a volume with the wrong owner looks like
		t.Fatal(err)
	}
	if _, err := OpenStore(path); err == nil {
		t.Fatal("started with a ledger it couldn't read")
	}
	_ = os.Chmod(path, 0o600)
	if b, _ := os.ReadFile(path); string(b) != ledger {
		t.Fatalf("ledger was changed to %s", b)
	}
	_ = os.WriteFile(path, []byte(ledger[:40]), 0o600)
	if _, err := OpenStore(path); err == nil {
		t.Fatal("started with a damaged ledger")
	}
}

func TestDepositAddressIsNeverHandedOutUnsaved(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can write anywhere")
	}
	fake := newFakeChain()
	app := newTestApp(t, fake)
	dir := filepath.Dir(app.cfg.StatePath)
	_ = os.Chmod(dir, 0o500)
	_, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanClassic8)
	_ = os.Chmod(dir, 0o700)
	if err == nil {
		t.Fatal("gave out an address that a restart would give to somebody else")
	}
}

func TestDepositNeedsBaseAndAnAmount(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	fake.latestErr = errors.New("rate limited")
	if _, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanClassic8); err == nil {
		t.Fatal("opened a deposit with no block to start looking from")
	}
	fake.latestErr = nil
	if _, err := app.CreateDeposit(context.Background(), "0", "USDC", PlanClassic8); err == nil {
		t.Fatal("opened a deposit of nothing")
	}
	if n := len(app.store.All()); n != 0 {
		t.Fatalf("%d positions were created", n)
	}
}

func TestScannerCatchesUpAfterMonthsOffline(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	fake.latest = 48_300_000
	r, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanClassic8)
	if err != nil {
		t.Fatal(err)
	}
	to := common.HexToAddress(r.Position.DepositAddress)
	fake.addTransfer(to, &InboundTransfer{TxHash: common.HexToHash("0x1"), Token: testUSDC, From: testFrom, To: to, Amount: big.NewInt(10_000_000), Block: 49_000_000})
	fake.latest = 74_600_000 // July to December, in Base blocks

	last := r.Position.StartBlock
	for i := 0; i < 400; i++ {
		if err := app.ScanOnce(context.Background()); err != nil {
			t.Fatal(err)
		}
		p, _ := app.store.Get(r.Position.ID)
		if p.LastScannedBlock-last > maxScanSpan {
			t.Fatalf("one pass covered %d blocks", p.LastScannedBlock-last)
		}
		if last = p.LastScannedBlock; last >= fake.latest {
			if p.Principal != "10000000" {
				t.Fatalf("caught up but missed the deposit: %+v", p)
			}
			return
		}
	}
	t.Fatalf("never caught up; reached %d", last)
}

func TestOnePositionsTroubleDoesNotHideTheOthers(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	first, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanClassic8)
	if err != nil {
		t.Fatal(err)
	}
	second, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanClassic8)
	if err != nil {
		t.Fatal(err)
	}
	to := common.HexToAddress(second.Position.DepositAddress)
	fake.inboundErrFor = map[common.Address]error{common.HexToAddress(first.Position.DepositAddress): errors.New("too many logs")}
	fake.addTransfer(to, &InboundTransfer{TxHash: common.HexToHash("0x2"), Token: testUSDC, From: testFrom, To: to, Amount: big.NewInt(10_000_000), Block: 110})
	fake.latest = 120
	if err := app.ScanOnce(context.Background()); err == nil || !strings.Contains(err.Error(), first.Position.ID) {
		t.Fatalf("the trouble wasn't reported: %v", err)
	}
	if p, _ := app.store.Get(second.Position.ID); p.Status != StatusConfirmed {
		t.Fatalf("second customer's deposit is still %s", p.Status)
	}
}

func TestDepositsAreClosedUnlessOpenedOnPurpose(t *testing.T) {
	cfg, err := LoadConfig()
	if err != nil || cfg.DepositsOpen {
		t.Fatalf("open=%v err=%v", cfg.DepositsOpen, err)
	}
	app := newTestApp(t, newFakeChain())
	app.cfg.DepositsOpen = false
	h := (&Server{app: app}).routes()
	rec := serve(h, http.MethodPost, "/v1/deposits", `{"amount":"10","asset":"USDC","plan":"classic8"}`, nil)
	if rec.Code != http.StatusGone || !strings.Contains(rec.Body.String(), "closed") || len(app.store.All()) != 0 {
		t.Fatalf("status=%d body=%q", rec.Code, rec.Body)
	}
	if body := serve(h, http.MethodGet, "/v1/status", "", nil).Body.String(); !strings.Contains(body, "closed to new deposits") {
		t.Fatalf("status says %s", body)
	}
}

func TestShortLockOnMainnetNeedsACanary(t *testing.T) {
	t.Setenv("FRED_LOCK_SECONDS", "365")
	if _, err := LoadConfig(); err == nil {
		t.Fatal("mainnet would pay a year's interest in six minutes")
	}
	t.Setenv("FRED_CANARY", "1")
	if _, err := LoadConfig(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FRED_CANARY", "")
	t.Setenv("FRED_CHAIN_ID", "84532")
	if _, err := LoadConfig(); err != nil {
		t.Fatalf("testnets can lock for as long as they like: %v", err)
	}
}

func payoutFixture(t *testing.T) (*fakeChain, *App, func() (*TxResult, error), func() (*TxResult, error)) {
	t.Helper()
	old := minedTimeout
	minedTimeout = 20 * time.Millisecond
	t.Cleanup(func() { minedTimeout = old })
	fake := newFakeChain()
	app := newTestApp(t, fake)
	seedConfirmed(t, app, "p", PlanClassic8, big.NewInt(10_000_000), "tok")
	claim := func() (*TxResult, error) { return app.Claim(context.Background(), "p", "tok", testTo.Hex()) }
	withdraw := func() (*TxResult, error) {
		return app.WithdrawPrincipal(context.Background(), "p", "tok", testTo.Hex())
	}
	return fake, app, claim, withdraw
}

func TestFailedPayoutIsStillOwed(t *testing.T) {
	fake, app, _, withdraw := payoutFixture(t)
	fake.set(func() { fake.reverted = true })
	if _, err := withdraw(); err == nil || !strings.Contains(err.Error(), "nothing was paid") {
		t.Fatalf("err=%v", err)
	}
	p, _ := app.store.Get("p")
	if p.PrincipalPaid || p.Status == StatusClosed || p.PendingPayout != nil {
		t.Fatalf("closed by a transfer that failed: %+v", p)
	}
	fake.set(func() { fake.reverted = false })
	res, err := withdraw()
	if err != nil || res.Amount != "10800000" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if p, _ = app.store.Get("p"); !p.PrincipalPaid || p.InterestPaid != "800000" || fake.sendCount() != 1 {
		t.Fatalf("paid=%v interest=%s sends=%d", p.PrincipalPaid, p.InterestPaid, fake.sendCount())
	}
}

func TestLostReplyPaysOnce(t *testing.T) {
	fake, app, claim, _ := payoutFixture(t)
	fake.set(func() { fake.lostReply = true })
	if res, err := claim(); err != nil || res.Amount != "800000" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if _, err := claim(); err == nil || err.Error() != "nothing claimable" {
		t.Fatalf("second claim err=%v", err)
	}
	if p, _ := app.store.Get("p"); p.InterestPaid != "800000" || fake.sendCount() != 1 {
		t.Fatalf("interest=%s sends=%d", p.InterestPaid, fake.sendCount())
	}
}

func TestCustomerHangingUpDoesNotPayTwice(t *testing.T) {
	fake, app, claim, _ := payoutFixture(t)
	ctx, hangUp := context.WithCancel(context.Background())
	fake.beforeSend = hangUp
	if _, err := app.Claim(ctx, "p", "tok", testTo.Hex()); err != nil {
		t.Fatalf("the payout stopped halfway: %v", err)
	}
	fake.beforeSend = nil
	if _, err := claim(); err == nil || fake.sendCount() != 1 {
		t.Fatalf("err=%v sends=%d", err, fake.sendCount())
	}
}

func TestRestartBeforeSendingFinishesTheSamePayout(t *testing.T) {
	fake, app, claim, withdraw := payoutFixture(t)
	fake.set(func() { fake.dropped = true })
	for i := 0; i < 3; i++ {
		if _, err := claim(); err == nil || !strings.Contains(err.Error(), "won't be paid twice") {
			t.Fatalf("err=%v", err)
		}
	}
	if _, err := withdraw(); err == nil {
		t.Fatal("signed a second payout while the first was open")
	}
	reopened, err := OpenStore(app.cfg.StatePath)
	if err != nil {
		t.Fatal(err)
	}
	app.store = reopened
	fake.set(func() { fake.dropped = false })
	if res, err := claim(); err != nil || res.Amount != "800000" || fake.sendCount() != 1 || len(fake.signed) != 1 {
		t.Fatalf("res=%+v err=%v sends=%d signed=%d", res, err, fake.sendCount(), len(fake.signed))
	}
	if res, err := withdraw(); err != nil || res.Amount != "10000000" || fake.sendCount() != 2 {
		t.Fatalf("res=%+v err=%v sends=%d", res, err, fake.sendCount())
	}
}

func TestPayoutThatLostItsPlaceCanBeMadeAgain(t *testing.T) {
	fake, _, claim, _ := payoutFixture(t)
	fake.set(func() { fake.dropped, fake.narrowLogs = true, true })
	_, _ = claim()
	fake.spend() // the treasury sent something else instead
	if _, err := claim(); err == nil || !strings.Contains(err.Error(), "isn't confirmed yet") {
		t.Fatalf("gave up on it from blocks not everyone has seen: %v", err)
	}
	fake.later(200)
	if _, err := claim(); err == nil || !strings.Contains(err.Error(), "nothing was paid") {
		t.Fatalf("err=%v", err)
	}
	fake.set(func() { fake.dropped = false })
	if res, err := claim(); err != nil || res.Amount != "800000" || fake.sendCount() != 1 {
		t.Fatalf("res=%+v err=%v sends=%d", res, err, fake.sendCount())
	}
}

func TestNodeWithoutTheReceiptDoesNotPayTwice(t *testing.T) {
	fake, app, claim, _ := payoutFixture(t)
	fake.set(func() { fake.pruned = true })
	for i := 0; i < 3; i++ { // it has landed, and nobody says so
		if _, err := claim(); err == nil || !strings.Contains(err.Error(), "isn't confirmed yet") {
			t.Fatalf("err=%v", err)
		}
	}
	fake.later(200)
	if res, err := claim(); err != nil || res.Amount != "800000" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if p, _ := app.store.Get("p"); p.PendingPayout != nil || p.InterestPaid != "800000" || fake.sendCount() != 1 {
		t.Fatalf("position=%+v sends=%d", p, fake.sendCount())
	}
}

func TestPayoutThatGasOutgrewIsRaisedNotRepeated(t *testing.T) {
	fake, app, claim, _ := payoutFixture(t)
	fake.set(func() { fake.underpriced = true })
	res, err := claim()
	if err != nil || res.Amount != "800000" || fake.sendCount() != 1 {
		t.Fatalf("res=%+v err=%v sends=%d", res, err, fake.sendCount())
	}
	nonces := map[uint64]bool{}
	for _, tx := range fake.signed {
		nonces[tx.nonce] = true
	}
	if len(fake.signed) != 2 || len(nonces) != 1 {
		t.Fatalf("%d signed with %d nonces, so more than one could land", len(fake.signed), len(nonces))
	}
	if p, _ := app.store.Get("p"); p.InterestPaid != "800000" || res.TxHash != fake.sends[0].hash.Hex() {
		t.Fatalf("interest=%s, told them %s, really %s", p.InterestPaid, res.TxHash, fake.sends[0].hash.Hex())
	}
}

func TestEmptyTreasurySaysSo(t *testing.T) {
	fake, _, claim, _ := payoutFixture(t)
	fake.set(func() { fake.broke = true })
	if _, err := claim(); err == nil || !strings.Contains(err.Error(), "run out of gas") {
		t.Fatalf("err=%v", err)
	}
	fake.set(func() { fake.broke = false })
	if res, err := claim(); err != nil || res.Amount != "800000" || fake.sendCount() != 1 {
		t.Fatalf("res=%+v err=%v sends=%d", res, err, fake.sendCount())
	}
}

func TestOnlyTheRightPayoutCanBeCleared(t *testing.T) {
	fake, app, claim, _ := payoutFixture(t)
	fake.set(func() { fake.dropped = true })
	_, _ = claim()
	p, _ := app.store.Get("p")
	h := (&Server{app: app}).routes()
	admin := map[string]string{"X-Admin-Token": "admin-test-token"}
	clear := func(method, tx string, header map[string]string) int {
		return serve(h, method, "/v1/admin/positions/p/clear-payout?tx="+tx, "", header).Code
	}
	if clear(http.MethodPost, p.PendingPayout.TxHash, nil) != http.StatusForbidden ||
		clear(http.MethodGet, p.PendingPayout.TxHash, admin) != http.StatusMethodNotAllowed ||
		clear(http.MethodPost, "0xother", admin) != http.StatusConflict {
		t.Fatal("cleared by the wrong request")
	}
	if code := clear(http.MethodPost, p.PendingPayout.TxHash, admin); code != http.StatusOK {
		t.Fatalf("status=%d", code)
	}
	fake.set(func() { fake.dropped = false })
	if res, err := claim(); err != nil || res.Amount != "800000" || fake.sendCount() != 1 {
		t.Fatalf("res=%+v err=%v sends=%d", res, err, fake.sendCount())
	}
}

func TestRescanLeavesCreditedMoneyAlone(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	r, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanClassic8)
	if err != nil {
		t.Fatal(err)
	}
	fake.addTransfer(common.HexToAddress(r.Position.DepositAddress), transferTo(r.Position, "0x5", testFrom, 10_000_000, 110))
	fake.latest = 120
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	p, _ := app.store.Get(r.Position.ID)
	p.LastScannedBlock = 0 // a row from before scans kept their place
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	app.cfg.DepositsOpen = false
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if p, _ = app.store.Get(r.Position.ID); len(p.AdminAlerts) != 0 || p.Principal != "10000000" {
		t.Fatalf("told to return money that's still counted: %+v", p.AdminAlerts)
	}
}

func transferTo(p *Position, tx string, from common.Address, amount int64, block uint64) *InboundTransfer {
	return &InboundTransfer{TxHash: common.HexToHash(tx), Token: testUSDC, From: from, To: common.HexToAddress(p.DepositAddress), Amount: big.NewInt(amount), Block: block}
}

func TestClosedCoversAddressesGivenOutBefore(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	app.cfg.LockSeconds = 365
	r, err := app.CreateDeposit(context.Background(), "10", "USDC", PlanInstant5)
	if err != nil {
		t.Fatal(err)
	}
	app.cfg.DepositsOpen = false
	fake.addTransfer(common.HexToAddress(r.Position.DepositAddress), transferTo(r.Position, "0x1", testFrom, 62_500_000_000, 110))
	fake.latest = 120
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	p, _ := app.store.Get(r.Position.ID)
	if p.Principal != "0" || p.Claimable(time.Now().Add(time.Hour)).Sign() != 0 || p.Status != StatusPending {
		t.Fatalf("took new money while closed: %+v", p)
	}
	if len(p.AdminAlerts) != 1 || p.AdminAlerts[0].Kind != "not_credited" || p.AdminAlerts[0].Amount != "62500000000" {
		t.Fatalf("nobody was told to send it back: %+v", p.AdminAlerts)
	}
}

func TestStrangersCentCannotExtendTheLock(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	seedConfirmed(t, app, "p", PlanClassic8, big.NewInt(10_000_000), "tok")
	before, _ := app.store.Get("p")
	fake.addTransfer(testDep, transferTo(before, "0x9", testTo, 1, 50)) // not the address that opened it
	if err := app.ScanOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	after, _ := app.store.Get("p")
	if !after.UnlockAt.Equal(before.UnlockAt) || after.Principal != before.Principal {
		t.Fatalf("unlock moved from %s to %s", before.UnlockAt, after.UnlockAt)
	}
	if _, err := app.WithdrawPrincipal(context.Background(), "p", "tok", testTo.Hex()); err != nil {
		t.Fatalf("customer locked out: %v", err)
	}
}

func TestMistypedAddressIsRefused(t *testing.T) {
	const good = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
	for _, a := range []string{good, strings.ToLower(good), "0x" + strings.ToUpper(good[2:])} {
		if _, err := parsePayoutAddress(a); err != nil {
			t.Errorf("%s: %v", a, err)
		}
	}
	if _, err := parsePayoutAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02914"); err == nil {
		t.Error("accepted an address with a wrong character")
	}
}

func TestOnlyABrandNewServerStartsEmpty(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := Config{Network: "test", ChainID: 1, StatePath: filepath.Join(t.TempDir(), "gone", "state.json")}
	if _, err := EnsureDevSecrets(cfg); err == nil || !strings.Contains(err.Error(), "FRED_MASTER_SEED_HEX") {
		t.Fatalf("made up new keys: %v", err)
	}
	if _, err := NewApp(context.Background(), cfg); err == nil || !strings.Contains(err.Error(), "no ledger") {
		t.Fatalf("started without its ledger: %v", err)
	}
	cfg.FirstRun = true
	if got, err := EnsureDevSecrets(cfg); err != nil || len(got.MasterSeed) != 32 || got.TreasuryKey == "" {
		t.Fatalf("a first run should create keys: %v", err)
	}
	cfg.FirstRun = false
	if _, err := EnsureDevSecrets(cfg); err != nil {
		t.Fatalf("and later runs should find them: %v", err)
	}
}
