package main

import (
	"math/big"
	"strings"
	"testing"
)

func TestParseFormatUnits(t *testing.T) {
	cases := []struct {
		in       string
		decimals uint8
		want     string
		fmtWant  string
	}{
		{"1000", 6, "1000000000", "1000.00"},
		{"6.67", 6, "6670000", "6.67"},
		{"0.000001", 6, "1", "0.000001"},
		{"1.234567890123456789", 18, "1234567890123456789", "1.234567890123456789"},
	}
	for _, tc := range cases {
		u, err := ParseUnits(tc.in, tc.decimals)
		if err != nil {
			t.Fatalf("ParseUnits(%q): %v", tc.in, err)
		}
		if u.String() != tc.want {
			t.Fatalf("ParseUnits(%q)=%s want %s", tc.in, u.String(), tc.want)
		}
		if got := FormatUnits(u, tc.decimals); got != tc.fmtWant {
			t.Fatalf("FormatUnits(%s)=%q want %q", u.String(), got, tc.fmtWant)
		}
	}
}

func TestParseUnitsRejectsInvalidAmounts(t *testing.T) {
	for _, in := range []string{"", "1.2.3", "1.2345678", "12a"} {
		if _, err := ParseUnits(in, 6); err == nil {
			t.Fatalf("ParseUnits(%q) succeeded", in)
		}
	}
	got, err := ParseUnits("$6.67", 6)
	if err != nil {
		t.Fatal(err)
	}
	if got.String() != "6670000" {
		t.Fatalf("ParseUnits($6.67)=%s", got)
	}
	if FormatUnits(nil, 6) != "0.00" {
		t.Fatalf("FormatUnits(nil)=%q", FormatUnits(nil, 6))
	}
}

func TestParseUnitsEdges(t *testing.T) {
	cases := []struct {
		in       string
		decimals uint8
		want     string
	}{
		{"0", 6, "0"},
		{"0.0", 6, "0"},
		{"  0.50 ", 6, "500000"},
		{".5", 6, "500000"},
		{"1.", 6, "1000000"},
		{"00.50", 6, "500000"},
		{"$1,000", 6, ""},
		{"-1", 6, ""},
		{"+1", 6, ""},
		{"1.2a", 6, ""},
		{"1.2", 0, ""},
		{"12", 0, "12"},
	}
	for _, tc := range cases {
		got, err := ParseUnits(tc.in, tc.decimals)
		if tc.want == "" {
			if err == nil {
				t.Fatalf("ParseUnits(%q) = %s, want error", tc.in, got)
			}
			continue
		}
		if err != nil || got.String() != tc.want {
			t.Fatalf("ParseUnits(%q)=%v err=%v want %s", tc.in, got, err, tc.want)
		}
	}
	huge := strings.Repeat("9", 40)
	got, err := ParseUnits(huge, 6)
	if err != nil {
		t.Fatal(err)
	}
	want, ok := new(big.Int).SetString(huge+"000000", 10)
	if !ok || got.Cmp(want) != 0 {
		t.Fatalf("huge=%s", got)
	}
	if FormatUnits(got, 6) != huge+".00" {
		t.Fatalf("format huge=%s", FormatUnits(got, 6))
	}
}
