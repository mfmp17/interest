package main

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

type TxResult struct {
	TxHash string `json:"tx_hash"`
	Amount string `json:"amount"`
	Asset  string `json:"asset"`
}

func (a *App) Claim(ctx context.Context, id, token, to string) (*TxResult, error) {
	unlock := a.lockPosition(id)
	defer unlock()
	p, ok := a.store.Get(id)
	if !ok {
		return nil, errors.New("position not found")
	}
	if !CheckToken(p.ClaimTokenHash, token) {
		return nil, errors.New("bad claim token")
	}
	if p.Status != StatusConfirmed {
		return nil, errors.New("position not confirmed")
	}
	amt := p.Claimable(time.Now())
	if amt.Sign() <= 0 {
		return nil, errors.New("nothing claimable")
	}
	dest, err := parsePayoutAddress(to)
	if err != nil {
		return nil, err
	}
	asset := a.cfg.Assets[p.Asset]
	hash, err := a.sendFromTreasury(ctx, asset.Address, dest, amt)
	if err != nil {
		return nil, err
	}
	if p.Plan == PlanClassic8 {
		p.InterestPaid = new(big.Int).Add(p.interestPaidInt(), amt).String()
	} else {
		p.InstantPaid = "0"
	}
	if err := a.store.Upsert(p); err != nil {
		return nil, fmt.Errorf("payout sent in %s but not recorded: %w", hash.Hex(), err)
	}
	return &TxResult{TxHash: hash.Hex(), Amount: amt.String(), Asset: p.Asset}, nil
}

func (a *App) WithdrawPrincipal(ctx context.Context, id, token, to string) (*TxResult, error) {
	unlock := a.lockPosition(id)
	defer unlock()
	p, ok := a.store.Get(id)
	if !ok {
		return nil, errors.New("position not found")
	}
	if !CheckToken(p.ClaimTokenHash, token) {
		return nil, errors.New("bad claim token")
	}
	if p.Status != StatusConfirmed {
		return nil, errors.New("position not confirmed")
	}
	if !p.Unlocked(time.Now()) {
		return nil, errors.New("principal still locked")
	}
	if p.PrincipalPaid {
		return nil, errors.New("principal already paid")
	}
	dest, err := parsePayoutAddress(to)
	if err != nil {
		return nil, err
	}
	asset := a.cfg.Assets[p.Asset]
	amt := p.principalInt()
	hash, err := a.sendFromTreasury(ctx, asset.Address, dest, amt)
	if err != nil {
		return nil, err
	}
	p.PrincipalPaid = true
	p.Status = StatusClosed
	if err := a.store.Upsert(p); err != nil {
		return nil, fmt.Errorf("payout sent in %s but not recorded: %w", hash.Hex(), err)
	}
	return &TxResult{TxHash: hash.Hex(), Amount: amt.String(), Asset: p.Asset}, nil
}

// parsePayoutAddress accepts a 20-byte hex address and rejects the zero address.
// EIP-55 checksums are not required: the rest of this process accepts any-case hex.
func parsePayoutAddress(to string) (common.Address, error) {
	if !common.IsHexAddress(to) {
		return common.Address{}, errors.New("invalid payout address")
	}
	addr := common.HexToAddress(to)
	if addr == (common.Address{}) {
		return common.Address{}, errors.New("invalid payout address")
	}
	return addr, nil
}

func (a *App) sendFromTreasury(ctx context.Context, token, to common.Address, amount *big.Int) (common.Hash, error) {
	if a.cfg.TreasuryKey == "" {
		return common.Hash{}, errors.New("treasury key missing")
	}
	pk, err := PrivateKeyFromHex(a.cfg.TreasuryKey)
	if err != nil {
		return common.Hash{}, err
	}
	return a.withTreasurySend(func() (common.Hash, error) {
		return a.chain.SendERC20(ctx, pk, token, to, amount)
	})
}
