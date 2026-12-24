package main

import (
	"encoding/hex"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

type AssetConfig struct {
	Symbol   string         `json:"symbol"`
	Address  common.Address `json:"address"`
	Decimals uint8          `json:"decimals"`
}

type Config struct {
	Network       string
	RPCURL        string
	ChainID       int64
	LockSeconds   int64
	Port          string
	StatePath     string
	MasterSeed    []byte
	TreasuryKey   string
	TreasuryAddr  common.Address
	AdminToken    string
	Confirmations uint64
	DepositsOpen  bool
	FirstRun      bool
	Assets        map[string]AssetConfig
}

const yearSeconds = 31_536_000

func LoadConfig() (Config, error) {
	// Zero is rejected: classic accrual divides by the lock, and a zero lock
	// is not a supported "no lock" mode (see accruedClassic for stored rows).
	lock := envInt64("FRED_LOCK_SECONDS", yearSeconds)
	if lock <= 0 {
		return Config{}, fmt.Errorf("FRED_LOCK_SECONDS must be greater than 0, got %d", lock)
	}
	// The full year's interest is paid over the lock, whatever its length. A
	// 365-second lock would pay 8% in six minutes to anyone who asked.
	if lock < yearSeconds && envInt64("FRED_CHAIN_ID", 8453) == 8453 && os.Getenv("FRED_CANARY") != "1" {
		return Config{}, fmt.Errorf("FRED_LOCK_SECONDS=%d would pay a full year's interest in %d seconds. Use %d, or set FRED_CANARY=1 if only you can reach this server", lock, lock, yearSeconds)
	}
	cfg := Config{
		Network:     env("FRED_NETWORK", "base-mainnet"),
		RPCURL:      env("FRED_RPC_URL", "https://mainnet.base.org"),
		ChainID:     envInt64("FRED_CHAIN_ID", 8453),
		LockSeconds: lock,
		Port:        env("PORT", "8090"),
		StatePath:   env("FRED_STATE_PATH", os.Getenv("HOME")+"/.fred/mainnet-state.json"),
		// Base makes a block every 0.2s, so this is about 5 seconds. The old
		// default of 4 dates from 2-second blocks and is now under one.
		Confirmations: uint64(envInt64("FRED_CONFIRMATIONS", 25)),
		// Closed unless someone opens it on purpose. See DEPLOY.md for why.
		DepositsOpen: os.Getenv("FRED_DEPOSITS_OPEN") == "1",
		FirstRun:     os.Getenv("FRED_FIRST_RUN") == "1",
		Assets: map[string]AssetConfig{
			// Base mainnet native USDC. Start USDC-only; enable other tokens only after verifying official Base contracts.
			"USDC": {Symbol: "USDC", Address: common.HexToAddress(env("FRED_USDC_ADDRESS", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")), Decimals: 6},
			"USDT": {Symbol: "USDT", Address: common.HexToAddress(env("FRED_USDT_ADDRESS", "0x0000000000000000000000000000000000000000")), Decimals: 6},
			"DAI":  {Symbol: "DAI", Address: common.HexToAddress(env("FRED_DAI_ADDRESS", "0x0000000000000000000000000000000000000000")), Decimals: 18},
			"OUSD": {Symbol: "OUSD", Address: common.HexToAddress(env("FRED_OUSD_ADDRESS", "0x0000000000000000000000000000000000000000")), Decimals: 18},
		},
	}
	if hexSeed := strings.TrimSpace(os.Getenv("FRED_MASTER_SEED_HEX")); hexSeed != "" {
		hexSeed = strings.TrimPrefix(strings.TrimPrefix(hexSeed, "0x"), "0X")
		b, err := hex.DecodeString(hexSeed)
		if err != nil {
			return Config{}, fmt.Errorf("FRED_MASTER_SEED_HEX: %w", err)
		}
		if len(b) < 32 {
			return Config{}, fmt.Errorf("FRED_MASTER_SEED_HEX must be at least 32 bytes, got %d", len(b))
		}
		cfg.MasterSeed = b
	}
	cfg.TreasuryKey = strings.TrimSpace(os.Getenv("FRED_TREASURY_PRIVATE_KEY"))
	if cfg.TreasuryKey != "" {
		if _, err := PrivateKeyFromHex(cfg.TreasuryKey); err != nil {
			return Config{}, fmt.Errorf("FRED_TREASURY_PRIVATE_KEY: %w", err)
		}
	}
	cfg.AdminToken = os.Getenv("FRED_ADMIN_TOKEN")
	return cfg, nil
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envInt64(k string, d int64) int64 {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
	}
	return d
}
