package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"strings"
	"time"
)

// chain reads Base directly. There is no Fred server in between, so there is
// nothing of ours that can be down.
type chain struct {
	cfg  poolConfig
	urls []string
	http *http.Client
}

func openChain() (*chain, error) {
	cfg, err := loadPool()
	if err != nil {
		return nil, err
	}
	return &chain{cfg: cfg, urls: rpcURLs(cfg), http: &http.Client{Timeout: 8 * time.Second}}, nil
}

// rpcURLs honours INTEREST_RPC (one URL, or several separated by commas).
func rpcURLs(cfg poolConfig) []string {
	var out []string
	for _, u := range strings.Split(os.Getenv("INTEREST_RPC"), ",") {
		if u = strings.TrimSpace(u); u != "" {
			out = append(out, u)
		}
	}
	if len(out) == 0 {
		return cfg.RPC
	}
	return out
}

// request tries each endpoint in turn: public ones rate-limit without warning.
func (c *chain) request(method string, params any, out any) error {
	var errs []error
	for _, u := range c.urls {
		err := c.requestFrom(u, method, params, out)
		if err == nil {
			return nil
		}
		errs = append(errs, fmt.Errorf("%s: %w", u, err))
	}
	return fmt.Errorf("couldn't read Base. Check your connection, or set INTEREST_RPC to another endpoint.\n%w", errors.Join(errs...))
}

func (c *chain) requestFrom(url, method string, params any, out any) error {
	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	if err != nil {
		return err
	}
	resp, err := c.http.Post(url, "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var reply struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&reply)
	switch {
	case reply.Error != nil:
		return errors.New(reply.Error.Message)
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("answered %d", resp.StatusCode)
	case decodeErr != nil:
		return decodeErr
	}
	return json.Unmarshal(reply.Result, out)
}

func (c *chain) read(calls []call) ([][]byte, error) {
	var reply string
	params := []any{map[string]string{"to": c.cfg.Multicall, "data": encodeMulticall(calls)}, "latest"}
	if err := c.request("eth_call", params, &reply); err != nil {
		return nil, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(reply, "0x"))
	if err != nil {
		return nil, err
	}
	out, err := decodeMulticall(raw)
	if err != nil {
		return nil, err
	}
	if len(out) != len(calls) {
		return nil, errors.New("the network sent an incomplete reply")
	}
	return out, nil
}

type snapshot struct {
	block     uint64
	books     map[string]book
	positions map[string]position
}

// snapshot reads every market, and one person's positions if who is set.
func (c *chain) snapshot(who string) (*snapshot, error) {
	calls := []call{{c.cfg.Multicall, selTimestamp}, {c.cfg.Multicall, selBlock}}
	stride := 3
	if who != "" {
		stride = 4
	}
	for _, m := range c.cfg.Markets {
		id := strings.TrimPrefix(m.ID, "0x")
		calls = append(calls, call{c.cfg.Morpho, selMarket + id}, call{m.Oracle, selPrice}, call{m.IRM, selTarget + id})
		if who != "" {
			calls = append(calls, call{c.cfg.Morpho, selPosition + id + addressWord(who)})
		}
	}
	replies, err := c.read(calls)
	if err != nil {
		return nil, err
	}
	head, err := splitWords(append(append([]byte{}, replies[0]...), replies[1]...), 2)
	if err != nil {
		return nil, err
	}

	states := make([]marketState, len(c.cfg.Markets))
	prices := make([]*big.Int, len(c.cfg.Markets))
	targets := make([]*big.Int, len(c.cfg.Markets))
	s := &snapshot{block: head[1].Uint64(), books: map[string]book{}, positions: map[string]position{}}
	rates := make([]call, len(c.cfg.Markets))
	for i, m := range c.cfg.Markets {
		r := replies[2+i*stride:]
		if states[i], err = decodeState(r[0]); err != nil {
			return nil, fmt.Errorf("%s market: %w", m.Key, err)
		}
		p, err := splitWords(r[1], 1)
		if err != nil || p[0].Sign() == 0 {
			return nil, fmt.Errorf("%s market: no price from its oracle, so nothing here can be trusted right now", m.Key)
		}
		prices[i] = p[0]
		t, err := splitWords(r[2], 1)
		if err != nil {
			return nil, fmt.Errorf("%s rate: %w", m.Key, err)
		}
		targets[i] = t[0]
		if who != "" {
			if s.positions[m.Key], err = decodePosition(r[3]); err != nil {
				return nil, fmt.Errorf("%s position: %w", m.Key, err)
			}
		}
		rates[i] = call{m.IRM, m.rateCall(states[i])}
	}
	replies, err = c.read(rates)
	if err != nil {
		return nil, err
	}
	for i, m := range c.cfg.Markets {
		r, err := splitWords(replies[i], 1)
		if err != nil {
			return nil, fmt.Errorf("%s rate: %w", m.Key, err)
		}
		s.books[m.Key] = newBook(m, states[i], r[0], targets[i], prices[i], head[0].Uint64())
	}
	return s, nil
}

// checkMarkets confirms the pinned markets are the ones on chain.
func (c *chain) checkMarkets() error {
	calls := make([]call, len(c.cfg.Markets))
	for i, m := range c.cfg.Markets {
		calls[i] = call{c.cfg.Morpho, selParams + strings.TrimPrefix(m.ID, "0x")}
	}
	replies, err := c.read(calls)
	if err != nil {
		return err
	}
	for i, m := range c.cfg.Markets {
		if hex.EncodeToString(replies[i]) != m.params() {
			return fmt.Errorf("the %s market on chain is not the one this version expects; run an update and don't sign anything until this passes", m.Key)
		}
	}
	return nil
}
