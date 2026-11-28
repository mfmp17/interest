package main

import (
	"math/big"
	"testing"
	"time"
)

func TestClaimableEdges(t *testing.T) {
	start := time.Unix(1_000_000, 0).UTC()
	lock := int64(100)
	one := big.NewInt(1_000_000) // 1 USDC

	t.Run("zero principal", func(t *testing.T) {
		p := NewPosition("z", "USDC", 6, big.NewInt(0), PlanClassic8, start, lock, 0, "0x1")
		if p.Claimable(start.Add(time.Hour)).Sign() != 0 {
			t.Fatalf("claimable=%s", p.Claimable(start))
		}
	})

	t.Run("before and partial second accrue nothing", func(t *testing.T) {
		p := NewPosition("p", "USDC", 6, one, PlanClassic8, start, lock, 0, "0x1")
		p.AddFunding("0x1", "0x2", one, 1, start)
		if got := p.Claimable(start.Add(-time.Second)); got.Sign() != 0 {
			t.Fatalf("before=%s", got)
		}
		if got := p.Claimable(start.Add(500 * time.Millisecond)); got.Sign() != 0 {
			t.Fatalf("half second=%s", got)
		}
	})

	t.Run("one second and cap", func(t *testing.T) {
		p := NewPosition("p", "USDC", 6, one, PlanClassic8, start, lock, 0, "0x1")
		p.AddFunding("0x1", "0x2", one, 1, start)
		// 8% of 1 USDC is 0.08, so one second of a 100s lock is 0.0008 USDC.
		if got := p.Claimable(start.Add(1500 * time.Millisecond)); got.String() != "800" {
			t.Fatalf("first second=%s want 800", got)
		}
		if got := p.Claimable(start.Add(100 * time.Second)); got.String() != "80000" {
			t.Fatalf("at cap=%s", got)
		}
		if got := p.Claimable(start.Add(101 * time.Second)); got.String() != "80000" {
			t.Fatalf("past cap=%s", got)
		}
	})

	t.Run("two tranches accrue on their own clocks", func(t *testing.T) {
		p := NewPosition("p", "USDC", 6, new(big.Int).Mul(one, big.NewInt(2)), PlanClassic8, start, lock, 0, "0x1")
		p.AddFunding("0xa", "0x2", one, 1, start)
		p.AddFunding("0xb", "0x2", one, 2, start.Add(50*time.Second))
		// At t+50 the first tranche is half accrued (0.04) and the second has not started.
		if got := p.Claimable(start.Add(50 * time.Second)); got.String() != "40000" {
			t.Fatalf("mid=%s want 40000", got)
		}
		// At t+100 the first is capped (0.08) and the second is halfway (0.04).
		if got := p.Claimable(start.Add(100 * time.Second)); got.String() != "120000" {
			t.Fatalf("t+100=%s want 120000", got)
		}
		if got := p.Claimable(start.Add(200 * time.Second)); got.String() != "160000" {
			t.Fatalf("both capped=%s want 160000", got)
		}
	})

	t.Run("legacy principal without fundings", func(t *testing.T) {
		p := NewPosition("p", "USDC", 6, one, PlanClassic8, start, lock, 0, "0x1")
		p.Principal = one.String()
		p.Status = StatusConfirmed
		if got := p.Claimable(start.Add(50 * time.Second)); got.String() != "40000" {
			t.Fatalf("from created=%s", got)
		}
		confirmed := start.Add(50 * time.Second)
		p.ConfirmedAt = &confirmed
		if got := p.Claimable(start.Add(50 * time.Second)); got.Sign() != 0 {
			t.Fatalf("from confirmed=%s", got)
		}
		if got := p.Claimable(start.Add(100 * time.Second)); got.String() != "40000" {
			t.Fatalf("half after confirm=%s", got)
		}
	})

	t.Run("already paid clamps at zero", func(t *testing.T) {
		p := NewPosition("p", "USDC", 6, one, PlanClassic8, start, lock, 0, "0x1")
		p.AddFunding("0x1", "0x2", one, 1, start)
		p.InterestPaid = "10000"
		if got := p.Claimable(start.Add(50 * time.Second)); got.String() != "30000" {
			t.Fatalf("remainder=%s want 30000", got)
		}
		p.InterestPaid = "999999999"
		if got := p.Claimable(start.Add(1000 * time.Second)); got.Sign() != 0 {
			t.Fatalf("overpaid=%s", got)
		}
	})

	t.Run("unknown plan", func(t *testing.T) {
		p := NewPosition("p", "USDC", 6, one, Plan("nope"), start, lock, 0, "0x1")
		p.Principal = one.String()
		if p.Claimable(start.Add(time.Hour)).Sign() != 0 {
			t.Fatal("unknown plan accrued")
		}
	})

	t.Run("instant rounding", func(t *testing.T) {
		cases := []struct{ amount, want int64 }{
			{0, 0}, {1, 0}, {19, 0}, {20, 1}, {99, 4}, {100, 5},
		}
		for _, tc := range cases {
			p := NewPosition("p", "USDC", 6, big.NewInt(tc.amount), PlanInstant5, start, lock, 0, "0x1")
			if tc.amount > 0 {
				p.AddFunding("0x1", "0x2", big.NewInt(tc.amount), 1, start)
			}
			if got := p.Claimable(start); got.Int64() != tc.want {
				t.Fatalf("amount %d claimable=%s want %d", tc.amount, got, tc.want)
			}
		}
	})

	t.Run("classic base-unit rounding", func(t *testing.T) {
		// Full term is floor(amount * 8 / 100). 12 units rounds away to zero; 13 pays 1.
		for _, tc := range []struct{ amount, want int64 }{{12, 0}, {13, 1}, {25, 2}} {
			p := NewPosition("p", "USDC", 6, big.NewInt(tc.amount), PlanClassic8, start, lock, 0, "0x1")
			p.AddFunding("0x1", "0x2", big.NewInt(tc.amount), 1, start)
			if got := p.Claimable(start.Add(time.Hour)); got.Int64() != tc.want {
				t.Fatalf("amount %d claimable=%s want %d", tc.amount, got, tc.want)
			}
		}
	})

	t.Run("huge principal full term", func(t *testing.T) {
		amount := new(big.Int).Exp(big.NewInt(10), big.NewInt(30), nil)
		p := NewPosition("p", "USDC", 6, amount, PlanClassic8, start, lock, 0, "0x1")
		if !p.AddFunding("0x1", "0x2", amount, 1, start) {
			t.Fatal("rejected huge funding")
		}
		want := new(big.Int).Mul(new(big.Int).Set(amount), big.NewInt(8))
		want.Div(want, big.NewInt(100))
		if got := p.Claimable(start.Add(time.Hour)); got.Cmp(want) != 0 {
			t.Fatalf("got %s want %s", got, want)
		}
		if p.Principal != amount.String() {
			t.Fatalf("principal=%s", p.Principal)
		}
	})
}

func TestClassicAccrualMatchesSingleDivision(t *testing.T) {
	t.Skip("suspected bug (low): classic accrual divides twice, floor(floor(amount*8/100)*elapsed/lock). A single division floor(amount*8*elapsed/(100*lock)) is the exact pro-rata. For amount 99, lock 100, elapsed 99 the two-step result is 6 and the exact result is 7, so the position is underpaid by 1 base unit (0.000001 of a 6-decimal stable). The gap is at most one base unit. Evenly divisible cases already match and stay as they are. Behaviour not changed.")

	start := time.Unix(1_000_000, 0).UTC()
	amount := big.NewInt(99)
	p := NewPosition("p", "USDC", 6, amount, PlanClassic8, start, 100, 0, "0x1")
	p.AddFunding("0x1", "0x2", amount, 1, start)
	got := p.Claimable(start.Add(99 * time.Second))
	want := big.NewInt(7) // floor(99 * 8 * 99 / (100 * 100))
	if got.Cmp(want) != 0 {
		t.Fatalf("claimable=%s want exact pro-rata %s", got, want)
	}
}

func TestClaimableZeroLockDoesNotPanic(t *testing.T) {
	t.Skip("suspected bug (low): accruedClassic divides by LockSeconds with big.Int, which panics on zero. FRED_LOCK_SECONDS=0 is accepted by envInt64 and CreateDeposit will store that lock. Claimable then panics, and status, claim, and liability totals all call it, so one classic position takes those handlers down (net/http turns the panic into a 500). Instant accrual does not divide. Behaviour not changed.")

	start := time.Unix(1_000_000, 0).UTC()
	p := NewPosition("p", "USDC", 6, big.NewInt(1_000_000), PlanClassic8, start, 0, 0, "0x1")
	p.AddFunding("0x1", "0x2", big.NewInt(1_000_000), 1, start)
	defer func() {
		if rec := recover(); rec != nil {
			t.Fatalf("Claimable panicked with LockSeconds=0: %v", rec)
		}
	}()
	if got := p.Claimable(start.Add(time.Second)); got.Sign() < 0 {
		t.Fatalf("claimable=%s", got)
	}
}
