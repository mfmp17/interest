package main

import (
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"errors"
	"math/big"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

var (
	testUSDC = common.HexToAddress("0x0000000000000000000000000000000000000001")
	testUSDT = common.HexToAddress("0x0000000000000000000000000000000000000002")
	testDAI  = common.HexToAddress("0x0000000000000000000000000000000000000003")
	testDep  = common.HexToAddress("0x00000000000000000000000000000000000000aa")
	testFrom = common.HexToAddress("0x00000000000000000000000000000000000000bb")
	testTo   = common.HexToAddress("0x1111111111111111111111111111111111111111")
)

type sentERC20 struct {
	token  common.Address
	to     common.Address
	amount *big.Int
	hash   common.Hash
	nonce  uint64
	cheap  bool
}

type fakeChain struct {
	mu sync.Mutex

	latest     uint64
	latestErr  error
	nativeErr  error
	erc20Err   error
	inboundErr error
	native     map[common.Address]*big.Int
	erc20      map[string]*big.Int
	inbound    map[common.Address][]*InboundTransfer

	sends    []sentERC20
	ethSends int
	sendErr  error

	inboundErrFor map[common.Address]error
	unmined       bool     // sent, but no block has it yet
	reverted      bool     // in a block, and failed
	lostReply     bool     // the node takes it, and the answer never arrives
	dropped       bool     // the node never got it
	pruned        bool     // the node has thrown away old receipts
	spentAt       []uint64 // the block each nonce was used in
	broke         bool     // no gas in the treasury
	underpriced   bool     // the first fee is too low to be mined
	narrowLogs    bool     // the endpoint refuses a search without a token
	signed        map[common.Hash]sentERC20
	mined         map[common.Hash]bool // and whether it worked
	broadcasts    int

	// beforeSend, when set, runs inside SendERC20 before the send is recorded.
	beforeSend func()
}

func newFakeChain() *fakeChain {
	return &fakeChain{
		latest:  100,
		native:  map[common.Address]*big.Int{},
		erc20:   map[string]*big.Int{},
		inbound: map[common.Address][]*InboundTransfer{},
		signed:  map[common.Hash]sentERC20{},
		mined:   map[common.Hash]bool{},
	}
}

func (f *fakeChain) Close() {}

func (f *fakeChain) LatestBlock(context.Context) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.latest, f.latestErr
}

func (f *fakeChain) NativeBalance(_ context.Context, owner common.Address) (*big.Int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.nativeErr != nil {
		return nil, f.nativeErr
	}
	if v, ok := f.native[owner]; ok {
		return new(big.Int).Set(v), nil
	}
	return big.NewInt(0), nil
}

func (f *fakeChain) ERC20Balance(_ context.Context, token, owner common.Address) (*big.Int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.erc20Err != nil {
		return nil, f.erc20Err
	}
	if v, ok := f.erc20[token.Hex()+"|"+owner.Hex()]; ok {
		return new(big.Int).Set(v), nil
	}
	return big.NewInt(0), nil
}

func (f *fakeChain) setERC20(token, owner common.Address, amount *big.Int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.erc20[token.Hex()+"|"+owner.Hex()] = new(big.Int).Set(amount)
}

func (f *fakeChain) InboundTransfersAnyTokenRange(_ context.Context, to common.Address, fromBlock, toBlock uint64) ([]*InboundTransfer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.inboundErr != nil {
		return nil, f.inboundErr
	}
	if err := f.inboundErrFor[to]; err != nil {
		return nil, err
	}
	if f.narrowLogs {
		return nil, errors.New("specify an address in your request")
	}
	var out []*InboundTransfer
	for _, tr := range f.inbound[to] {
		if tr.Block < fromBlock || tr.Block > toBlock {
			continue
		}
		cp := *tr
		if tr.Amount != nil {
			cp.Amount = new(big.Int).Set(tr.Amount)
		}
		out = append(out, &cp)
	}
	return out, nil
}

func (f *fakeChain) addTransfer(to common.Address, tr *InboundTransfer) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inbound[to] = append(f.inbound[to], tr)
}

func (f *fakeChain) SendETH(context.Context, *ecdsa.PrivateKey, common.Address, *big.Int) (common.Hash, error) {
	if f.beforeSend != nil {
		f.beforeSend()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ethSends++
	return common.BigToHash(big.NewInt(int64(f.ethSends))), nil
}

func (f *fakeChain) SendERC20(_ context.Context, _ *ecdsa.PrivateKey, token, to common.Address, amount *big.Int) (common.Hash, error) {
	if f.beforeSend != nil {
		f.beforeSend()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return common.Hash{}, f.sendErr
	}
	h := common.BigToHash(big.NewInt(int64(len(f.sends) + 1)))
	f.sends = append(f.sends, sentERC20{token: token, to: to, amount: new(big.Int).Set(amount), hash: h})
	return h, nil
}

// SignERC20 uses the next free nonce. Nothing is sent yet.
func (f *fakeChain) SignERC20(_ context.Context, _ *ecdsa.PrivateKey, token, to common.Address, amount *big.Int) (SignedTransfer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return SignedTransfer{}, f.sendErr
	}
	h := common.BigToHash(big.NewInt(int64(1000 + len(f.signed))))
	f.signed[h] = sentERC20{token: token, to: to, amount: new(big.Int).Set(amount), hash: h, nonce: uint64(len(f.spentAt)), cheap: f.underpriced}
	return SignedTransfer{Hash: h, Nonce: uint64(len(f.spentAt)), Raw: h.Bytes()}, nil
}

func (f *fakeChain) RaiseFee(_ context.Context, _ *ecdsa.PrivateKey, raw []byte) (SignedTransfer, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	tx, ok := f.signed[common.BytesToHash(raw)]
	if !ok || !tx.cheap {
		return SignedTransfer{}, false, nil
	}
	tx.cheap = false
	tx.hash = common.BigToHash(big.NewInt(int64(1000 + len(f.signed))))
	f.signed[tx.hash] = tx
	return SignedTransfer{Hash: tx.hash, Nonce: tx.nonce, Raw: tx.hash.Bytes()}, true, nil
}

// spend uses up the treasury's next nonce on something else.
func (f *fakeChain) spend() { f.set(func() { f.spentAt = append(f.spentAt, f.latest) }) }

// later lets blocks go by.
func (f *fakeChain) later(blocks uint64) { f.set(func() { f.latest += blocks }) }

// Broadcast lands a transfer once. Its nonce is spent, so again changes nothing.
func (f *fakeChain) Broadcast(ctx context.Context, raw []byte) error {
	if f.beforeSend != nil {
		f.beforeSend()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.broadcasts++
	if ctx.Err() != nil {
		return ctx.Err()
	}
	tx, ok := f.signed[common.BytesToHash(raw)]
	if f.broke {
		return errors.New("insufficient funds for gas * price + value")
	}
	if f.dropped || !ok || tx.nonce != uint64(len(f.spentAt)) {
		return errors.New("not accepted")
	}
	if !f.unmined && !tx.cheap {
		f.land(tx)
	}
	if f.lostReply {
		return errors.New("connection reset")
	}
	return nil
}

func (f *fakeChain) land(tx sentERC20) {
	f.spentAt = append(f.spentAt, f.latest)
	f.mined[tx.hash] = !f.reverted
	if !f.reverted {
		f.sends = append(f.sends, tx)
		f.inbound[tx.to] = append(f.inbound[tx.to], &InboundTransfer{TxHash: tx.hash, Token: tx.token, To: tx.to, Amount: tx.amount, Block: f.latest})
	}
}

func (f *fakeChain) Outcome(_ context.Context, h common.Hash) (mined, succeeded bool, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pruned {
		return false, false, nil
	}
	succeeded, mined = f.mined[h]
	return mined, succeeded, nil
}

func (f *fakeChain) MinedNonce(_ context.Context, _ common.Address, atBlock uint64) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := uint64(0)
	for _, b := range f.spentAt {
		if b <= atBlock {
			n++
		}
	}
	return n, nil
}

func (f *fakeChain) TransfersTo(ctx context.Context, token, to common.Address, from, upTo uint64) ([]*InboundTransfer, error) {
	f.mu.Lock()
	narrow := f.narrowLogs
	f.narrowLogs = false
	f.mu.Unlock()
	all, err := f.InboundTransfersAnyTokenRange(ctx, to, from, upTo)
	f.set(func() { f.narrowLogs = narrow })
	var out []*InboundTransfer
	for _, tr := range all {
		if tr.Token == token {
			out = append(out, tr)
		}
	}
	return out, err
}

func (f *fakeChain) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *fakeChain) sendCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sends)
}

func newTestApp(t *testing.T, chain chainAPI) *App {
	t.Helper()
	pk, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		Network:       "test",
		ChainID:       8453,
		LockSeconds:   100,
		Confirmations: 1,
		StatePath:     filepath.Join(t.TempDir(), "state.json"),
		MasterSeed:    bytesRepeat(32),
		TreasuryKey:   hex.EncodeToString(crypto.FromECDSA(pk)),
		TreasuryAddr:  crypto.PubkeyToAddress(pk.PublicKey),
		AdminToken:    "admin-test-token",
		DepositsOpen:  true,
		Assets: map[string]AssetConfig{
			"USDC": {Symbol: "USDC", Address: testUSDC, Decimals: 6},
			"USDT": {Symbol: "USDT", Address: testUSDT, Decimals: 6},
			"DAI":  {Symbol: "DAI", Address: testDAI, Decimals: 18},
		},
	}
	st, err := OpenStore(cfg.StatePath)
	if err != nil {
		t.Fatal(err)
	}
	return &App{cfg: cfg, store: st, chain: chain}
}

func bytesRepeat(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = 0x11
	}
	return b
}

// seedConfirmed inserts a confirmed position whose full classic accrual (or
// instant 5%) is stable for the rest of the test: funding is older than the lock.
func seedConfirmed(t *testing.T, app *App, id string, plan Plan, principal *big.Int, token string) *Position {
	t.Helper()
	funded := time.Now().Add(-200 * time.Second).UTC()
	p := NewPosition(id, "USDC", 6, new(big.Int).Set(principal), plan, funded, app.cfg.LockSeconds, 1, testDep.Hex())
	p.ClaimTokenHash = HashToken(token)
	if !p.AddFunding("0xfund-"+id, testFrom.Hex(), principal, 1, funded) {
		t.Fatal("seed funding rejected")
	}
	if err := app.store.Upsert(p); err != nil {
		t.Fatal(err)
	}
	return p
}
