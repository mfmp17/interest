package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"runtime"
	"strings"
	"time"
)

// appAddress is fixed so a wallet that was told to trust the app still knows
// it next time: wallets remember sites by address and port.
const appAddress = "127.0.0.1:4180"

// serveApp runs the app on this machine only. It is files and nothing else:
// the page talks to Base and to the browser wallet, never back to this process.
func serveApp(fragment string) error {
	h, err := appHandler(rpcURLs)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", appAddress)
	if err != nil {
		if ln, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
			return err
		}
	}
	address := "http://" + ln.Addr().String() + "/" + fragment
	fmt.Printf("\n  The app is open at %s\n  Keep this window open while you use it. Ctrl-C stops it.\n\n", address)
	openBrowser(address)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func appHandler(urls func(poolConfig) []string) (http.Handler, error) {
	cfg, err := loadPool()
	if err != nil {
		return nil, err
	}
	cfg.RPC = urls(cfg)
	// The page's own settings pass through untouched, with this computer's endpoints put in.
	raw, err := webapp.ReadFile("webapp/markets.json")
	if err != nil {
		return nil, err
	}
	var settings map[string]any
	if err := json.Unmarshal(raw, &settings); err != nil {
		return nil, err
	}
	settings["rpc"] = cfg.RPC
	markets, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	files, err := fs.Sub(webapp, "webapp")
	if err != nil {
		return nil, err
	}
	policy := contentPolicy(cfg.RPC)
	static := http.FileServerFS(files)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Another site can point its own name at 127.0.0.1; don't answer to it.
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "127.0.0.1" && host != "localhost" {
			http.Error(w, "This app only answers on this computer.", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Read only.", http.StatusMethodNotAllowed)
			return
		}
		head := w.Header()
		head.Set("Content-Security-Policy", policy)
		head.Set("X-Content-Type-Options", "nosniff")
		head.Set("Referrer-Policy", "no-referrer")
		head.Set("Cache-Control", "no-store")
		if r.URL.Path == "/markets.json" {
			head.Set("Content-Type", "application/json")
			_, _ = w.Write(markets)
			return
		}
		if r.URL.Path != "/" && path.Ext(r.URL.Path) == "" { // /how is how.html, as it is online
			r = r.Clone(r.Context())
			if r.URL.Path == "/position" {
				r.URL.Path = "/"
			} else {
				r.URL.Path += ".html"
			}
		}
		static.ServeHTTP(w, r)
	}), nil
}

// contentPolicy lets the page load its own files and reach the Base endpoints,
// and nothing else.
func contentPolicy(rpc []string) string {
	connect := "'self'"
	for _, u := range rpc {
		if p, err := url.Parse(u); err == nil && p.Host != "" {
			connect += " " + p.Scheme + "://" + p.Host
		}
	}
	return strings.Join([]string{
		"default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self'",
		"connect-src " + connect, "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
	}, "; ")
}

func openBrowser(address string) {
	opener := "xdg-open"
	if runtime.GOOS == "darwin" {
		opener = "open"
	}
	if os.Getenv("INTEREST_NO_BROWSER") == "" {
		_ = exec.Command(opener, address).Start()
	}
}
