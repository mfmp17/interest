package main

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"math/big"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

type App struct {
	cfg      Config
	store    *Store
	chain    chainAPI
	treasury *big.Int

	// treasurySendMu covers every transaction signed by the treasury key.
	// PendingNonceAt and SendTransaction have to be one critical section:
	// two positions can claim at once, and a shared nonce lets one
	// submission replace the other after both were recorded as paid.
	treasurySendMu sync.Mutex

	// posStripes is a fixed set of locks. A map keyed by the caller's id
	// would grow forever: claim and withdraw lock before they know the id
	// exists, and those routes are unauthenticated.
	posStripes [positionLockStripes]sync.Mutex
}

const positionLockStripes = 256

func NewApp(ctx context.Context, cfg Config) (*App, error) {
	// A volume that didn't mount looks just like a new server. Say which it is.
	if _, err := os.Stat(cfg.StatePath); errors.Is(err, os.ErrNotExist) && !cfg.FirstRun {
		return nil, fmt.Errorf("no ledger at %s. If this server has run before, its volume is missing. If it's brand new, start it once with FRED_FIRST_RUN=1", cfg.StatePath)
	}
	st, err := OpenStore(cfg.StatePath)
	if err != nil {
		return nil, err
	}
	cc, err := NewChainClient(ctx, cfg.RPCURL, cfg.ChainID)
	if err != nil {
		return nil, err
	}
	return &App{cfg: cfg, store: st, chain: cc}, nil
}

func (a *App) Close() {
	if a.chain != nil {
		a.chain.Close()
	}
}

// lockPosition is the exclusion for one position's payout and deposit bookkeeping.
// It is held across the treasury transfer so two claims or withdraws cannot both
// observe the same unpaid balance and both send. Distinct ids share a stripe when
// their hashes collide; that only adds waiting, it does not drop the exclusion.
func (a *App) lockPosition(id string) func() {
	mu := &a.posStripes[positionStripe(id)]
	mu.Lock()
	return mu.Unlock
}

func positionStripe(id string) uint32 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(id))
	return h.Sum32() % positionLockStripes
}

func (a *App) withTreasurySend(fn func() (common.Hash, error)) (common.Hash, error) {
	a.treasurySendMu.Lock()
	defer a.treasurySendMu.Unlock()
	return fn()
}

type CreateDepositResult struct {
	Position   *Position `json:"position"`
	ClaimToken string    `json:"claim_token"`
	DepositURI string    `json:"deposit_uri"`
	Network    string    `json:"network"`
	ChainID    int64     `json:"chain_id"`
}

var errDepositsClosed = errors.New("Fixed-rate deposits are closed. Get the current version with: fred.cash update")

func (a *App) CreateDeposit(ctx context.Context, amountStr, assetSymbol string, plan Plan) (*CreateDepositResult, error) {
	if !a.cfg.DepositsOpen {
		return nil, errDepositsClosed
	}
	asset, ok := a.cfg.Assets[assetSymbol]
	if !ok {
		return nil, fmt.Errorf("unsupported asset %s", assetSymbol)
	}
	if asset.Address == (common.Address{}) {
		return nil, fmt.Errorf("asset %s has no token address configured", assetSymbol)
	}
	if plan != PlanClassic8 && plan != PlanInstant5 {
		return nil, errors.New("invalid plan")
	}
	amount, err := ParseUnits(amountStr, asset.Decimals)
	if err != nil {
		return nil, err
	}
	if amount.Sign() == 0 {
		return nil, errors.New("the amount has to be more than zero")
	}
	// Without a starting block the scanner would search from the beginning of
	// the chain and never reach today.
	startBlock, err := a.chain.LatestBlock(ctx)
	if err != nil {
		return nil, fmt.Errorf("can't reach Base right now, so no deposit was opened: %w", err)
	}
	idx, err := a.store.NextIndex()
	if err != nil {
		return nil, err
	}
	wallet, err := DeriveDepositAddress(a.cfg.MasterSeed, idx)
	if err != nil {
		return nil, err
	}
	id, err := NewToken(12)
	if err != nil {
		return nil, err
	}
	claim, err := NewToken(24)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	p := NewPosition(id, asset.Symbol, asset.Decimals, amount, plan, now, a.cfg.LockSeconds, idx, wallet.Address.Hex())
	p.ClaimTokenHash = HashToken(claim)
	p.StartBlock = startBlock
	if err := a.store.Upsert(p); err != nil {
		return nil, err
	}
	return &CreateDepositResult{Position: p, ClaimToken: claim, DepositURI: EIP681(asset, wallet.Address, amount, a.cfg.ChainID), Network: a.cfg.Network, ChainID: a.cfg.ChainID}, nil
}

func EIP681(asset AssetConfig, to common.Address, amount *big.Int, chainID int64) string {
	return fmt.Sprintf("ethereum:%s@%d/transfer?address=%s&uint256=%s&asset=%s", asset.Address.Hex(), chainID, to.Hex(), amount.String(), asset.Symbol)
}

func (a *App) ScanOnce(ctx context.Context) error {
	latest, err := a.chain.LatestBlock(ctx)
	if err != nil {
		return err
	}
	// One position's trouble must not hide everyone else's deposits.
	var errs []error
	for _, snap := range a.store.All() {
		if err := a.scanPosition(ctx, snap.ID, latest); err != nil {
			errs = append(errs, fmt.Errorf("position %s: %w", snap.ID, err))
		}
		if ctx.Err() != nil {
			break
		}
	}
	return errors.Join(errs...)
}

// ScanPosition refreshes one position. Balance checks use this instead of
// ScanOnce so a single client cannot walk every open position's chain reads.
func (a *App) ScanPosition(ctx context.Context, id string) error {
	latest, err := a.chain.LatestBlock(ctx)
	if err != nil {
		return err
	}
	return a.scanPosition(ctx, id, latest)
}

func (a *App) scanPosition(ctx context.Context, id string, latest uint64) error {
	unlock := a.lockPosition(id)
	defer unlock()
	p, ok := a.store.Get(id)
	if !ok || p.Status == StatusClosed || p.PrincipalPaid {
		return nil
	}
	to := common.HexToAddress(p.DepositAddress)
	fromBlock, toBlock, hasRange := ConfirmedScanRange(p, latest, a.cfg.Confirmations)
	changed := false
	if hasRange {
		trs, err := a.chain.InboundTransfersAnyTokenRange(ctx, to, fromBlock, toBlock)
		if err != nil {
			return err
		}
		for _, tr := range trs {
			asset, supported := a.assetByToken(tr.Token)
			if p.hasFunding(tr.TxHash.Hex(), tr.Token.Hex(), tr.LogIndex) {
				continue // already the customer's money: a rescan mustn't call it a stranger's
			}
			if why := a.refusal(p, tr); supported && why != "" {
				if p.AddAdminAlert(AdminAlert{Kind: "not_credited", TxHash: tr.TxHash.Hex(), From: tr.From.Hex(), To: tr.To.Hex(), Token: tr.Token.Hex(), Amount: tr.Amount.String(), Block: tr.Block, Message: why}) {
					log.Printf("ADMIN_ALERT position=%s kind=not_credited token=%s amount=%s tx=%s from=%s: %s", p.ID, tr.Token.Hex(), tr.Amount.String(), tr.TxHash.Hex(), tr.From.Hex(), why)
					changed = true
				}
				continue
			}
			if supported && asset.Decimals == p.Decimals {
				if p.AddFundingLog(tr.TxHash.Hex(), tr.Token.Hex(), tr.LogIndex, tr.From.Hex(), tr.Amount, tr.Block, time.Now().UTC()) {
					changed = true
					if asset.Symbol != p.Asset {
						if p.AddAdminAlert(AdminAlert{Kind: "alternate_stable_accepted", TxHash: tr.TxHash.Hex(), From: tr.From.Hex(), To: tr.To.Hex(), Token: tr.Token.Hex(), Amount: tr.Amount.String(), Block: tr.Block, Message: "supported stable sent to deposit address and counted as principal"}) {
							log.Printf("ADMIN_ALERT position=%s kind=alternate_stable_accepted token=%s amount=%s tx=%s from=%s", p.ID, tr.Token.Hex(), tr.Amount.String(), tr.TxHash.Hex(), tr.From.Hex())
							changed = true
						}
					}
				}
				continue
			}
			kind := "unsupported_token"
			msg := "unsupported ERC-20 sent to deposit address; admin recovery may be needed"
			if supported && asset.Decimals != p.Decimals {
				kind = "unsupported_token_decimals"
				msg = "supported token sent but decimals do not match this position; admin review needed"
			}
			if p.AddAdminAlert(AdminAlert{Kind: kind, TxHash: tr.TxHash.Hex(), From: tr.From.Hex(), To: tr.To.Hex(), Token: tr.Token.Hex(), Amount: tr.Amount.String(), Block: tr.Block, Message: msg}) {
				log.Printf("ADMIN_ALERT position=%s kind=%s token=%s amount=%s tx=%s from=%s", p.ID, kind, tr.Token.Hex(), tr.Amount.String(), tr.TxHash.Hex(), tr.From.Hex())
				changed = true
			}
		}
		MarkScanComplete(p, toBlock, time.Now())
		changed = true
	}
	if changed {
		_ = a.store.Upsert(p)
	}
	if p.Status == StatusConfirmed {
		_ = a.TrySweep(ctx, p)
	}
	return nil
}

// refusal says why a transfer isn't taken as a deposit, or "" if it is. Refused
// money earns nothing and moves no dates; it waits for someone to send it back.
func (a *App) refusal(p *Position, tr *InboundTransfer) string {
	switch {
	case !a.cfg.DepositsOpen:
		// Closing has to cover old addresses too. Old receipts carry a 365-second
		// lock, and money sent to one would earn 8% in six minutes.
		return "deposits are closed; return it to the sender"
	case p.DepositorAddress != "" && !strings.EqualFold(p.DepositorAddress, tr.From.Hex()):
		// Any top-up restarts the lock, so a stranger's cent could hold a
		// customer's money for another year.
		return "it came from an address that didn't open this position; check with the customer, or return it"
	}
	return ""
}

func (a *App) assetByToken(token common.Address) (AssetConfig, bool) {
	for _, asset := range a.cfg.Assets {
		if asset.Address == (common.Address{}) {
			continue
		}
		if asset.Address == token {
			return asset, true
		}
	}
	return AssetConfig{}, false
}

func (a *App) TrySweep(ctx context.Context, p *Position) error {
	if a.cfg.TreasuryKey == "" {
		return errors.New("treasury key missing")
	}
	asset := a.cfg.Assets[p.Asset]
	dep, err := DeriveDepositAddress(a.cfg.MasterSeed, p.DeriveIndex)
	if err != nil {
		return err
	}
	treasuryPK, err := PrivateKeyFromHex(a.cfg.TreasuryKey)
	if err != nil {
		return err
	}
	treasuryAddr := AddressFromPrivateKey(treasuryPK)
	eth, err := a.chain.NativeBalance(ctx, dep.Address)
	if err != nil {
		return err
	}
	minGas := big.NewInt(30_000_000_000_000) // 0.00003 ETH
	if eth.Cmp(minGas) < 0 && p.GasTx == "" {
		h, err := a.withTreasurySend(func() (common.Hash, error) {
			return a.chain.SendETH(ctx, treasuryPK, dep.Address, minGas)
		})
		if err != nil {
			return err
		}
		p.GasTx = h.Hex()
		_ = a.store.Upsert(p)
		return nil
	}
	bal, err := a.chain.ERC20Balance(ctx, asset.Address, dep.Address)
	if err != nil {
		return err
	}
	if bal.Sign() == 0 {
		return nil
	}
	h, err := a.chain.SendERC20(ctx, dep.PrivateKey, asset.Address, treasuryAddr, bal)
	if err != nil {
		return err
	}
	p.SweepTx = h.Hex()
	return a.store.Upsert(p)
}
