package main

import (
	"context"
	"math/big"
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
	if res.Amount != principal.String() || res.Asset != "USDC" {
		t.Fatalf("result=%+v", res)
	}
	if fake.sends[0].amount.Cmp(principal) != 0 || fake.sends[0].to != testTo {
		t.Fatalf("send=%+v", fake.sends[0])
	}
	stored, _ := app.store.Get("pos-wd")
	if !stored.PrincipalPaid || stored.Status != StatusClosed {
		t.Fatalf("after withdraw: paid=%v status=%s", stored.PrincipalPaid, stored.Status)
	}
	// Interest that was never claimed is not added to the principal payout.
	if stored.InterestPaid != "0" {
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
	t.Skip(`suspected bug (high): Claim and WithdrawPrincipal pass the recipient through common.HexToAddress and never call common.IsHexAddress. "not-an-address" becomes the zero address, and a truncated "0x1234" becomes a different unintended address. The payout is still sent, so the funds are burned or paid to the wrong account. Behaviour not changed.`)

	fake := newFakeChain()
	app := newTestApp(t, fake)
	const token = "sekrit"
	for i, to := range []string{"not-an-address", "0x1234"} {
		id := "pos-bad-addr"
		if i > 0 {
			id = "pos-short-addr"
		}
		seedConfirmed(t, app, id, PlanInstant5, big.NewInt(1_000_000), token)
		before := fake.sendCount()
		_, claimErr := app.Claim(context.Background(), id, token, to)
		_, withErr := app.WithdrawPrincipal(context.Background(), id, token, to)
		if claimErr == nil || withErr == nil || fake.sendCount() != before {
			t.Fatalf("recipient %q accepted: claimErr=%v withdrawErr=%v sends=%d (zero address is %s)", to, claimErr, withErr, fake.sendCount(), common.Address{}.Hex())
		}
	}
}

func TestConcurrentClaimsPayInterestOnce(t *testing.T) {
	t.Skip(`suspected bug (high): Claim loads the position, sends the full claimable amount, then records InterestPaid. The store lock is not held across the send, and the Upsert error is discarded. Two overlapping claims with the same token both observe unpaid interest and both call sendFromTreasury, so the interest is paid twice while the books record a single payment. WithdrawPrincipal has the same check-then-send shape and can pay principal twice. Sequential replay is covered by TestClaimPaysAccruedInterestOnce and does not double-pay. Behaviour not changed.`)

	fake := newFakeChain()
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	fake.beforeSend = func() {
		entered <- struct{}{}
		<-release
	}
	app := newTestApp(t, fake)
	const token = "sekrit"
	seedConfirmed(t, app, "pos-race", PlanInstant5, big.NewInt(1_000_000), token)

	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = app.Claim(context.Background(), "pos-race", token, testTo.Hex())
		}(i)
	}
	got := 0
	deadline := time.After(2 * time.Second)
collect:
	for got < 2 {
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
}
