package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

type Store struct {
	mu    sync.Mutex
	path  string
	state StoreState
}

type StoreState struct {
	NextDeriveIndex uint64      `json:"next_derive_index"`
	Positions       []*Position `json:"positions"`
}

func OpenStore(path string) (*Store, error) {
	s := &Store{path: path, state: StoreState{Positions: []*Position{}}}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &s.state); err != nil {
			return nil, fmt.Errorf("ledger %s is damaged: %w", path, err)
		}
	case errors.Is(err, os.ErrNotExist):
		if err := s.persistLocked(); err != nil {
			return nil, err
		}
	default:
		// The ledger is there but can't be read, for example a volume mounted
		// with the wrong owner. Carrying on would replace it with an empty one.
		return nil, fmt.Errorf("refusing to start without the ledger: %w", err)
	}
	changed := false
	for _, p := range s.state.Positions {
		beforeExpected, beforePrincipal := p.ExpectedPrincipal, p.Principal
		p.NormalizeFundingModel()
		if p.ExpectedPrincipal != beforeExpected || p.Principal != beforePrincipal {
			changed = true
		}
	}
	if changed {
		_ = s.persistLocked()
	}
	return s, nil
}

// NextIndex reserves a deposit address. If the reservation can't be saved the
// index is not handed out: after a restart it would go to a second customer.
func (s *Store) NextIndex() (uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := s.state.NextDeriveIndex
	s.state.NextDeriveIndex++
	if err := s.persistLocked(); err != nil {
		return 0, fmt.Errorf("couldn't reserve a deposit address: %w", err)
	}
	return idx, nil
}

func (s *Store) Upsert(p *Position) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p.NormalizeFundingModel()
	// If it can't be saved it didn't happen: memory must not run ahead of the disk.
	cp := *p
	for i, old := range s.state.Positions {
		if old.ID == p.ID {
			s.state.Positions[i] = &cp
			if err := s.persistLocked(); err != nil {
				s.state.Positions[i] = old
				return err
			}
			return nil
		}
	}
	s.state.Positions = append(s.state.Positions, &cp)
	if err := s.persistLocked(); err != nil {
		s.state.Positions = s.state.Positions[:len(s.state.Positions)-1]
		return err
	}
	return nil
}

func (s *Store) Get(id string) (*Position, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.state.Positions {
		if p.ID == id {
			cp := *p
			return &cp, true
		}
	}
	return nil, false
}

func (s *Store) All() []*Position {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*Position, 0, len(s.state.Positions))
	for _, p := range s.state.Positions {
		cp := *p
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}

func (s *Store) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil { // or a power cut can leave an empty ledger
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return err
	}
	// The rename lives in the directory, and that has its own trip to the disk.
	if dir, err := os.Open(filepath.Dir(s.path)); err == nil {
		_ = dir.Sync()
		dir.Close()
	}
	return nil
}
