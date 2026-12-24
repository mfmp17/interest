package main

import (
	"context"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

func TestClaimPaysAccruedInterestOnce(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	principal := big.NewInt(1_000_000) // 1 USDC, full-term classic interest is 0.08
	seedConfirmed(t, app, "pos-claim", PlanClassic8, principal, token)
	ctx := context.Background()

	// Half of the capped interest is already on the books; the rest is still owed.
	p, _ := app.store.Get("pos-claim")
	p.InterestPaid = "30000"
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}

	res, err := app.Claim(ctx, "pos-claim", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	if res.Amount != "50000" || res.Asset != "USDC" || res.TxHash == "" {
		t.Fatalf("result=%+v", res)
	}
	if fake.sendCount() != 1 || fake.sends[0].amount.String() != "50000" || fake.sends[0].to != testTo || fake.sends[0].token != testUSDC {
		t.Fatalf("send=%+v", fake.sends)
	}
	if res.TxHash != fake.sends[0].hash.Hex() {
		t.Fatalf("tx=%s recorded=%s", res.TxHash, fake.sends[0].hash.Hex())
	}
	stored, _ := app.store.Get("pos-claim")
	if stored.InterestPaid != "80000" || stored.PrincipalPaid || stored.Status != StatusConfirmed {
		t.Fatalf("after claim: interest=%s paid=%v status=%s", stored.InterestPaid, stored.PrincipalPaid, stored.Status)
	}

	if _, err := app.Claim(ctx, "pos-claim", token, testTo.Hex()); err == nil || err.Error() != "nothing claimable" {
		t.Fatalf("replay err=%v", err)
	}
	if fake.sendCount() != 1 {
		t.Fatalf("replay sent again: %d", fake.sendCount())
	}
}

func TestClaimRejectsBadTokenAndUnconfirmed(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos", PlanClassic8, big.NewInt(1_000_000), token)
	ctx := context.Background()

	cases := []struct {
		name, id, token, want string
	}{
		{"missing", "nope", token, "position not found"},
		{"empty token", "pos", "", "bad claim token"},
		{"wrong token", "pos", "other", "bad claim token"},
		{"whitespace", "pos", "sekrit ", "bad claim token"},
		{"other position token", "pos", "sekrit-b", "bad claim token"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := app.Claim(ctx, tc.id, tc.token, testTo.Hex())
			if err == nil || err.Error() != tc.want {
				t.Fatalf("err=%v want %s", err, tc.want)
			}
		})
	}
	if fake.sendCount() != 0 {
		t.Fatalf("sends=%d", fake.sendCount())
	}
	if got, _ := app.store.Get("pos"); got.InterestPaid != "0" {
		t.Fatalf("interest changed to %s", got.InterestPaid)
	}

	pending := NewPosition("pend", "USDC", 6, big.NewInt(1), PlanClassic8, time.Now().UTC(), 100, 2, testDep.Hex())
	pending.ClaimTokenHash = HashToken(token)
	if err := app.store.Upsert(pending); err != nil {
		t.Fatal(err)
	}
	if _, err := app.Claim(ctx, "pend", token, testTo.Hex()); err == nil || err.Error() != "position not confirmed" {
		t.Fatalf("pending err=%v", err)
	}

	app.cfg.TreasuryKey = ""
	if _, err := app.Claim(ctx, "pos", token, testTo.Hex()); err == nil || err.Error() != "treasury key missing" {
		t.Fatalf("missing key err=%v", err)
	}
	app.cfg.TreasuryKey = "not-a-key"
	if _, err := app.Claim(ctx, "pos", token, testTo.Hex()); err == nil {
		t.Fatal("invalid treasury key was accepted")
	}
	if fake.sendCount() != 0 {
		t.Fatalf("sends=%d", fake.sendCount())
	}
}

func TestInstantClaimZerosBalanceAndSecondFundingAccruesAgain(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos-inst", PlanInstant5, big.NewInt(1_000_000), token)
	ctx := context.Background()

	res, err := app.Claim(ctx, "pos-inst", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	if res.Amount != "50000" { // 5% of 1 USDC
		t.Fatalf("amount=%s", res.Amount)
	}
	stored, _ := app.store.Get("pos-inst")
	if stored.InstantPaid != "0" {
		t.Fatalf("instant=%s", stored.InstantPaid)
	}
	if _, err := app.Claim(ctx, "pos-inst", token, testTo.Hex()); err == nil || err.Error() != "nothing claimable" {
		t.Fatalf("replay err=%v", err)
	}

	// A later top-up earns its own 5% and can be claimed. The first 5% stays paid.
	later := time.Now().UTC()
	stored.AddFunding("0xtopup", testFrom.Hex(), big.NewInt(2_000_000), 2, later)
	if err := app.store.Upsert(stored); err != nil {
		t.Fatal(err)
	}
	res, err = app.Claim(ctx, "pos-inst", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	if res.Amount != "100000" { // 5% of the new 2 USDC only
		t.Fatalf("top-up claim=%s", res.Amount)
	}
	if fake.sendCount() != 2 {
		t.Fatalf("sends=%d", fake.sendCount())
	}
}

func TestClaimPaysHugeInstantBalanceExactly(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos-huge", PlanInstant5, big.NewInt(1), token)
	huge := new(big.Int).Exp(big.NewInt(10), big.NewInt(40), nil)
	p, _ := app.store.Get("pos-huge")
	p.InstantPaid = huge.String()
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	res, err := app.Claim(context.Background(), "pos-huge", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	if res.Amount != huge.String() || fake.sends[0].amount.Cmp(huge) != 0 {
		t.Fatalf("amount=%s", res.Amount)
	}
}

func TestWithdrawPaysPrincipalOnceWhenUnlocked(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	principal := big.NewInt(1_000_000)
	seedConfirmed(t, app, "pos-wd", PlanClassic8, principal, token)
	ctx := context.Background()

	// Still inside the lock: funding was 200s ago and the lock is 100s, so
	// rewrite the unlock into the future without touching principal.
	p, _ := app.store.Get("pos-wd")
	p.UnlockAt = time.Now().Add(time.Hour).UTC()
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	if _, err := app.WithdrawPrincipal(ctx, "pos-wd", token, testTo.Hex()); err == nil || err.Error() != "principal still locked" {
		t.Fatalf("locked err=%v", err)
	}
	if fake.sendCount() != 0 {
		t.Fatal("sent while locked")
	}

	p, _ = app.store.Get("pos-wd")
	p.UnlockAt = time.Now().Add(-time.Second).UTC()
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	res, err := app.WithdrawPrincipal(ctx, "pos-wd", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	// Closing pays everything owed: the principal and the 8% never claimed.
	owed := new(big.Int).Add(principal, pct(principal, 8))
	if res.Amount != owed.String() || res.Asset != "USDC" {
		t.Fatalf("result=%+v, want %s", res, owed)
	}
	if fake.sends[0].amount.Cmp(owed) != 0 || fake.sends[0].to != testTo {
		t.Fatalf("send=%+v", fake.sends[0])
	}
	stored, _ := app.store.Get("pos-wd")
	if !stored.PrincipalPaid || stored.Status != StatusClosed {
		t.Fatalf("after withdraw: paid=%v status=%s", stored.PrincipalPaid, stored.Status)
	}
	if stored.InterestPaid != pct(principal, 8).String() {
		t.Fatalf("interest=%s", stored.InterestPaid)
	}
	if _, err := app.WithdrawPrincipal(ctx, "pos-wd", token, testTo.Hex()); err == nil || err.Error() != "position not confirmed" {
		t.Fatalf("replay err=%v", err)
	}
	if _, err := app.Claim(ctx, "pos-wd", token, testTo.Hex()); err == nil || err.Error() != "position not confirmed" {
		t.Fatalf("claim after close err=%v", err)
	}
	if fake.sendCount() != 1 {
		t.Fatalf("sends=%d", fake.sendCount())
	}
}

func TestWithdrawRejectsBadTokenAndSendsZeroPrincipal(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos", PlanClassic8, big.NewInt(1_000_000), token)
	ctx := context.Background()
	if _, err := app.WithdrawPrincipal(ctx, "missing", token, testTo.Hex()); err == nil || err.Error() != "position not found" {
		t.Fatalf("missing err=%v", err)
	}
	if _, err := app.WithdrawPrincipal(ctx, "pos", "nope", testTo.Hex()); err == nil || err.Error() != "bad claim token" {
		t.Fatalf("token err=%v", err)
	}
	if fake.sendCount() != 0 {
		t.Fatal("sent on rejected withdraw")
	}

	// A confirmed, unlocked, zero-principal position is closed by a 0-value send.
	zero := NewPosition("zero", "USDC", 6, big.NewInt(0), PlanClassic8, time.Now().UTC(), 100, 8, testDep.Hex())
	zero.ClaimTokenHash = HashToken(token)
	zero.Status = StatusConfirmed
	zero.UnlockAt = time.Now().Add(-time.Second).UTC()
	if err := app.store.Upsert(zero); err != nil {
		t.Fatal(err)
	}
	res, err := app.WithdrawPrincipal(ctx, "zero", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	if res.Amount != "0" || fake.sendCount() != 1 || fake.sends[0].amount.Sign() != 0 {
		t.Fatalf("zero withdraw result=%+v sends=%d", res, fake.sendCount())
	}
	if got, _ := app.store.Get("zero"); got.Status != StatusClosed || !got.PrincipalPaid {
		t.Fatalf("zero position status=%s paid=%v", got.Status, got.PrincipalPaid)
	}
}

func TestClaimAndWithdrawRejectMalformedRecipient(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	recipients := []struct{ id, to string }{
		{"pos-bad-addr", "not-an-address"},
		{"pos-short-addr", "0x1234"},
		{"pos-zero-addr", "0x0000000000000000000000000000000000000000"},
	}
	for _, tc := range recipients {
		seedConfirmed(t, app, tc.id, PlanInstant5, big.NewInt(1_000_000), token)
		before := fake.sendCount()
		_, claimErr := app.Claim(context.Background(), tc.id, token, tc.to)
		_, withErr := app.WithdrawPrincipal(context.Background(), tc.id, token, tc.to)
		if claimErr == nil || withErr == nil || fake.sendCount() != before ||
			!strings.Contains(claimErr.Error(), "invalid payout address") ||
			!strings.Contains(withErr.Error(), "invalid payout address") {
			t.Fatalf("recipient %q accepted: claimErr=%v withdrawErr=%v sends=%d (zero address is %s)", tc.to, claimErr, withErr, fake.sendCount(), common.Address{}.Hex())
		}
	}

	h := (&Server{app: app}).routes()
	rec := serve(h, http.MethodPost, "/v1/positions/pos-bad-addr/claim", `{"token":"`+token+`","to":"not-an-address"}`, nil)
	if rec.Code != http.StatusBadRequest || fake.sendCount() != 0 {
		t.Fatalf("claim status=%d body=%q sends=%d", rec.Code, rec.Body.String(), fake.sendCount())
	}
	rec = serve(h, http.MethodPost, "/v1/positions/pos-zero-addr/withdraw", `{"token":"`+token+`","to":"0x0000000000000000000000000000000000000000"}`, nil)
	if rec.Code != http.StatusBadRequest || fake.sendCount() != 0 {
		t.Fatalf("withdraw status=%d body=%q sends=%d", rec.Code, rec.Body.String(), fake.sendCount())
	}
}

func TestConcurrentClaimsPayInterestOnce(t *testing.T) {
	const n = 8
	fake := newFakeChain()
	entered := make(chan struct{}, n)
	release := make(chan struct{})
	fake.beforeSend = func() {
		entered <- struct{}{}
		<-release
	}
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos-race", PlanInstant5, big.NewInt(1_000_000), token)

	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = app.Claim(context.Background(), "pos-race", token, testTo.Hex())
		}(i)
	}
	got := 0
	deadline := time.After(2 * time.Second)
collect:
	for got < n {
		select {
		case <-entered:
			got++
		case <-deadline:
			break collect
		}
	}
	close(release)
	wg.Wait()
	if got != 1 || fake.sendCount() != 1 {
		t.Fatalf("overlapping claims entered send %d times and recorded %d sends (errs %v); want 1 and 1", got, fake.sendCount(), errs)
	}
	paid := 0
	for _, err := range errs {
		if err == nil {
			paid++
		}
	}
	if paid != 1 || fake.sends[0].amount.String() != "50000" || fake.sends[0].to != testTo {
		t.Fatalf("successful claims=%d send=%+v errs=%v", paid, fake.sends[0], errs)
	}
	if stored, _ := app.store.Get("pos-race"); stored.InstantPaid != "0" {
		t.Fatalf("instant balance=%s", stored.InstantPaid)
	}
}

func TestConcurrentWithdrawsPayPrincipalOnce(t *testing.T) {
	const n = 8
	fake := newFakeChain()
	entered := make(chan struct{}, n)
	release := make(chan struct{})
	fake.beforeSend = func() {
		entered <- struct{}{}
		<-release
	}
	app := newTestApp(t, fake)
	const token = "sekrit"
	principal := big.NewInt(1_000_000)
	seedConfirmed(t, app, "pos-wd-race", PlanClassic8, principal, token)

	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = app.WithdrawPrincipal(context.Background(), "pos-wd-race", token, testTo.Hex())
		}(i)
	}
	got := 0
	deadline := time.After(2 * time.Second)
collect:
	for got < n {
		select {
		case <-entered:
			got++
		case <-deadline:
			break collect
		}
	}
	close(release)
	wg.Wait()
	if got != 1 || fake.sendCount() != 1 {
		t.Fatalf("overlapping withdraws entered send %d times and recorded %d sends (errs %v); want 1 and 1", got, fake.sendCount(), errs)
	}
	paid := 0
	for _, err := range errs {
		if err == nil {
			paid++
		}
	}
	owed := new(big.Int).Add(principal, pct(principal, 8))
	if paid != 1 || fake.sends[0].amount.Cmp(owed) != 0 || fake.sends[0].to != testTo {
		t.Fatalf("successful withdraws=%d send=%+v errs=%v", paid, fake.sends[0], errs)
	}
	stored, _ := app.store.Get("pos-wd-race")
	if !stored.PrincipalPaid || stored.Status != StatusClosed {
		t.Fatalf("paid=%v status=%s", stored.PrincipalPaid, stored.Status)
	}
}

func TestClaimAndWithdrawLeaveBooksUnchangedWhenSendFails(t *testing.T) {
	fake := newFakeChain()
	fake.sendErr = errString("rpc down")
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos-send-fail", PlanInstant5, big.NewInt(1_000_000), token)
	ctx := context.Background()

	if _, err := app.Claim(ctx, "pos-send-fail", token, testTo.Hex()); err == nil || err.Error() != "rpc down" {
		t.Fatalf("claim err=%v", err)
	}
	got, _ := app.store.Get("pos-send-fail")
	if got.InstantPaid != "50000" || got.PrincipalPaid || got.Status != StatusConfirmed {
		t.Fatalf("claim failure mutated books: %+v", got)
	}

	if _, err := app.WithdrawPrincipal(ctx, "pos-send-fail", token, testTo.Hex()); err == nil || err.Error() != "rpc down" {
		t.Fatalf("withdraw err=%v", err)
	}
	got, _ = app.store.Get("pos-send-fail")
	if got.PrincipalPaid || got.Status != StatusConfirmed || got.InstantPaid != "50000" {
		t.Fatalf("withdraw failure mutated books: %+v", got)
	}
	if fake.sendCount() != 0 {
		t.Fatalf("failed send was recorded: %d", fake.sendCount())
	}

	fake.sendErr = nil
	res, err := app.Claim(ctx, "pos-send-fail", token, testTo.Hex())
	if err != nil {
		t.Fatal(err)
	}
	if res.Amount != "50000" || fake.sendCount() != 1 {
		t.Fatalf("retry claim=%+v sends=%d", res, fake.sendCount())
	}
}

func TestNothingIsSentThatCannotBeSaved(t *testing.T) {
	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos-persist", PlanInstant5, big.NewInt(1_000_000), token)

	dir := filepath.Dir(app.store.path)
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	_, err := app.Claim(context.Background(), "pos-persist", token, testTo.Hex())
	if err == nil || !strings.Contains(err.Error(), "nothing was sent") {
		t.Fatalf("claim err=%v", err)
	}
	if got, _ := app.store.Get("pos-persist"); fake.broadcasts != 0 || got.PendingPayout != nil || got.InstantPaid != "50000" {
		t.Fatalf("broadcasts=%d position=%+v", fake.broadcasts, got)
	}

	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if res, err := app.Claim(context.Background(), "pos-persist", token, testTo.Hex()); err != nil || res.Amount != "50000" || fake.sendCount() != 1 {
		t.Fatalf("retry res=%+v err=%v sends=%d", res, err, fake.sendCount())
	}
}

type errString string

func (e errString) Error() string { return string(e) }
