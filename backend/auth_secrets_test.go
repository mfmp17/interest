package main

import "testing"

func TestCheckTokenMatchesHashAndRejectsOtherToken(t *testing.T) {
	const token = "example-claim-token"
	hash := HashToken(token)
	if len(hash) != 64 {
		t.Fatalf("hash length=%d", len(hash))
	}
	if HashToken(token) != hash {
		t.Fatal("hash changed between calls")
	}
	if !CheckToken(hash, token) {
		t.Fatal("token did not match its hash")
	}
	if CheckToken(hash, "other-token") {
		t.Fatal("different token matched the hash")
	}
}
