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
	if got := follow(t, load(t).Rewrites, "get.fred.cash", "PT", "/"); got != "/install.sh" {
		t.Fatalf("get.fred.cash serves %q instead of the installer", got)
	}
}

// UK law limits who may promote cryptoassets there, and the other three are under
// sanctions. Anyone there with a loan still has to be able to reach it.
func TestSomeCountriesOnlyReachWhatTheyHave(t *testing.T) {
	cfg := load(t)
	const site = "interest.fred.cash"
	for _, country := range []string{"GB", "RU", "BY", "KP"} {
		for url, want := range map[string]string{
			"/": "/closed.html", "/how": "/closed.html", "/check": "/closed.html", "/interest": "/closed.sh",
			"/position": "/app/index.html", "/risks": "/app/risks.html", "/about": "/app/about.html", "/app.js": "/app/app.js",
		} {
			if got := follow(t, cfg.Rewrites, site, country, url); got != want {
				t.Errorf("%s from %s gets %q, want %q", url, country, got, want)
			}
			if _, err := os.Stat("../public" + want); err != nil {
				t.Error(err)
			}
		}
		if got := follow(t, cfg.Rewrites, "get.fred.cash", country, "/"); got != "/closed.sh" {
			t.Errorf("get.fred.cash from %s gets %q", country, got)
		}
		// Vercel serves a file before it looks at rewrites, so only a redirect closes these.
		for url, want := range map[string]string{
			"/app": "/", "/app/": "/", "/app/index.html": "/", "/app/how.html": "/", "/install.sh": "/closed.sh",
			"/position": "", "/closed.html": "", "/closed.sh": "", "/app/app.js": "",
		} {
			if got := follow(t, cfg.Redirects, site, country, url); got != want {
				t.Errorf("%s from %s is sent to %q, want %q", url, country, got, want)
			}
		}
	}
	for _, country := range []string{"PT", "US", "UA", "GBR", ""} {
		for url, want := range map[string]string{"/": "/app/index.html", "/how": "/app/how.html", "/check": "/app/check.html", "/interest": "/install.sh"} {
			if got := follow(t, cfg.Rewrites, site, country, url); got != want {
				t.Errorf("%s from %q gets %q, want %q", url, country, got, want)
			}
		}
		for _, url := range []string{"/", "/app/index.html", "/install.sh"} {
			if got := follow(t, cfg.Redirects, site, country, url); got != "" {
				t.Errorf("%s from %q is sent to %q", url, country, got)
			}
		}
	}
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
	cfg := load(t)
	err := filepath.WalkDir("../public/app", func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(path) == ".txt" {
			return err
		}
		file := strings.TrimPrefix(filepath.ToSlash(path), "../public")
		url := strings.TrimPrefix(file, "/app")
		if name, page := strings.CutSuffix(url, ".html"); page {
			url = map[bool]string{true: "/", false: name}[name == "/index"]
		}
		if got := follow(t, cfg.Rewrites, "interest.fred.cash", "PT", url); got != file {
			t.Errorf("%s isn't served at %s, which gets %q", file, url, got)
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

type rule struct {
	Source, Destination string
	Has                 []struct{ Type, Key, Value string }
}

type config struct{ Redirects, Rewrites []rule }

func load(t *testing.T) (cfg config) {
	t.Helper()
	b, err := os.ReadFile("../vercel.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	return cfg
}

var param = regexp.MustCompile(`:([a-z]+)(\(.*\))?`)

// follow is where the first rule that fits leads, or nothing if none does.
func follow(t *testing.T, rules []rule, host, country, url string) string {
	t.Helper()
next:
	for _, r := range rules {
		for _, h := range r.Has {
			against := map[string]string{"host": host, "header x-vercel-ip-country": country}
			value, known := against[strings.TrimSpace(h.Type+" "+h.Key)]
			if !known {
				t.Fatalf("this test doesn't know the condition %+v", h)
			}
			if !regexp.MustCompile("^" + h.Value + "$").MatchString(value) {
				continue next
			}
		}
		pattern, to := r.Source, r.Destination
		name := param.FindStringSubmatch(r.Source)
		if name != nil {
			group := name[2]
			if group == "" {
				group = "([^/]+)"
			}
			pattern = strings.Replace(pattern, name[0], group, 1)
		}
		m := regexp.MustCompile("^" + pattern + "$").FindStringSubmatch(url)
		if m == nil {
			continue
		}
		if name != nil {
			to = strings.Replace(to, ":"+name[1], m[1], 1)
		}
		return to
	}
	return ""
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
