package main

import (
	"strings"
	"testing"
)

func TestDefaultConfigIsBaseMainnetUSDCOnly(t *testing.T) {
	cfg, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Network != "base-mainnet" {
		t.Fatalf("network=%s", cfg.Network)
	}
	if cfg.ChainID != 8453 {
		t.Fatalf("chain id=%d", cfg.ChainID)
	}
	if cfg.LockSeconds != 31536000 {
		t.Fatalf("lock=%d", cfg.LockSeconds)
	}
	usdc, ok := cfg.Assets["USDC"]
	if !ok {
		t.Fatal("USDC missing")
	}
	if usdc.Decimals != 6 {
		t.Fatalf("USDC decimals=%d", usdc.Decimals)
	}
	if usdc.Address.Hex() != "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" {
		t.Fatalf("wrong Base mainnet USDC address: %s", usdc.Address.Hex())
	}
	if cfg.Assets["USDT"].Address.Hex() != "0x0000000000000000000000000000000000000000" {
		t.Fatal("USDT should remain disabled until contract is verified")
	}
}

func TestMasterSeedAndTreasuryKeyRejectedWhenSetButInvalid(t *testing.T) {
	validSeed := "11"
	for len(validSeed) < 64 {
		validSeed += "11"
	}
	t.Run("bad seed", func(t *testing.T) {
		t.Setenv("FRED_MASTER_SEED_HEX", "zz")
		_, err := LoadConfig()
		if err == nil || !strings.Contains(err.Error(), "FRED_MASTER_SEED_HEX") {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("short seed", func(t *testing.T) {
		t.Setenv("FRED_MASTER_SEED_HEX", "abcd")
		_, err := LoadConfig()
		if err == nil || !strings.Contains(err.Error(), "at least 32 bytes") {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("prefixed seed", func(t *testing.T) {
		t.Setenv("FRED_MASTER_SEED_HEX", "0x"+validSeed+"\n")
		cfg, err := LoadConfig()
		if err != nil {
			t.Fatal(err)
		}
		if len(cfg.MasterSeed) != 32 || cfg.MasterSeed[0] != 0x11 {
			t.Fatalf("seed len=%d first=%x", len(cfg.MasterSeed), cfg.MasterSeed)
		}
	})
	t.Run("bad treasury key", func(t *testing.T) {
		t.Setenv("FRED_TREASURY_PRIVATE_KEY", "zzzz")
		_, err := LoadConfig()
		if err == nil || !strings.Contains(err.Error(), "FRED_TREASURY_PRIVATE_KEY") {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("empty secrets still allowed", func(t *testing.T) {
		t.Setenv("FRED_MASTER_SEED_HEX", "")
		t.Setenv("FRED_TREASURY_PRIVATE_KEY", "")
		cfg, err := LoadConfig()
		if err != nil {
			t.Fatal(err)
		}
		if len(cfg.MasterSeed) != 0 || cfg.TreasuryKey != "" {
			t.Fatalf("seed=%d key=%q", len(cfg.MasterSeed), cfg.TreasuryKey)
		}
	})
}

func TestLockSecondsZeroOrNegativeRejected(t *testing.T) {
	for _, v := range []string{"0", "-1"} {
		t.Run(v, func(t *testing.T) {
			t.Setenv("FRED_LOCK_SECONDS", v)
			_, err := LoadConfig()
			if err == nil || !strings.Contains(err.Error(), "FRED_LOCK_SECONDS") {
				t.Fatalf("err=%v", err)
			}
		})
	}
}
