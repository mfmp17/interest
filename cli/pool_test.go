package main

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// The same fixtures drive pool.test.mjs, so the CLI and the app can't drift.
type fixture struct {
	Market, Rate, Target, Price string
}

func readFixtures(t *testing.T) (map[string]fixture, uint64, map[string]string) {
	t.Helper()
	var raw map[string]json.RawMessage
	b, err := os.ReadFile("testdata/snapshot.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	var now uint64
	if err := json.Unmarshal(raw["timestamp"], &now); err != nil {
		t.Fatal(err)
	}
	markets := map[string]fixture{}
	for _, k := range []string{"USDC", "EURC", "BTC"} {
		var f fixture
		if err := json.Unmarshal(raw[k], &f); err != nil {
			t.Fatal(err)
		}
		markets[k] = f
	}
	var calldata map[string]string
	b, err = os.ReadFile("testdata/calldata.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &calldata); err != nil {
		t.Fatal(err)
	}
	return markets, now, calldata
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(strings.TrimPrefix(s, "0x"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func pool(t *testing.T) poolConfig {
	t.Helper()
	c, err := loadPool()
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func fixtureBook(t *testing.T, key string) (market, book) {
	t.Helper()
	fx, now, _ := readFixtures(t)
	m, _ := pool(t).market(key)
	s, err := decodeState(unhex(t, fx[key].Market))
	if err != nil {
		t.Fatal(err)
	}
	n := func(h string) *big.Int { return new(big.Int).SetBytes(unhex(t, h)) }
	return m, newBook(m, s, n(fx[key].Rate), n(fx[key].Target), n(fx[key].Price), now)
}

func near(t *testing.T, what string, got, want, tol float64) {
	t.Helper()
	if math.IsNaN(got) || math.Abs(got-want) > tol {
		t.Errorf("%s = %v, want %v within %v", what, got, want, tol)
	}
}

func TestCallsMatchCastByteForByte(t *testing.T) {
	_, _, want := readFixtures(t)
	c := pool(t)
	m, _ := c.market("USDC")
	n := func(v int64) *big.Int { return big.NewInt(v) }
	if got := "0x" + m.rateCall(marketState{n(1), n(2), n(3), n(4), n(5), n(6)}); got != want["rate"] {
		t.Errorf("rate call\n got %s\nwant %s", got, want["rate"])
	}
	got := encodeMulticall([]call{{c.Multicall, selTimestamp}, {m.loan.Address, "70a08231" + addressWord("0x1111111111111111111111111111111111111111")}})
	if got != want["multicall"] {
		t.Errorf("multicall\n got %s\nwant %s", got, want["multicall"])
	}
}

func TestPoolIsBTCAgainstStablecoinsOnly(t *testing.T) {
	var pairs []string
	for _, m := range pool(t).Markets {
		pairs = append(pairs, m.Collateral+">"+m.Loan)
		if m.loan.Address == "" || m.collateral.Address == "" {
			t.Errorf("%s has a token with no address", m.Key)
		}
	}
	if got := strings.Join(pairs, " "); got != "BTC>USDC BTC>EURC USDC>BTC" {
		t.Fatalf("pairs = %s", got)
	}
}

func TestRateModelGivesTheContractsOwnAnswers(t *testing.T) {
	fx, now, _ := readFixtures(t)
	for _, m := range pool(t).Markets {
		raw, err := decodeState(unhex(t, fx[m.Key].Market))
		if err != nil {
			t.Fatal(err)
		}
		n := func(h string) float64 { return float(new(big.Int).SetBytes(unhex(t, h))) / 1e18 }
		used := 0.0
		if raw.supply.Sign() > 0 {
			used = float(raw.borrow) / float(raw.supply)
		}
		start, idle := n(fx[m.Key].Target), float64(now)-float(raw.lastUpdate)
		// borrowRateView averages the drift since the last touch, by Simpson's rule.
		average := (start + drift(start, used, idle) + 2*drift(start, used, idle/2)) / 4
		near(t, m.Key+" average rate, model over contract", curve(used, average)/n(fx[m.Key].Rate), 1, 1e-4)
	}
}

func TestRatesAndPricesFromTheChain(t *testing.T) {
	_, usdc := fixtureBook(t, "USDC")
	near(t, "USDC borrow", usdc.borrowAPY, 0.0497, 0.001)
	near(t, "BTC price", usdc.btc, 48_230, 1_000)
	near(t, "lent out once the room is used", float(add(usdc.borrow, usdc.room))/float(usdc.supply), 0.9, 1e-9)
	_, btc := fixtureBook(t, "BTC")
	near(t, "BTC price from the other side", btc.btc, usdc.btc, usdc.btc*0.002)
	near(t, "an idle market's rate today", btc.borrowAPY, 0.00025, 1e-5)
	if btc.free.Int64() != 1000 {
		t.Errorf("BTC that lenders can take out = %s, want 1000", btc.free)
	}
}

func TestABusyPoolStillTakesOrdinaryLoans(t *testing.T) {
	m, quiet := fixtureBook(t, "USDC")
	raw := quiet.marketState
	at := func(borrow *big.Int) book {
		s := raw
		s.borrow = borrow
		return newBook(m, s, big.NewInt(1), big.NewInt(1_500_000_000), quiet.price, raw.lastUpdate.Uint64())
	}
	busy := at(mulDivDown(raw.supply, big.NewInt(95), big.NewInt(100)))
	near(t, "room in a pool that's 95% out", float(busy.room)/float(busy.supply), 0.005, 1e-9)
	if full := at(new(big.Int).Sub(raw.supply, big.NewInt(7))); full.room.Int64() != 7 {
		t.Errorf("room = %s, more than there is", full.room)
	}
}

func TestABigLoanIsQuotedAtTheRateItCauses(t *testing.T) {
	n := big.NewInt
	b := book{marketState: marketState{supply: n(100_000_000), borrow: n(0), fee: n(0)}, atTarget: 0.04 / secondsYear}
	for borrowed, want := range map[int64]float64{0: 0.01, 90_000_000: 0.04, 100_000_000: 0.16} {
		apy, _, _ := b.rates(n(borrowed), n(0))
		near(t, "rate", apy, math.Expm1(want), 1e-6)
	}
}

func TestLiquidationPricesPointTheRightWay(t *testing.T) {
	m, b := fixtureBook(t, "USDC")
	near(t, "a fall hurts BTC collateral", m.liquidationPrice(0.5, b.btc)/b.btc, 0.5/0.86, 1e-9)
	near(t, "penalty", m.penalty(), 0.04384, 1e-4)
	m, b = fixtureBook(t, "BTC")
	near(t, "a rise hurts a BTC debt", m.liquidationPrice(0.5, b.btc)/b.btc, 0.86/0.5, 1e-9)
}

func TestHoldingsReachLiquidationExactlyAtTheLimit(t *testing.T) {
	m, b := fixtureBook(t, "USDC")
	one := big.NewInt(100_000_000) // 1 BTC
	lltv, _ := new(big.Int).SetString(m.LLTV, 10)
	most := mulDivDown(mulDivDown(one, b.price, oracleScale), lltv, wad)
	shares := mulDivDown(most, add(b.borrowShares, virtualShares), add(b.borrow, virtualAssets))
	h := m.holdings(position{new(big.Int), shares, one}, b)
	near(t, "health", h.health, 1, 1e-6)
	near(t, "liquidation", h.liquidation, b.btc, b.btc*1e-5)
	if r := room(h, b); r > 1e-5 {
		t.Errorf("room = %v, want none", r)
	}
	empty := m.holdings(position{new(big.Int), new(big.Int), new(big.Int)}, b)
	if empty.debt.Sign() != 0 || !math.IsInf(room(empty, b), 1) {
		t.Errorf("an empty wallet looks indebted: %+v", empty)
	}
}

func TestCollateralNeverOpensAboveTheChosenLTV(t *testing.T) {
	for _, key := range []string{"USDC", "EURC", "BTC"} {
		m, b := fixtureBook(t, key)
		for _, debt := range []int64{1, 999, 1_000_000, 123_456_789} {
			for _, ltv := range []float64{1, 33.33, 50, 75} {
				c := collateralFor(big.NewInt(debt), ltv, b.price)
				value := mulDivDown(c, b.price, oracleScale)
				if got := float64(debt) / float(value) * 100; got > ltv*1.0000001 && debt > 1000 {
					t.Errorf("%s: %d at %v%% opened at %v%%", m.Key, debt, ltv, got)
				}
			}
		}
	}
}

func TestMulticallSurvivesHostileReplies(t *testing.T) {
	w := func(v int64) string { return word(big.NewInt(v)) }
	good := w(32) + w(2) + w(64) + w(192) + w(1) + w(64) + w(32) + w(7) + w(0) + w(64) + w(0)
	out, err := decodeMulticall(unhex(t, good))
	if err != nil || len(out) != 2 || out[0][31] != 7 || out[1] != nil {
		t.Fatalf("out=%v err=%v", out, err)
	}
	raw := unhex(t, good)
	for i := range raw { // truncated anywhere, it must fail or answer, never panic
		_, _ = decodeMulticall(raw[:i])
		bent := append([]byte{}, raw...)
		bent[i] = 0xff
		_, _ = decodeMulticall(bent)
	}
}

func TestReadsFallBackToTheNextEndpoint(t *testing.T) {
	limited := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "slow down", http.StatusTooManyRequests)
	}))
	defer limited.Close()
	works := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":"0x2a"}`))
	}))
	defer works.Close()
	t.Setenv("INTEREST_RPC", limited.URL+", "+works.URL)
	c, err := openChain()
	if err != nil {
		t.Fatal(err)
	}
	var got string
	if err := c.request("eth_blockNumber", []any{}, &got); err != nil || got != "0x2a" {
		t.Fatalf("got=%q err=%v", got, err)
	}
	t.Setenv("INTEREST_RPC", limited.URL)
	c, _ = openChain()
	if err := c.request("eth_blockNumber", []any{}, &got); err == nil || !strings.Contains(err.Error(), "INTEREST_RPC") {
		t.Fatalf("err=%v", err)
	}
}
