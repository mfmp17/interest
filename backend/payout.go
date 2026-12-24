package main

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"math/big"
	"strings"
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
	if res, err, settled := a.settleEarlier(ctx, p, payoutInterest); settled {
		return res, err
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
	return a.pay(ctx, p, payoutInterest, dest, amt, amt)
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
	if res, err, settled := a.settleEarlier(ctx, p, payoutPrincipal); settled {
		return res, err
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
	// Closing pays everything owed. Interest left unclaimed used to be lost.
	owed := p.Claimable(time.Now())
	return a.pay(ctx, p, payoutPrincipal, dest, new(big.Int).Add(p.principalInt(), owed), owed)
}

// pay signs a transfer, saves it, and only then sends it. A crash, a lost reply
// or an impatient retry finds the saved transfer and sends those same bytes
// again, and one nonce can only be spent once. The books change when Base has
// confirmed it. The caller holds the position's lock.
func (a *App) pay(ctx context.Context, p *Position, kind string, dest common.Address, amt, interest *big.Int) (*TxResult, error) {
	// Finish even if the customer hangs up halfway.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
	defer cancel()
	if err := a.signAndSend(ctx, p, kind, dest, amt, interest); err != nil {
		return nil, err
	}
	return a.settle(ctx, p)
}

func (a *App) signAndSend(ctx context.Context, p *Position, kind string, dest common.Address, amt, interest *big.Int) error {
	if a.cfg.TreasuryKey == "" {
		return errors.New("treasury key missing")
	}
	pk, err := PrivateKeyFromHex(a.cfg.TreasuryKey)
	if err != nil {
		return err
	}
	a.treasurySendMu.Lock()
	defer a.treasurySendMu.Unlock()
	block, err := a.chain.LatestBlock(ctx)
	if err != nil {
		return err
	}
	token := a.cfg.Assets[p.Asset].Address
	signed, err := a.chain.SignERC20(ctx, pk, token, dest, amt)
	if err != nil {
		return err
	}
	p.PendingPayout = &Payout{
		Kind: kind, From: AddressFromPrivateKey(pk).Hex(), Token: token.Hex(), To: dest.Hex(), Amount: amt.String(), Interest: interest.String(),
		TxHash: signed.Hash.Hex(), Nonce: signed.Nonce, Raw: hex.EncodeToString(signed.Raw), Block: block, SignedAt: time.Now().UTC(),
	}
	if err := a.store.Upsert(p); err != nil {
		p.PendingPayout = nil
		return fmt.Errorf("couldn't save the payout, so nothing was sent: %w", err)
	}
	_ = a.send(ctx, p) // settle sends it again if this didn't get there
	return nil
}

// send hands the saved transfer to the network. Sending it again is harmless.
func (a *App) send(ctx context.Context, p *Position) error {
	raw, err := hex.DecodeString(p.PendingPayout.Raw)
	if err != nil {
		return err
	}
	err = a.chain.Broadcast(ctx, raw)
	if err != nil && !strings.Contains(err.Error(), "already known") && !strings.Contains(err.Error(), "nonce too low") {
		log.Printf("ADMIN_ALERT position=%s kind=payout_not_sent tx=%s nonce=%d: %v", p.ID, p.PendingPayout.TxHash, p.PendingPayout.Nonce, err)
	}
	return err
}

// settleEarlier finishes a payout left open by an earlier call. It reports
// settled when that answers this call too.
func (a *App) settleEarlier(ctx context.Context, p *Position, want string) (res *TxResult, err error, settled bool) {
	if p.PendingPayout == nil {
		return nil, nil, false
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
	defer cancel()
	kind := p.PendingPayout.Kind
	res, err = a.settle(ctx, p)
	return res, err, err != nil || kind == want
}

func (a *App) settle(ctx context.Context, p *Position) (*TxResult, error) {
	mined, succeeded := a.outcome(ctx, p)
	if !mined {
		sendErr := a.send(ctx, p)
		mined, succeeded = a.waitMined(ctx, p)
		if !mined {
			landed, dead := a.whatBecameOf(ctx, *p.PendingPayout)
			mined, succeeded = landed || dead, landed
		}
		if !mined && a.raiseFee(ctx, p) {
			sendErr = a.send(ctx, p)
			mined, succeeded = a.waitMined(ctx, p)
		}
		if !mined && sendErr != nil && strings.Contains(sendErr.Error(), "insufficient funds") {
			return nil, errors.New("this can't be paid right now, because the treasury has run out of gas. It has been flagged. Ask again later: it won't be paid twice")
		}
		if !mined {
			return nil, fmt.Errorf("payout %s isn't confirmed yet. Ask again in a minute: it won't be paid twice", p.PendingPayout.TxHash)
		}
	}

	out := *p.PendingPayout
	p.PendingPayout = nil
	if succeeded {
		p.recordPayout(out)
	}
	if err := a.store.Upsert(p); err != nil {
		return nil, fmt.Errorf("payout %s is settled but not recorded: %w", out.TxHash, err)
	}
	if !succeeded {
		return nil, fmt.Errorf("payout %s didn't go through, so nothing was paid. It's safe to try again", out.TxHash)
	}
	return &TxResult{TxHash: out.TxHash, Amount: out.Amount, Asset: p.Asset}, nil
}

// ClearPayout forgets an open payout without recording it as paid, so it can be
// made again. The caller names the transaction, to be sure it's the one they checked.
func (a *App) ClearPayout(id, tx string) error {
	unlock := a.lockPosition(id)
	defer unlock()
	p, ok := a.store.Get(id)
	if !ok || p.PendingPayout == nil {
		return errors.New("no payout is open on this position")
	}
	if !strings.EqualFold(p.PendingPayout.TxHash, tx) {
		return fmt.Errorf("the open payout is %s, not the one you named", p.PendingPayout.TxHash)
	}
	log.Printf("ADMIN_ALERT position=%s kind=payout_cleared tx=%s amount=%s to=%s", id, tx, p.PendingPayout.Amount, p.PendingPayout.To)
	p.PendingPayout = nil
	return a.store.Upsert(p)
}

// raiseFee replaces a transfer that gas has outgrown. Until it lands it blocks
// every later payout, because the network takes them in order.
func (a *App) raiseFee(ctx context.Context, p *Position) bool {
	raw, err := hex.DecodeString(p.PendingPayout.Raw)
	if err != nil {
		return false
	}
	pk, err := PrivateKeyFromHex(a.cfg.TreasuryKey)
	if err != nil || AddressFromPrivateKey(pk) != common.HexToAddress(p.PendingPayout.From) {
		return false
	}
	higher, needed, err := a.chain.RaiseFee(ctx, pk, raw)
	if err != nil || !needed {
		return false
	}
	before := *p.PendingPayout
	after := before
	after.Earlier = append(append([]string{}, before.Earlier...), before.TxHash)
	after.TxHash, after.Raw = higher.Hash.Hex(), hex.EncodeToString(higher.Raw)
	p.PendingPayout = &after
	if err := a.store.Upsert(p); err != nil {
		p.PendingPayout = &before
		return false
	}
	return true
}

func (p *Position) recordPayout(out Payout) {
	interest := mustBig(out.Interest)
	if p.Plan == PlanClassic8 {
		p.InterestPaid = new(big.Int).Add(p.interestPaidInt(), interest).String()
	} else { // a top-up may have added to it while this was in flight
		p.InstantPaid = new(big.Int).Sub(p.instantPaidInt(), interest).String()
	}
	if out.Kind == payoutPrincipal {
		p.PrincipalPaid = true
		p.Status = StatusClosed
	}
}

// whatBecameOf looks into a payout that no node has a receipt for. It's dead once
// its nonce has been spent on something else. But a node that has thrown away old
// receipts, or hasn't caught up, says the same thing, so this only looks at blocks
// that everyone has had 20 seconds to see, and searches them for the transfer
// itself. When in doubt it's neither, and the position waits for a person.
func (a *App) whatBecameOf(ctx context.Context, out Payout) (landed, dead bool) {
	const settled = 100 // blocks, at 0.2 seconds each
	latest, err := a.chain.LatestBlock(ctx)
	if err != nil || latest < out.Block+settled {
		return false, false
	}
	upTo := latest - settled
	spent, err := a.chain.MinedNonce(ctx, common.HexToAddress(out.From), upTo)
	if err != nil || spent <= out.Nonce {
		return false, false
	}
	trs, err := a.chain.TransfersTo(ctx, common.HexToAddress(out.Token), common.HexToAddress(out.To), out.Block, upTo)
	if err != nil {
		return false, false
	}
	for _, tr := range trs {
		for _, h := range out.hashes() {
			if tr.TxHash == h {
				return true, false
			}
		}
	}
	return false, true
}

// hashes are every version of this transfer that was signed. One nonce, so one can land.
func (out Payout) hashes() []common.Hash {
	hs := []common.Hash{common.HexToHash(out.TxHash)}
	for _, h := range out.Earlier {
		hs = append(hs, common.HexToHash(h))
	}
	return hs
}

func (a *App) outcome(ctx context.Context, p *Position) (mined, succeeded bool) {
	for _, h := range p.PendingPayout.hashes() {
		if mined, succeeded, _ = a.chain.Outcome(ctx, h); mined {
			p.PendingPayout.TxHash = h.Hex()
			return true, succeeded
		}
	}
	return false, false
}

var minedTimeout = 15 * time.Second

func (a *App) waitMined(ctx context.Context, p *Position) (mined, succeeded bool) {
	ctx, cancel := context.WithTimeout(ctx, minedTimeout)
	defer cancel()
	for {
		if mined, succeeded = a.outcome(ctx, p); mined {
			return true, succeeded
		}
		select {
		case <-ctx.Done():
			return false, false
		case <-time.After(300 * time.Millisecond):
		}
	}
}

// parsePayoutAddress accepts a 20-byte hex address and rejects the zero address.
// Capitals in an address are a checksum. All-lowercase has none to check, but a
// mix that doesn't add up means a character is wrong.
func parsePayoutAddress(to string) (common.Address, error) {
	if !common.IsHexAddress(to) {
		return common.Address{}, errors.New("invalid payout address")
	}
	addr := common.HexToAddress(to)
	if addr == (common.Address{}) {
		return common.Address{}, errors.New("invalid payout address")
	}
	digits := to[len(to)-40:]
	if digits != strings.ToLower(digits) && digits != strings.ToUpper(digits) && digits != addr.Hex()[2:] {
		return common.Address{}, errors.New("invalid payout address: a character in it is wrong, so check it against the original")
	}
	return addr, nil
}
