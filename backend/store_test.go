package main

import (
	"math/big"
	"path/filepath"
	"testing"
	"time"
)

func TestStorePersistsPositionsAndNextIndex(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}

	idx, err := st.NextIndex()
	if err != nil || idx != 0 {
		t.Fatalf("first index=%d err=%v want 0", idx, err)
	}
	p := NewPosition("p1", "USDC", 6, big.NewInt(1000), PlanClassic8, time.Unix(1, 0), 365, idx, "0xabc")
	if err := st.Upsert(p); err != nil {
		t.Fatal(err)
	}

	st2, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	if next, err := st2.NextIndex(); err != nil || next != 1 {
		t.Fatalf("next index after reload=%d err=%v want 1", next, err)
	}
	got, ok := st2.Get("p1")
	if !ok {
		t.Fatal("position missing after reload")
	}
	if got.DepositAddress != "0xabc" || got.ExpectedPrincipal != "1000" || got.Principal != "0" {
		t.Fatalf("bad loaded position: %+v", got)
	}
}
