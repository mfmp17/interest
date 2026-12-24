package main

import (
	"context"
	"crypto/ecdsa"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
)

var erc20TransferSig = crypto.Keccak256([]byte("transfer(address,uint256)"))[:4]

func erc20TransferData(to common.Address, amount *big.Int) []byte {
	data := make([]byte, 4+32+32)
	copy(data[:4], erc20TransferSig)
	copy(data[4+12:4+32], to.Bytes())
	amt := amount.Bytes()
	copy(data[68-len(amt):], amt)
	return data
}

func PrivateKeyFromHex(hexkey string) (*ecdsa.PrivateKey, error) {
	return crypto.HexToECDSA(trim0x(hexkey))
}

func AddressFromPrivateKey(pk *ecdsa.PrivateKey) common.Address {
	return crypto.PubkeyToAddress(pk.PublicKey)
}

func trim0x(s string) string {
	if len(s) >= 2 && s[:2] == "0x" {
		return s[2:]
	}
	return s
}

func (cc *ChainClient) SendETH(ctx context.Context, pk *ecdsa.PrivateKey, to common.Address, amountWei *big.Int) (common.Hash, error) {
	from := AddressFromPrivateKey(pk)
	nonce, err := cc.c.PendingNonceAt(ctx, from)
	if err != nil {
		return common.Hash{}, err
	}
	tip, err := cc.c.SuggestGasTipCap(ctx)
	if err != nil {
		tip = big.NewInt(1_000_000_000)
	}
	head, err := cc.c.HeaderByNumber(ctx, nil)
	if err != nil {
		return common.Hash{}, err
	}
	feeCap := new(big.Int).Add(new(big.Int).Mul(head.BaseFee, big.NewInt(2)), tip)
	tx := types.NewTx(&types.DynamicFeeTx{ChainID: cc.chainID, Nonce: nonce, GasTipCap: tip, GasFeeCap: feeCap, Gas: 21000, To: &to, Value: amountWei})
	signed, err := types.SignTx(tx, types.LatestSignerForChainID(cc.chainID), pk)
	if err != nil {
		return common.Hash{}, err
	}
	return signed.Hash(), cc.c.SendTransaction(ctx, signed)
}

// SignedTransfer is ready to send. Its nonce is part of what was signed, so
// however many times the same bytes are sent, they can only land once.
type SignedTransfer struct {
	Hash  common.Hash
	Nonce uint64
	Raw   []byte
}

func (cc *ChainClient) SendERC20(ctx context.Context, pk *ecdsa.PrivateKey, token, to common.Address, amount *big.Int) (common.Hash, error) {
	signed, err := cc.SignERC20(ctx, pk, token, to, amount)
	if err != nil {
		return common.Hash{}, err
	}
	return signed.Hash, cc.Broadcast(ctx, signed.Raw)
}

func (cc *ChainClient) Broadcast(ctx context.Context, raw []byte) error {
	var tx types.Transaction
	if err := tx.UnmarshalBinary(raw); err != nil {
		return err
	}
	return cc.c.SendTransaction(ctx, &tx)
}

// MinedNonce is how many transactions from this address were in blocks by then.
func (cc *ChainClient) MinedNonce(ctx context.Context, from common.Address, atBlock uint64) (uint64, error) {
	return cc.c.NonceAt(ctx, from, new(big.Int).SetUint64(atBlock))
}

// RaiseFee signs the same transfer again at today's fee, if its own no longer
// covers it. The nonce is copied too, so at most one of the two can ever land.
func (cc *ChainClient) RaiseFee(ctx context.Context, pk *ecdsa.PrivateKey, raw []byte) (SignedTransfer, bool, error) {
	var old types.Transaction
	if err := old.UnmarshalBinary(raw); err != nil {
		return SignedTransfer{}, false, err
	}
	tip, err := cc.c.SuggestGasTipCap(ctx)
	if err != nil {
		return SignedTransfer{}, false, err
	}
	head, err := cc.c.HeaderByNumber(ctx, nil)
	if err != nil {
		return SignedTransfer{}, false, err
	}
	if new(big.Int).Add(head.BaseFee, tip).Cmp(old.GasFeeCap()) <= 0 {
		return SignedTransfer{}, false, nil
	}
	// Nodes only take a replacement that pays noticeably more than the original.
	atLeast := func(v, was *big.Int) *big.Int {
		least := new(big.Int).Div(new(big.Int).Mul(was, big.NewInt(5)), big.NewInt(4))
		if v.Cmp(least) < 0 {
			return least
		}
		return v
	}
	tip = atLeast(tip, old.GasTipCap())
	feeCap := atLeast(new(big.Int).Add(new(big.Int).Mul(head.BaseFee, big.NewInt(2)), tip), old.GasFeeCap())
	signed, err := types.SignTx(types.NewTx(&types.DynamicFeeTx{
		ChainID: cc.chainID, Nonce: old.Nonce(), GasTipCap: tip, GasFeeCap: feeCap, Gas: old.Gas(), To: old.To(), Value: old.Value(), Data: old.Data(),
	}), types.LatestSignerForChainID(cc.chainID), pk)
	if err != nil {
		return SignedTransfer{}, false, err
	}
	again, err := signed.MarshalBinary()
	if err != nil {
		return SignedTransfer{}, false, err
	}
	return SignedTransfer{Hash: signed.Hash(), Nonce: old.Nonce(), Raw: again}, true, nil
}

func (cc *ChainClient) SignERC20(ctx context.Context, pk *ecdsa.PrivateKey, token, to common.Address, amount *big.Int) (SignedTransfer, error) {
	from := AddressFromPrivateKey(pk)
	data := erc20TransferData(to, amount)
	nonce, err := cc.c.PendingNonceAt(ctx, from)
	if err != nil {
		return SignedTransfer{}, err
	}
	tip, err := cc.c.SuggestGasTipCap(ctx)
	if err != nil {
		tip = big.NewInt(1_000_000_000)
	}
	head, err := cc.c.HeaderByNumber(ctx, nil)
	if err != nil {
		return SignedTransfer{}, err
	}
	feeCap := new(big.Int).Add(new(big.Int).Mul(head.BaseFee, big.NewInt(2)), tip)
	gas, err := cc.c.EstimateGas(ctx, ethereum.CallMsg{From: from, To: &token, Data: data})
	if err != nil {
		return SignedTransfer{}, err
	}
	tx := types.NewTx(&types.DynamicFeeTx{ChainID: cc.chainID, Nonce: nonce, GasTipCap: tip, GasFeeCap: feeCap, Gas: gas + 10000, To: &token, Value: big.NewInt(0), Data: data})
	signed, err := types.SignTx(tx, types.LatestSignerForChainID(cc.chainID), pk)
	if err != nil {
		return SignedTransfer{}, err
	}
	raw, err := signed.MarshalBinary()
	if err != nil {
		return SignedTransfer{}, err
	}
	return SignedTransfer{Hash: signed.Hash(), Nonce: nonce, Raw: raw}, nil
}
