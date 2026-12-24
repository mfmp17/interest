package main

import (
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strings"
)

// The app and the CLI read the same pinned addresses, so they can't disagree
// about which contracts they talk to.
//
//go:embed webapp
var webapp embed.FS

type token struct {
	Name     string `json:"name"`
	Address  string `json:"address"`
	Decimals int    `json:"decimals"`
}

type market struct {
	Key        string `json:"key"`
	ID         string `json:"id"`
	Loan       string `json:"loan"`
	Collateral string `json:"collateral"`
	Oracle     string `json:"oracle"`
	IRM        string `json:"irm"`
	LLTV       string `json:"lltv"`

	loan, collateral token
}

type poolConfig struct {
	ChainID   int64            `json:"chainId"`
	Explorer  string           `json:"explorer"`
	RPC       []string         `json:"rpc"`
	Multicall string           `json:"multicall"`
	Morpho    string           `json:"morpho"`
	Tokens    map[string]token `json:"tokens"`
	Markets   []market         `json:"markets"`
}

func loadPool() (poolConfig, error) {
	var c poolConfig
	b, err := webapp.ReadFile("webapp/markets.json")
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, err
	}
	for i := range c.Markets {
		m := &c.Markets[i]
		m.loan, m.collateral = c.Tokens[m.Loan], c.Tokens[m.Collateral]
	}
	return c, nil
}

func (c poolConfig) market(key string) (market, bool) {
	for _, m := range c.Markets {
		if m.Key == key {
			return m, true
		}
	}
	return market{}, false
}

const (
	maxLTV      = 75.0 // percent; liquidation is at 86, so this leaves room
	defaultLTV  = 50.0
	secondsYear = 31_536_000
)

var (
	wad           = pow10(18)
	oracleScale   = pow10(36)
	virtualShares = pow10(6) // Morpho adds these when it converts shares
	virtualAssets = big.NewInt(1)
)

func pow10(n int) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }

func mulDivDown(a, b, d *big.Int) *big.Int {
	n := new(big.Int).Mul(a, b)
	return n.Div(n, d)
}

func mulDivUp(a, b, d *big.Int) *big.Int {
	n := new(big.Int).Mul(a, b)
	n.Add(n, new(big.Int).Sub(d, big.NewInt(1)))
	return n.Div(n, d)
}

func add(a, b *big.Int) *big.Int { return new(big.Int).Add(a, b) }

// marketState is Morpho's own record of a market, in contract order.
type marketState struct {
	supply, supplyShares, borrow, borrowShares, lastUpdate, fee *big.Int
}

type position struct{ supplyShares, borrowShares, collateral *big.Int }

// book is one side of the pool as of now, in numbers a person can use.
type book struct {
	marketState
	price              *big.Int
	free               *big.Int // what lenders can take out
	room               *big.Int // what one loan can take, see newBook
	atTarget           float64  // the rate per second at 90% lent out
	used               float64  // share of deposits out on loan
	borrowAPY, lendAPY float64
	btc                float64 // price of one BTC in this market's stablecoin
}

// Morpho aims to keep 90% of each pool out on loan. Below that the rate drifts
// down, and above it the rate climbs a little every hour, whether or not anyone
// else borrows. These are the contract's constants; webapp/pool.js has the same.
const (
	targetUse = 0.9
	steepness = 4.0
	speed     = 50.0 / secondsYear
	slowest   = 0.001 / secondsYear
	fastest   = 2.0 / secondsYear
)

func offTarget(used float64) float64 {
	if used > targetUse {
		return (used - targetUse) / (1 - targetUse)
	}
	return (used - targetUse) / targetUse
}

// curve is the rate per second when this much of the pool is out on loan.
func curve(used, atTarget float64) float64 {
	off := offTarget(used)
	if off < 0 {
		return atTarget * (1 + (1-1/steepness)*off)
	}
	return atTarget * (1 + (steepness-1)*off)
}

// drift is where the rate at target gets to after that many seconds.
func drift(atTarget, used, seconds float64) float64 {
	return math.Min(fastest, math.Max(slowest, atTarget*math.Exp(speed*offTarget(used)*seconds)))
}

// rates gives the yearly rates once borrowed more is out and lent more is in.
// A big loan in a small pool moves its own rate.
func (b book) rates(borrowed, lent *big.Int) (borrowAPY, lendAPY, used float64) {
	if supply := float(add(b.supply, lent)); supply > 0 {
		used = math.Min(1, float(add(b.borrow, borrowed))/supply)
	}
	yearly := curve(used, b.atTarget) * secondsYear
	return math.Expm1(yearly), math.Expm1(yearly * used * (1 - float(b.fee)/1e18)), used
}

// accrue brings totals up to now. The contract only books interest when
// somebody touches the market, so the stored figures are always a little stale.
func (s marketState) accrue(rate *big.Int, now uint64) marketState {
	elapsed := new(big.Int).Sub(new(big.Int).SetUint64(now), s.lastUpdate)
	if elapsed.Sign() <= 0 || s.borrow.Sign() == 0 {
		return s
	}
	x := new(big.Int).Mul(rate, elapsed)
	x2 := mulDivDown(x, x, new(big.Int).Mul(big.NewInt(2), wad))
	x3 := mulDivDown(x2, x, new(big.Int).Mul(big.NewInt(3), wad))
	interest := mulDivDown(s.borrow, add(add(x, x2), x3), wad)
	out := s
	out.supply, out.borrow = add(s.supply, interest), add(s.borrow, interest)
	if s.fee.Sign() > 0 {
		feeAssets := mulDivDown(interest, s.fee, wad)
		before := new(big.Int).Sub(out.supply, feeAssets)
		out.supplyShares = add(s.supplyShares, mulDivDown(feeAssets, add(s.supplyShares, virtualShares), add(before, virtualAssets)))
	}
	return out
}

// newBook takes the contract's average rate since the market was last touched,
// which is right for booking interest and wrong to quote: on an idle market it's
// months out of date. Quotes come from the rate at target instead.
func newBook(m market, raw marketState, rate, target, price *big.Int, now uint64) book {
	s := raw.accrue(rate, now)
	b := book{marketState: s, price: price, free: above(s.supply, s.borrow)}
	// What one loan can take: up to where the rate starts to climb by itself, or
	// half a percent of the pool if it's already past that. So nobody empties a
	// small pool into a runaway rate, and a big one never turns away a normal loan.
	steady := new(big.Int).Mul(s.supply, big.NewInt(9))
	b.room = above(steady.Div(steady, big.NewInt(10)), s.borrow)
	if least := new(big.Int).Div(s.supply, big.NewInt(200)); b.room.Cmp(least) < 0 {
		b.room = least
	}
	if b.room.Cmp(b.free) > 0 {
		b.room = b.free
	}
	before := 0.0
	if raw.supply.Sign() > 0 {
		before = float(raw.borrow) / float(raw.supply)
	}
	idle := math.Max(0, float64(now)-float(raw.lastUpdate))
	b.atTarget = drift(float(target)/1e18, before, idle)
	b.borrowAPY, b.lendAPY, b.used = b.rates(new(big.Int), new(big.Int))
	perUnit := float(price) / 1e36 * math.Pow10(m.collateral.Decimals-m.loan.Decimals)
	b.btc = perUnit
	if m.Collateral != "BTC" {
		b.btc = 1 / perUnit
	}
	return b
}

// above is a - b, or nothing if b is larger.
func above(a, b *big.Int) *big.Int {
	if a.Cmp(b) <= 0 {
		return new(big.Int)
	}
	return new(big.Int).Sub(a, b)
}

func float(v *big.Int) float64 {
	f, _ := new(big.Float).SetInt(v).Float64()
	return f
}

func (m market) lltv() float64 {
	v, _ := new(big.Int).SetString(m.LLTV, 10)
	return float(v) / 1e18
}

// penalty is what a liquidator takes on top of the debt: Morpho's fixed formula.
func (m market) penalty() float64 { return math.Min(0.15, 1/(1-0.3*(1-m.lltv()))-1) }

// liquidationPrice is where the loan can be liquidated. A fall hurts BTC
// collateral; a rise hurts a BTC debt.
func (m market) liquidationPrice(ltv, btc float64) float64 {
	if m.Collateral == "BTC" {
		return btc * ltv / m.lltv()
	}
	return btc * m.lltv() / ltv
}

// collateralFor rounds up, so the loan never opens above the LTV asked for.
func collateralFor(debt *big.Int, ltvPercent float64, price *big.Int) *big.Int {
	bps := big.NewInt(int64(math.Round(ltvPercent * 100)))
	return mulDivUp(mulDivUp(debt, big.NewInt(10_000), bps), oracleScale, price)
}

type holding struct {
	debt, lent, collateral *big.Int
	ltv, health            float64
	liquidation            float64
}

func (m market) holdings(p position, b book) holding {
	h := holding{
		debt:       mulDivUp(p.borrowShares, add(b.borrow, virtualAssets), add(b.borrowShares, virtualShares)),
		lent:       mulDivDown(p.supplyShares, add(b.supply, virtualAssets), add(b.supplyShares, virtualShares)),
		collateral: p.collateral,
		health:     math.Inf(1),
	}
	if h.debt.Sign() == 0 {
		return h
	}
	value := mulDivDown(p.collateral, b.price, oracleScale)
	h.ltv = float(h.debt) / float(value)
	h.health = m.lltv() / h.ltv
	h.liquidation = m.liquidationPrice(h.ltv, b.btc)
	return h
}

// ---- calls ------------------------------------------------------------------

const (
	selMarket     = "5c60e39a"
	selPosition   = "93c52062"
	selParams     = "2c3c9157"
	selPrice      = "a035b1fe"
	selRate       = "8c00bf6b"
	selTarget     = "01977b57"
	selAggregate3 = "82ad56cb"
	selTimestamp  = "0f28c97d"
	selBlock      = "42cbb15c"
)

func word(v *big.Int) string { return fmt.Sprintf("%064x", v) }

func addressWord(a string) string {
	return strings.Repeat("0", 24) + strings.ToLower(strings.TrimPrefix(a, "0x"))
}

func (m market) params() string {
	v, _ := new(big.Int).SetString(m.LLTV, 10)
	return addressWord(m.loan.Address) + addressWord(m.collateral.Address) + addressWord(m.Oracle) + addressWord(m.IRM) + word(v)
}

func (m market) rateCall(s marketState) string {
	return selRate + m.params() + word(s.supply) + word(s.supplyShares) + word(s.borrow) + word(s.borrowShares) + word(s.lastUpdate) + word(s.fee)
}

type call struct{ to, data string }

// encodeMulticall packs reads into Multicall3.aggregate3, so a whole screen
// comes from one request and one block.
func encodeMulticall(calls []call) string {
	n := func(v int) string { return fmt.Sprintf("%064x", v) }
	var heads, tuples strings.Builder
	offset := len(calls) * 32
	for _, c := range calls {
		size := len(c.data) / 2
		padded := c.data + strings.Repeat("0", (64-len(c.data)%64)%64)
		t := addressWord(c.to) + n(1) + n(96) + n(size) + padded
		heads.WriteString(n(offset))
		tuples.WriteString(t)
		offset += len(t) / 2
	}
	return "0x" + selAggregate3 + n(32) + n(len(calls)) + heads.String() + tuples.String()
}

// decodeMulticall returns each call's reply, or nil where that call failed.
func decodeMulticall(raw []byte) ([][]byte, error) {
	bad := fmt.Errorf("the network sent a reply this version can't read")
	at := func(i int) (int, error) {
		if i < 0 || i+32 > len(raw) {
			return 0, bad
		}
		v := new(big.Int).SetBytes(raw[i : i+32])
		if !v.IsInt64() || v.Int64() > int64(len(raw)) {
			return 0, bad
		}
		return int(v.Int64()), nil
	}
	start, err := at(0)
	if err != nil {
		return nil, err
	}
	count, err := at(start)
	if err != nil {
		return nil, err
	}
	base := start + 32
	out := make([][]byte, count)
	for i := range out {
		rel, err := at(base + i*32)
		if err != nil {
			return nil, err
		}
		tuple := base + rel
		ok, err := at(tuple)
		if err != nil {
			return nil, err
		}
		off, err := at(tuple + 32)
		if err != nil {
			return nil, err
		}
		size, err := at(tuple + off)
		if err != nil {
			return nil, err
		}
		from := tuple + off + 32
		if from+size > len(raw) {
			return nil, bad
		}
		if ok == 1 {
			out[i] = raw[from : from+size]
		}
	}
	return out, nil
}

func splitWords(b []byte, want int) ([]*big.Int, error) {
	if len(b) < want*32 {
		return nil, fmt.Errorf("the network sent an incomplete reply")
	}
	out := make([]*big.Int, want)
	for i := range out {
		out[i] = new(big.Int).SetBytes(b[i*32 : (i+1)*32])
	}
	return out, nil
}

func decodeState(b []byte) (marketState, error) {
	w, err := splitWords(b, 6)
	if err != nil {
		return marketState{}, err
	}
	return marketState{w[0], w[1], w[2], w[3], w[4], w[5]}, nil
}

func decodePosition(b []byte) (position, error) {
	w, err := splitWords(b, 3)
	if err != nil {
		return position{}, err
	}
	return position{w[0], w[1], w[2]}, nil
}

func isAddress(s string) bool {
	if len(s) != 42 || !strings.HasPrefix(s, "0x") {
		return false
	}
	_, err := hex.DecodeString(s[2:])
	return err == nil
}
