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
	if CheckToken(hash, "") || CheckToken(hash, token+" ") || CheckToken("", token) || CheckToken("abcd", token) {
		t.Fatal("rejected token matched")
	}
	// The hash check is not single-use. Replay protection lives in Claim.
	if !CheckToken(hash, token) {
		t.Fatal("second check rejected the bearer token")
	}
	if !CheckToken(HashToken(""), "") {
		t.Fatal("empty token did not match its own hash")
	}
}
