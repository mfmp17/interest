package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

// This file is the client for the first product: fixed-rate deposits held by
// Fred's own server. It is closed to new money and kept so an old receipt can
// still be read, exported or paid out if that server is running.

func legacyCommand(args []string) error {
	cmd := "positions"
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	switch cmd {
	case "deposit":
		if os.Getenv("INTEREST_LOCAL") == "" {
			return errClosed()
		}
		localDeposit() // the original demo: no server, no chain, no real money
	case "status":
		printStatus()
	case "balance":
		balance()
	case "claim":
		claim()
	case "withdraw":
		withdraw()
	case "positions":
		positionsCommand()
	case "use":
		if len(args) != 1 {
			return errors.New("say which one, like: " + commandName() + " legacy use <position-id>")
		}
		useCommand(args[0])
	case "receipt":
		receiptCommand(args)
	case "support":
		supportCommand()
	case "doctor":
		doctorCommand()
	default:
		return fmt.Errorf("there's no legacy command called %q", cmd)
	}
	return nil
}

func errClosed() error {
	n := commandName()
	return fmt.Errorf("fixed-rate deposits are closed. To earn on dollars, lend them: %s lend 1000\n  Have an old receipt? %s legacy balance", n, n)
}

// apiBase is where the CLI talks to. Overridable with INTEREST_API env var
// so you can point at localhost during dev and prod later.
func apiBase() string {
	if v := os.Getenv("INTEREST_API"); v != "" {
		return v
	}
	return "https://api.fred.cash"
}

type statusResp struct {
	Service            string   `json:"service"`
	APR                float64  `json:"apr"`
	LockDays           int      `json:"lock_days"`
	Assets             []string `json:"assets"`
	TVL                string   `json:"tvl"`
	Status             string   `json:"status"`
	Network            string   `json:"network"`
	ChainID            int64    `json:"chain_id"`
	PrincipalLiability string   `json:"principal_liability"`
	ClaimableLiability string   `json:"claimable_liability"`
	TotalLiability     string   `json:"total_liability"`
	ReserveRatio       string   `json:"reserve_ratio"`
	Underfunded        bool     `json:"underfunded"`
	Shortfall          string   `json:"shortfall"`
	ScannerLatestBlock uint64   `json:"scanner_latest_block"`
	ScannerLastBlock   uint64   `json:"scanner_last_block"`
	ScannerLagBlocks   uint64   `json:"scanner_lag_blocks"`
	ScannerLastScanAt  string   `json:"scanner_last_scan_at"`
	ActivePositions    int      `json:"active_positions"`
	PendingPositions   int      `json:"pending_positions"`
	Treasury           string   `json:"treasury"`
	TreasuryETH        string   `json:"treasury_eth"`
	TreasuryUSDC       string   `json:"treasury_usdc"`
	TreasuryWarning    string   `json:"treasury_warning"`
	ServerTime         string   `json:"server_time"`
}

func fetchStatus() (*statusResp, error) {
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Get(apiBase() + "/v1/status")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("server returned %d: %s", resp.StatusCode, string(body))
	}
	var s statusResp
	if err := json.Unmarshal(body, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

func connect() {
	fmt.Printf("%sConnecting to Fred%s", dim, reset)
	for i := 0; i < 3; i++ {
		time.Sleep(180 * time.Millisecond)
		fmt.Print(".")
	}
	fmt.Println()

	s, err := fetchStatus()
	if err != nil {
		fmt.Printf("\n%s✗ Could not reach Fred.%s\n", "\033[31m", reset)
		fmt.Printf("%s  %v%s\n", dim, err, reset)
		os.Exit(1)
	}

	fmt.Printf("\n%s%s● Connected to Fred%s\n\n", green, bold, reset)
	fmt.Printf("  %sEarn%s   %s%.0f%% APR%s on stablecoins\n", dim, reset, bold, s.APR, reset)
	fmt.Printf("  %sAssets%s %s\n", dim, reset, join(s.Assets))
	fmt.Printf("  %sLock%s   %d days\n", dim, reset, s.LockDays)
	fmt.Printf("  %sTVL%s    %s\n", dim, reset, s.TVL)
	printTreasuryNotice(s)
	fmt.Printf("\n%sYou're in. Run %sfred.cash status%s%s anytime.%s\n", dim, reset+cyan, reset, dim, reset)
}

func printStatus() {
	s, err := fetchStatus()
	if err != nil {
		fmt.Printf("%s✗ offline: %v%s\n", "\033[31m", err, reset)
		os.Exit(1)
	}
	fmt.Printf("%s%s Fred %s\n", bold, s.Status, reset)
	fmt.Printf("  APR:    %.2f%%\n", s.APR)
	fmt.Printf("  Lock:   %d days\n", s.LockDays)
	fmt.Printf("  Assets: %s\n", join(s.Assets))
	fmt.Printf("  TVL:    %s\n", s.TVL)
	if s.TotalLiability != "" {
		fmt.Printf("  Owed:   %s USDC\n", s.TotalLiability)
		fmt.Printf("  Reserve: %s\n", valueOrUnknown(s.ReserveRatio))
	}
	if s.ScannerLatestBlock > 0 {
		fmt.Printf("  Scan:   block %d / %d · lag %d\n", s.ScannerLastBlock, s.ScannerLatestBlock, s.ScannerLagBlocks)
	}
	printTreasuryNotice(s)
	fmt.Printf("  Time:   %s\n", s.ServerTime)
}

func printTreasuryNotice(s *statusResp) {
	if s == nil {
		return
	}
	if s.TreasuryUSDC != "" || s.TreasuryETH != "" {
		fmt.Printf("  %sTreasury%s %s USDC · %s ETH\n", dim, reset, valueOrUnknown(s.TreasuryUSDC), valueOrUnknown(s.TreasuryETH))
	}
	if s.TreasuryWarning != "" {
		fmt.Printf("  %s⚠ %s%s\n", "\033[33m", s.TreasuryWarning, reset)
	}
}

func valueOrUnknown(v string) string {
	if v == "" {
		return "unknown"
	}
	return v
}

func join(xs []string) string {
	out := ""
	for i, x := range xs {
		if i > 0 {
			out += ", "
		}
		out += x
	}
	return out
}
