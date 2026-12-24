package main

import (
	"testing"
	"time"
)

func TestClassicAccrualCapsAtEightPercent(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	p := Position{
		Plan:      planClassic,
		Principal: 1000,
		CreatedAt: start,
		UnlockAt:  start.AddDate(0, 0, lockDays),
	}
	if got := p.classicAccrued(start.Add(-time.Hour)); got != 0 {
		t.Fatalf("accrued before start=%v", got)
	}
	half := start.Add(time.Duration(lockDays) * 12 * time.Hour)
	if got := p.classicAccrued(half); got != 40 {
		t.Fatalf("halfway accrued=%v want 40", got)
	}
	if got := p.claimable(half); got != 40 {
		t.Fatalf("halfway claimable=%v want 40", got)
	}
	later := start.AddDate(2, 0, 0)
	if got := p.classicAccrued(later); got != 80 {
		t.Fatalf("capped accrued=%v want 80", got)
	}
	p.InterestPaid = 80
	if got := p.claimable(later); got != 0 {
		t.Fatalf("claimable after full claim=%v", got)
	}
	p.InterestPaid = 100
	if got := p.claimable(later); got != 0 {
		t.Fatalf("claimable after over-claim=%v", got)
	}
}

func TestInstantAndUnknownPlanClaimable(t *testing.T) {
	now := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	p := Position{Plan: planInstant, Principal: 1000, InstantPaid: 50, CreatedAt: now}
	if got := p.claimable(now); got != 50 {
		t.Fatalf("instant claimable=%v", got)
	}
	if got := p.classicAccrued(now); got != 0 {
		t.Fatalf("instant plan accrued=%v", got)
	}
	p.Plan = "other"
	if got := p.claimable(now); got != 0 {
		t.Fatalf("unknown plan claimable=%v", got)
	}
}

func TestDaysLeftAndUnlocked(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	unlock := start.AddDate(0, 0, 10)
	p := Position{UnlockAt: unlock}
	if p.unlocked(unlock.Add(-time.Second)) {
		t.Fatal("unlocked before UnlockAt")
	}
	if !p.unlocked(unlock) {
		t.Fatal("locked at UnlockAt")
	}
	if got := p.daysLeft(start); got != 10 {
		t.Fatalf("daysLeft=%d want 10", got)
	}
	if got := p.daysLeft(unlock.Add(48 * time.Hour)); got != 0 {
		t.Fatalf("daysLeft after unlock=%d", got)
	}
}
