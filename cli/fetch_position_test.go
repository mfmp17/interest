package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFetchPositionKeepsClaimTokenOutOfTheURL(t *testing.T) {
	const token = "sekrit-claim-token"
	var gotURI, gotHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotURI = r.URL.RequestURI()
		gotHeader = r.Header.Get("X-Claim-Token")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"position":{"id":"abc","status":"pending_deposit"},"claimable":"0","claimable_display":"0.00","principal_display":"0.00","expected_display":"1.00","missing_display":"1.00","extra_display":"0.00"}`)
	}))
	defer srv.Close()
	t.Setenv("INTEREST_API", srv.URL)

	pos, err := fetchPosition(receipt{ID: "abc", Token: token})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(gotURI, token) || strings.Contains(gotURI, "token=") {
		t.Fatalf("claim token was placed in the URL %s", gotURI)
	}
	if gotURI != "/v1/positions/abc" {
		t.Fatalf("uri=%s", gotURI)
	}
	if gotHeader != token {
		t.Fatalf("header=%q", gotHeader)
	}
	if pos.Position.ID != "abc" || pos.Position.Status != "pending_deposit" {
		t.Fatalf("position=%+v", pos.Position)
	}
}
