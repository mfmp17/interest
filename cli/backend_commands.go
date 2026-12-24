package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type receipt struct {
	ID             string `json:"id"`
	Token          string `json:"token"`
	Asset          string `json:"asset"`
	Plan           string `json:"plan"`
	DepositAddress string `json:"deposit_address"`
	Network        string `json:"network"`
	ChainID        int64  `json:"chain_id"`
	CreatedAt      string `json:"created_at"`
}

type receiptStore struct {
	Active   string    `json:"active"`
	Receipts []receipt `json:"receipts"`
}

type backendPosition struct {
	ID                string `json:"id"`
	Asset             string `json:"asset"`
	Decimals          uint8  `json:"decimals"`
	ExpectedPrincipal string `json:"expected_principal"`
	Principal         string `json:"principal"`
	Plan              string `json:"plan"`
	Status            string `json:"status"`
	DepositAddress    string `json:"deposit_address"`
	DepositorAddress  string `json:"depositor_address"`
	CreatedAt         string `json:"created_at"`
	ConfirmedAt       string `json:"confirmed_at"`
	UnlockAt          string `json:"unlock_at"`
	LockSeconds       int64  `json:"lock_seconds"`
	StartBlock        uint64 `json:"start_block"`
	LastScannedBlock  uint64 `json:"last_scanned_block"`
	LastScanAt        string `json:"last_scan_at"`
	InterestPaid      string `json:"interest_paid"`
	InstantPaid       string `json:"instant_paid"`
	PrincipalPaid     bool   `json:"principal_paid"`
	DepositTx         string `json:"deposit_tx"`
	GasTx             string `json:"gas_tx"`
	SweepTx           string `json:"sweep_tx"`
}

type createDepositResp struct {
	Position   backendPosition `json:"position"`
	ClaimToken string          `json:"claim_token"`
	DepositURI string          `json:"deposit_uri"`
	Network    string          `json:"network"`
	ChainID    int64           `json:"chain_id"`
}

type positionResp struct {
	Position              backendPosition `json:"position"`
	Claimable             string          `json:"claimable"`
	ClaimableDisplay      string          `json:"claimable_display"`
	PrincipalDisplay      string          `json:"principal_display"`
	ExpectedDisplay       string          `json:"expected_display"`
	MissingDisplay        string          `json:"missing_display"`
	ExtraDisplay          string          `json:"extra_display"`
	FundingCount          int             `json:"funding_count"`
	DepositBalance        string          `json:"deposit_balance"`
	DepositBalanceDisplay string          `json:"deposit_balance_display"`
}

type txResp struct {
	TxHash string `json:"tx_hash"`
	Amount string `json:"amount"`
	Asset  string `json:"asset"`
}

func balance() {
	if os.Getenv("INTEREST_LOCAL") != "" {
		localBalance()
		return
	}
	backendBalance()
}

func claim() {
	if os.Getenv("INTEREST_LOCAL") != "" {
		localClaim()
		return
	}
	backendClaim()
}

func withdraw() {
	if os.Getenv("INTEREST_LOCAL") != "" {
		localWithdraw()
		return
	}
	backendWithdraw()
}

func backendBalance() {
	r, ok := activeReceipt()
	if !ok {
		fmt.Printf("\n  No receipt found. Run %sfred.cash deposit%s first.\n\n", cyan, reset)
		return
	}
	pos, err := fetchPosition(r)
	if err != nil {
		fmt.Printf("\n%s✗ balance failed:%s %v\n\n", "\033[31m", reset, err)
		os.Exit(1)
	}
	p := pos.Position
	fmt.Printf("\n  %s%s● Fred position%s\n", green, bold, reset)
	fmt.Printf("    Status          %s\n", p.Status)
	fmt.Printf("    Principal       %s %s\n", pos.PrincipalDisplay, p.Asset)
	fmt.Printf("    Target          %s %s\n", pos.ExpectedDisplay, p.Asset)
	if pos.MissingDisplay != "0.00" {
		fmt.Printf("    Missing top-up  %s%s %s%s   ← send more anytime to same address\n", bold, pos.MissingDisplay, p.Asset, reset)
	}
	if pos.ExtraDisplay != "0.00" {
		fmt.Printf("    Extra accepted  %s%s %s%s   ← counted as principal\n", green, pos.ExtraDisplay, p.Asset, reset)
	}
	fmt.Printf("    Fundings        %d\n", pos.FundingCount)
	fmt.Printf("    Plan            %s\n", planLabel(p.Plan))
	fmt.Printf("    Claimable       %s %s\n", pos.ClaimableDisplay, p.Asset)
	fmt.Printf("    Deposit address %s\n", short(p.DepositAddress))
	if pos.DepositBalanceDisplay != "" {
		fmt.Printf("    Wallet balance  %s %s\n", pos.DepositBalanceDisplay, p.Asset)
	}
	if p.LastScannedBlock > 0 {
		fmt.Printf("    Last scanned    block %d", p.LastScannedBlock)
		if p.LastScanAt != "" {
			fmt.Printf(" · %s", p.LastScanAt)
		}
		fmt.Println()
	}
	if p.DepositTx != "" {
		fmt.Printf("    Deposit tx      %s\n", short(p.DepositTx))
	}
	if p.SweepTx != "" {
		fmt.Printf("    Sweep tx        %s\n", short(p.SweepTx))
	}
	if p.UnlockAt != "" {
		fmt.Printf("    Unlocks         %s\n", p.UnlockAt)
	}
	if s, err := fetchStatus(); err == nil {
		printTreasuryNotice(s)
	}
	fmt.Println()
}

func backendClaim() {
	r, ok := activeReceipt()
	if !ok {
		fmt.Printf("\n  No receipt found.\n\n")
		return
	}
	pos, err := fetchPosition(r)
	if err != nil {
		fmt.Printf("\n%s✗ claim failed:%s %v\n\n", "\033[31m", reset, err)
		os.Exit(1)
	}
	if pos.Position.Plan != planClassic {
		fmt.Printf("\n  Claim is for Classic 8%%. Use %sfred.cash withdraw%s for Instant 5%%.\n\n", cyan, reset)
		return
	}
	if s, err := fetchStatus(); err == nil {
		printTreasuryNotice(s)
	}
	to := payoutAddress(pos.Position)
	if to == "" {
		return
	}
	var out txResp
	if err := apiJSON("POST", "/v1/positions/"+url.PathEscape(r.ID)+"/claim", map[string]string{"token": r.Token, "to": to}, &out, nil); err != nil {
		fmt.Printf("\n%s✗ claim failed:%s %v\n\n", "\033[31m", reset, err)
		os.Exit(1)
	}
	fmt.Printf("\n  %s✓ Claim sent%s tx: %s\n\n", green, reset, out.TxHash)
}

func backendWithdraw() {
	r, ok := activeReceipt()
	if !ok {
		fmt.Printf("\n  No receipt found.\n\n")
		return
	}
	pos, err := fetchPosition(r)
	if err != nil {
		fmt.Printf("\n%s✗ withdraw failed:%s %v\n\n", "\033[31m", reset, err)
		os.Exit(1)
	}
	if s, err := fetchStatus(); err == nil {
		printTreasuryNotice(s)
	}
	to := payoutAddress(pos.Position)
	if to == "" {
		return
	}
	if pos.Position.Plan == planInstant && pos.Claimable != "0" {
		var out txResp
		if err := apiJSON("POST", "/v1/positions/"+url.PathEscape(r.ID)+"/claim", map[string]string{"token": r.Token, "to": to}, &out, nil); err != nil {
			fmt.Printf("\n%s✗ instant payout failed:%s %v\n", "\033[31m", reset, err)
		} else {
			fmt.Printf("\n  %s✓ Instant payout sent%s tx: %s\n", green, reset, out.TxHash)
		}
	}
	var out txResp
	if err := apiJSON("POST", "/v1/positions/"+url.PathEscape(r.ID)+"/withdraw", map[string]string{"token": r.Token, "to": to}, &out, nil); err != nil {
		fmt.Printf("\n  Principal not withdrawn: %v\n\n", err)
		return
	}
	fmt.Printf("\n  %s✓ Principal withdrawn%s tx: %s\n\n", green, reset, out.TxHash)
}

func apiJSON(method, path string, in any, out any, headers map[string]string) error {
	var body io.Reader
	if in != nil {
		b, _ := json.Marshal(in)
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(apiBase(), "/")+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("content-type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("server returned %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

func fetchPosition(r receipt) (*positionResp, error) {
	var out positionResp
	err := apiJSON("GET", "/v1/positions/"+url.PathEscape(r.ID), nil, &out, map[string]string{"X-Claim-Token": r.Token})
	return &out, err
}

func receiptPath() string {
	dir := filepath.Join(os.Getenv("HOME"), ".interest")
	_ = os.MkdirAll(dir, 0o700)
	return filepath.Join(dir, "receipts.json")
}

func readReceipts() (receiptStore, error) {
	var st receiptStore
	b, err := os.ReadFile(receiptPath())
	if errors.Is(err, os.ErrNotExist) {
		return st, nil
	}
	if err != nil {
		return st, err
	}
	if err := json.Unmarshal(b, &st); err != nil {
		return st, fmt.Errorf("%s can't be read, so it was left alone: %w", receiptPath(), err)
	}
	return st, nil
}

func loadReceipts() receiptStore {
	st, err := readReceipts()
	if err != nil {
		fmt.Fprintf(os.Stderr, "\n  %v\n", err)
	}
	return st
}

// saveReceipt must succeed before anyone is told to send money: the claim
// token in it is the only way to get a deposit back.
func saveReceipt(r receipt) error {
	st, err := readReceipts()
	if err != nil {
		return err
	}
	st.Active = r.ID
	st.Receipts = append(st.Receipts, r)
	return ExportReceiptStore(receiptPath(), st)
}

func activeReceipt() (receipt, bool) {
	st := loadReceipts()
	for _, r := range st.Receipts {
		if r.ID == st.Active {
			return r, true
		}
	}
	if len(st.Receipts) > 0 {
		return st.Receipts[len(st.Receipts)-1], true
	}
	return receipt{}, false
}

// payoutAddress has no default on purpose. The old one was whoever sent money
// first, which could be an exchange or a stranger, and it was shown shortened,
// which is what lookalike-address scams rely on.
func payoutAddress(backendPosition) string {
	to := prompt("  Send it to which address? Paste all of it: ")
	if !isAddress(to) {
		fmt.Println("  That isn't a full address, so nothing was sent.")
		return ""
	}
	fmt.Printf("\n  %s\n\n", to)
	if strings.ToLower(prompt("  Check every character. Send to that address? [y/N] ")) != "y" {
		fmt.Println("  Cancelled.")
		return ""
	}
	return to
}

func planLabel(p string) string {
	if p == planInstant {
		return "Instant 5%"
	}
	return "Classic 8%"
}
