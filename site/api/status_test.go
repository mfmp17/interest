package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestOldClientsAreToldToUpdate(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodOptions} {
		rec := httptest.NewRecorder()
		Handler(rec, httptest.NewRequest(method, "/v1/status", strings.NewReader("{not json")))
		if rec.Code != http.StatusGone || !strings.Contains(rec.Body.String(), "fred.cash update") {
			t.Fatalf("%s: status=%d body=%q", method, rec.Code, rec.Body)
		}
		for _, claim := range []string{"operational", "APR", "apr", "8%"} {
			if strings.Contains(rec.Body.String(), claim) {
				t.Fatalf("still advertises %q: %s", claim, rec.Body)
			}
		}
	}
}

func TestHandlerSurvivesWriteError(t *testing.T) {
	Handler(&errWriter{}, httptest.NewRequest(http.MethodPost, "/api/status", nil))
}

// Vercel serves a file before it looks at rewrites. With an index.html at the
// root, `curl get.fred.cash | bash` would run a web page.
func TestNothingShadowsTheInstaller(t *testing.T) {
	if _, err := os.Stat("../public/index.html"); err == nil {
		t.Fatal("public/index.html would be served instead of the installer")
	}
	b, err := os.ReadFile("../vercel.json")
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Rewrites []struct {
			Source, Destination string
			Has                 []struct{ Type, Value string }
		}
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	for _, r := range cfg.Rewrites {
		if r.Source != "/" {
			continue
		}
		if len(r.Has) != 1 || r.Has[0].Value != "get.fred.cash" || r.Destination != "/install.sh" {
			t.Fatalf("the first rule for / has to be the installer's, got %+v", r)
		}
		return
	}
	t.Fatal("no rule for /")
}

// "/:path*" looks like it covers everything, and on Vercel it doesn't match "/",
// which is the page people sign on.
func TestPolicyCoversTheHomePage(t *testing.T) {
	b, err := os.ReadFile("../vercel.json")
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Headers []struct {
			Source  string
			Headers []struct{ Key string }
		}
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	for _, rule := range cfg.Headers {
		for _, h := range rule.Headers {
			if h.Key == "Content-Security-Policy" {
				if rule.Source != "/(.*)" {
					t.Fatalf("the policy is set for %q, which leaves out the home page", rule.Source)
				}
				return
			}
		}
	}
	t.Fatal("no content policy")
}

// A file the app needs and Vercel doesn't route is a dead app, and only in production.
func TestEveryAppFileIsServed(t *testing.T) {
	b, err := os.ReadFile("../vercel.json")
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Rewrites []struct {
			Source, Destination string
			Has                 []any
		}
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	param := regexp.MustCompile(`:([a-z]+)(\(.*\))?`)
	reaches := func(url, file string) bool {
		for _, r := range cfg.Rewrites {
			if len(r.Has) > 0 {
				continue // the installer's
			}
			name := param.FindStringSubmatch(r.Source)
			if name == nil {
				if r.Source == url {
					return r.Destination == file
				}
				continue
			}
			pattern := name[2]
			if pattern == "" {
				pattern = "([^/]+)"
			}
			if m := regexp.MustCompile("^" + strings.Replace(r.Source, name[0], pattern, 1) + "$").FindStringSubmatch(url); m != nil {
				return strings.Replace(r.Destination, ":"+name[1], m[1], 1) == file
			}
		}
		return false
	}
	err = filepath.WalkDir("../public/app", func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(path) == ".txt" {
			return err
		}
		file := strings.TrimPrefix(filepath.ToSlash(path), "../public")
		url := strings.TrimPrefix(file, "/app")
		if name, page := strings.CutSuffix(url, ".html"); page {
			url = map[bool]string{true: "/", false: name}[name == "/index"]
		}
		if !reaches(url, file) {
			t.Errorf("%s isn't served at %s", file, url)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// The page can only reach endpoints the policy names.
func TestPolicyAllowsEveryEndpointTheAppUses(t *testing.T) {
	policy, err := os.ReadFile("../vercel.json")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile("../public/app/markets.json")
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct{ RPC []string }
	if err := json.Unmarshal(b, &cfg); err != nil || len(cfg.RPC) == 0 {
		t.Fatalf("rpc=%v err=%v", cfg.RPC, err)
	}
	for _, u := range cfg.RPC {
		host := strings.SplitN(strings.TrimPrefix(u, "https://"), "/", 2)[0]
		if !strings.Contains(string(policy), "https://"+host) {
			t.Errorf("%s is blocked by the content policy", u)
		}
	}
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
