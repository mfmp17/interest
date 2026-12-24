package main

import (
	"context"
	"crypto/ecdsa"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
)

// chainAPI is the slice of ChainClient that deposit detection and payouts call.
// Production uses *ChainClient. Tests substitute a fake so those paths run
// without a network, a wallet, or a treasury.
type chainAPI interface {
	Close()
	LatestBlock(context.Context) (uint64, error)
	NativeBalance(context.Context, common.Address) (*big.Int, error)
	ERC20Balance(context.Context, common.Address, common.Address) (*big.Int, error)
	InboundTransfersAnyTokenRange(context.Context, common.Address, uint64, uint64) ([]*InboundTransfer, error)
	SendETH(context.Context, *ecdsa.PrivateKey, common.Address, *big.Int) (common.Hash, error)
	SendERC20(context.Context, *ecdsa.PrivateKey, common.Address, common.Address, *big.Int) (common.Hash, error)
	SignERC20(ctx context.Context, pk *ecdsa.PrivateKey, token, to common.Address, amount *big.Int) (SignedTransfer, error)
	Broadcast(ctx context.Context, raw []byte) error
	Outcome(ctx context.Context, tx common.Hash) (mined, succeeded bool, err error)
	MinedNonce(ctx context.Context, from common.Address, atBlock uint64) (uint64, error)
	TransfersTo(ctx context.Context, token, to common.Address, fromBlock, toBlock uint64) ([]*InboundTransfer, error)
	RaiseFee(ctx context.Context, pk *ecdsa.PrivateKey, raw []byte) (replacement SignedTransfer, needed bool, err error)
}

var _ chainAPI = (*ChainClient)(nil)
