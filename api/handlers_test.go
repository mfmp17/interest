package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPublicRoutes(t *testing.T) {
	mux := newMux()
	oversized := bytes.Repeat([]byte("A"), 1<<20)

	cases := []struct {
		name       string
		method     string
		path       string
		body       []byte
		header     http.Header
		wantStatus int
		wantBody   string
		wantJSON   bool
	}{
		{name: "status get", method: http.MethodGet, path: "/v1/status", wantStatus: http.StatusOK, wantJSON: true},
		{name: "status post", method: http.MethodPost, path: "/v1/status", body: []byte("{"), wantStatus: http.StatusOK, wantJSON: true},
		{name: "status put", method: http.MethodPut, path: "/v1/status", wantStatus: http.StatusOK, wantJSON: true},
		{name: "status delete", method: http.MethodDelete, path: "/v1/status", wantStatus: http.StatusOK, wantJSON: true},
		{name: "status head", method: http.MethodHead, path: "/v1/status", wantStatus: http.StatusOK, wantJSON: true},
		{name: "status oversized body", method: http.MethodPost, path: "/v1/status", body: oversized, wantStatus: http.StatusOK, wantJSON: true},
		{name: "status ignores auth", method: http.MethodGet, path: "/v1/status?apr=nope", header: http.Header{"Authorization": []string{"Bearer nope"}, "X-Admin-Token": []string{"nope"}}, wantStatus: http.StatusOK, wantJSON: true},
		{name: "health", method: http.MethodGet, path: "/health", wantStatus: http.StatusOK, wantBody: "ok"},
		{name: "health post", method: http.MethodPost, path: "/health", body: oversized, wantStatus: http.StatusOK, wantBody: "ok"},
		{name: "root", method: http.MethodGet, path: "/", wantStatus: http.StatusOK, wantBody: "fred api\n"},
		{name: "unknown path", method: http.MethodGet, path: "/v1/nope", wantStatus: http.StatusOK, wantBody: "fred api\n"},
		{name: "status trailing slash falls through", method: http.MethodGet, path: "/v1/status/", wantStatus: http.StatusOK, wantBody: "fred api\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, bytes.NewReader(tc.body))
			for k, vs := range tc.header {
				for _, v := range vs {
					req.Header.Add(k, v)
				}
			}
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
			}
			if tc.wantBody != "" && rec.Body.String() != tc.wantBody {
				t.Fatalf("body=%q want %q", rec.Body.String(), tc.wantBody)
			}
			if tc.wantJSON {
				assertStatusJSON(t, rec)
			}
		})
	}
}

func assertStatusJSON(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("content-type=%q", ct)
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("cors=%q", rec.Header().Get("Access-Control-Allow-Origin"))
	}
	var raw map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("json: %v body=%q", err, rec.Body.String())
	}
	if len(raw) != 7 {
		t.Fatalf("fields=%d (%v)", len(raw), raw)
	}
	var body statusResp
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Service != "fred" || body.APR != 8 || body.LockDays != 365 || body.TVL != "$0" || body.Status != "operational" {
		t.Fatalf("payload=%+v", body)
	}
	if strings.Join(body.Assets, ",") != "USDC,USDT,DAI,OUSD" {
		t.Fatalf("assets=%v", body.Assets)
	}
	stamp, err := time.Parse(time.RFC3339, body.ServerTime)
	if err != nil {
		t.Fatalf("server_time: %v", err)
	}
	if d := time.Since(stamp); d < -time.Minute || d > time.Minute {
		t.Fatalf("server_time skew %s", d)
	}
}

func TestHandlersSurviveWriteError(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/status", nil)
	defer func() {
		if rec := recover(); rec != nil {
			t.Fatalf("panic: %v", rec)
		}
	}()
	statusHandler(&errWriter{}, req)
	healthHandler(&errWriter{}, req)
}

type errWriter struct{ h http.Header }

func (e *errWriter) Header() http.Header {
	if e.h == nil {
		e.h = make(http.Header)
	}
	return e.h
}
func (e *errWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }
func (e *errWriter) WriteHeader(int)           {}
