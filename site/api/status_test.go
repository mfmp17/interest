package handler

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

func TestHandlerStatusContract(t *testing.T) {
	oversized := bytes.Repeat([]byte("A"), 1<<20)
	cases := []struct {
		name   string
		method string
		target string
		body   []byte
		header http.Header
	}{
		{name: "get", method: http.MethodGet, target: "/api/status"},
		{name: "rewritten path", method: http.MethodGet, target: "/v1/status"},
		{name: "post garbage", method: http.MethodPost, target: "/api/status", body: []byte("{not json")},
		{name: "put", method: http.MethodPut, target: "/api/status"},
		{name: "delete", method: http.MethodDelete, target: "/api/status?x=1"},
		{name: "options", method: http.MethodOptions, target: "/api/status"},
		{name: "oversized body", method: http.MethodPost, target: "/api/status", body: oversized},
		{name: "ignores auth", method: http.MethodGet, target: "/api/status", header: http.Header{"Authorization": []string{"Bearer nope"}, "X-Admin-Token": []string{"nope"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, bytes.NewReader(tc.body))
			for k, vs := range tc.header {
				for _, v := range vs {
					req.Header.Add(k, v)
				}
			}
			rec := httptest.NewRecorder()
			Handler(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
				t.Fatalf("content-type=%q", ct)
			}
			if rec.Header().Get("Access-Control-Allow-Origin") != "*" {
				t.Fatalf("cors=%q", rec.Header().Get("Access-Control-Allow-Origin"))
			}
			var raw map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
				t.Fatalf("json: %v", err)
			}
			if len(raw) != 7 {
				t.Fatalf("fields=%v", raw)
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
				t.Fatal(err)
			}
			if d := time.Since(stamp); d < -time.Minute || d > time.Minute {
				t.Fatalf("server_time skew %s", d)
			}
		})
	}
}

func TestHandlerSurvivesWriteError(t *testing.T) {
	defer func() {
		if rec := recover(); rec != nil {
			t.Fatalf("panic: %v", rec)
		}
	}()
	Handler(&errWriter{}, httptest.NewRequest(http.MethodPost, "/api/status", strings.NewReader("{")))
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
