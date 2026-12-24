package handler

import (
	"io"
	"net/http"
)

// Handler answers versions 0.1 to 0.3 of the command, which asked a Fred
// server for its status. There isn't one any more: the current version reads
// Base directly. Those versions print this reply, so it says what to do.
func Handler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(http.StatusGone)
	_, _ = io.WriteString(w, "This version is out of date and fixed-rate deposits are closed. Get the current one with: fred.cash update\n")
}
