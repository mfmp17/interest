package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"golang.org/x/term"
)

// ---- words and numbers ------------------------------------------------------

// commandName echoes back whichever name the person typed: the binary answers
// to both `interest` and `fred.cash`.
func commandName() string {
	if filepath.Base(os.Args[0]) == "fred.cash" {
		return "fred.cash"
	}
	return "interest"
}

func isTerminal(f *os.File) bool { return term.IsTerminal(int(f.Fd())) }

func strong(s string) string {
	if os.Getenv("NO_COLOR") != "" || !isTerminal(os.Stdout) {
		return s
	}
	return bold + s + reset
}

// commas writes 48253.5 as 48,253.5, trimmed to at most places decimals.
func commas(v float64, places int) string {
	s := strconv.FormatFloat(math.Abs(v), 'f', places, 64)
	whole, frac, _ := strings.Cut(s, ".")
	for i := len(whole) - 3; i > 0; i -= 3 {
		whole = whole[:i] + "," + whole[i:]
	}
	if frac = strings.TrimRight(frac, "0"); frac != "" {
		if len(frac) == 1 && places == 2 {
			frac += "0"
		}
		whole += "." + frac
	}
	if v < 0 {
		return "-" + whole
	}
	return whole
}

func sign(asset string) string {
	switch asset {
	case "USDC":
		return "$"
	case "EURC":
		return "€"
	}
	return ""
}

// compact writes large pools as $140.4M.
func compact(units *big.Int, asset string, t token) string {
	v := human(units, t)
	switch {
	case asset == "BTC":
		return commas(v, 4) + " BTC"
	case v >= 1e9:
		return sign(asset) + commas(v/1e9, 2) + "B"
	case v >= 1e6:
		return sign(asset) + commas(v/1e6, 1) + "M"
	case v >= 1e3:
		return sign(asset) + commas(v/1e3, 1) + "K"
	}
	return sign(asset) + commas(v, 2)
}

func human(units *big.Int, t token) float64 { return float(units) / math.Pow10(t.Decimals) }

func amountOf(units *big.Int, t token) string {
	places := 2
	if t.Decimals == 8 {
		places = 8
	}
	return commas(human(units, t), places) + " " + t.Name
}

func percent(v float64) string { return strconv.FormatFloat(v*100, 'f', 2, 64) + "%" }

// parseUnits refuses anything ambiguous: "1,5" is one and a half in Lisbon and
// fifteen after a naive strip.
func parseUnits(s string, decimals int) (*big.Int, error) {
	s = strings.TrimSpace(s)
	if strings.Contains(s, ",") {
		return nil, errors.New("use a dot for decimals and no thousands separators, like 1500.50")
	}
	whole, frac, _ := strings.Cut(s, ".")
	if whole+frac == "" || strings.Trim(whole+frac, "0123456789") != "" {
		return nil, fmt.Errorf("%q isn't an amount; try a number like 0.25", s)
	}
	if len(frac) > decimals {
		return nil, fmt.Errorf("that has too many decimals; the most is %d", decimals)
	}
	v, _ := new(big.Int).SetString("0"+whole+frac+strings.Repeat("0", decimals-len(frac)), 10)
	if v.Sign() == 0 {
		return nil, errors.New("the amount has to be more than zero")
	}
	return v, nil
}

// flagsAnywhere lets options come after the amount, the way people type them.
func flagsAnywhere(fs *flag.FlagSet, args []string) ([]string, error) {
	var words []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		if fs.NArg() == 0 {
			return words, nil
		}
		words = append(words, fs.Arg(0))
		args = fs.Args()[1:]
	}
}

func newFlags(name string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.Usage = func() {}
	fs.SetOutput(os.Stderr)
	return fs
}

// ---- rates ------------------------------------------------------------------

type rateJSON struct {
	Borrow         string  `json:"borrow"`
	Against        string  `json:"against"`
	BorrowAPY      float64 `json:"borrowApy"`
	LendAPY        float64 `json:"lendApy"`
	CanBorrow      string  `json:"canBorrow"`   // in one loan
	CanWithdraw    string  `json:"canWithdraw"` // what lenders could take out now
	LentOut        float64 `json:"lentOut"`
	LiquidationLTV float64 `json:"liquidationLtv"`
	MarketID       string  `json:"marketId"`
}

func ratesCommand(args []string) error {
	fs := newFlags("rates")
	asJSON := fs.Bool("json", false, "")
	if _, err := flagsAnywhere(fs, args); err != nil {
		return err
	}
	c, err := openChain()
	if err != nil {
		return err
	}
	s, err := c.snapshot("")
	if err != nil {
		return err
	}
	if *asJSON {
		out := struct {
			Block   uint64     `json:"block"`
			BTC     float64    `json:"btcUsd"`
			Markets []rateJSON `json:"markets"`
		}{Block: s.block, BTC: s.books["USDC"].btc}
		for _, m := range c.cfg.Markets {
			b := s.books[m.Key]
			out.Markets = append(out.Markets, rateJSON{m.Loan, m.Collateral, b.borrowAPY, b.lendAPY,
				strconv.FormatFloat(human(b.room, m.loan), 'f', -1, 64), strconv.FormatFloat(human(b.free, m.loan), 'f', -1, 64), b.used, m.lltv(), m.ID})
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}

	usdc, eurc, btc := s.books["USDC"], s.books["EURC"], s.books["BTC"]
	row := func(name string, apy float64, note string) {
		fmt.Println(strings.TrimRight(fmt.Sprintf("    %-6s %7s a year   %s", name, percent(apy), note), " "))
	}
	has := func(key string) string {
		m, _ := c.cfg.market(key)
		b := s.books[key]
		switch {
		case key == "BTC" && human(b.free, m.loan) < 0.001:
			return "none to borrow: nobody is lending BTC here yet"
		case b.used > targetUse:
			return compact(b.room, m.Loan, m.loan) + " to borrow, and the rate is climbing"
		}
		return compact(b.room, m.Loan, m.loan) + " to borrow"
	}
	fmt.Printf("\n  BTC is %s. Live from Base, block %s.\n", strong("$"+commas(usdc.btc, 0)), commas(float64(s.block), 0))
	fmt.Printf("\n  %s\n", strong("Borrow dollars or euros against BTC"))
	row("USDC", usdc.borrowAPY, has("USDC"))
	row("EURC", eurc.borrowAPY, has("EURC"))
	fmt.Printf("\n  %s\n", strong("Borrow BTC against dollars"))
	row("BTC", btc.borrowAPY, has("BTC"))
	fmt.Printf("\n  %s\n", strong("Lend"))
	row("USDC", usdc.lendAPY, "")
	row("EURC", eurc.lendAPY, "")
	row("BTC", btc.lendAPY, "")
	name := commandName()
	fmt.Printf("\n  Borrowers set these rates, so they move and aren't guaranteed.\n\n")
	fmt.Printf("  %-28s borrow dollars against BTC\n", name+" borrow 5000")
	fmt.Printf("  %-28s borrow BTC against dollars\n", name+" borrow 0.1 btc")
	fmt.Printf("  %-28s lend dollars\n\n", name+" lend 1000")
	return nil
}

// ---- borrow and lend --------------------------------------------------------

func quoteCommand(verb string, args []string) error {
	fs := newFlags(verb)
	ltv := fs.Float64("ltv", defaultLTV, "")
	noOpen := fs.Bool("no-open", false, "")
	words, err := flagsAnywhere(fs, args)
	if err != nil {
		return err
	}
	if len(words) == 0 || len(words) > 2 {
		return fmt.Errorf("say how much, like: %s %s 5000 usdc", commandName(), verb)
	}
	asset := "USDC"
	if len(words) == 2 {
		if asset = strings.ToUpper(words[1]); asset == "CBBTC" {
			asset = "BTC"
		}
	}
	c, err := openChain()
	if err != nil {
		return err
	}
	m, ok := c.cfg.market(asset)
	if !ok {
		return fmt.Errorf("%s isn't in this pool; it's BTC, USDC and EURC only", words[1])
	}
	amount, err := parseUnits(words[0], m.loan.Decimals)
	if err != nil {
		return err
	}
	if verb == "borrow" && (*ltv < 1 || *ltv > maxLTV) {
		return fmt.Errorf("--ltv has to be between 1 and %.0f; loans are liquidated at %.0f", maxLTV, m.lltv()*100)
	}
	s, err := c.snapshot("")
	if err != nil {
		return err
	}
	b := s.books[m.Key]
	yearly := func(apy float64) string {
		v := human(amount, m.loan) * apy
		if m.Loan == "BTC" {
			return commas(v, 6) + " BTC"
		}
		return sign(m.Loan) + commas(v, 2)
	}

	typed := words[0]
	if _, frac, _ := strings.Cut(typed, "."); len(frac) == 3 {
		typed += "0" // the page takes 5.000 for five thousand
	}
	fragment := fmt.Sprintf("#%s=%s&asset=%s", verb, typed, asset)
	if verb == "lend" {
		_, apy, _ := b.rates(new(big.Int), amount)
		fmt.Printf("\n  %s\n\n", strong("Lend "+amountOf(amount, m.loan)))
		fmt.Printf("  You earn     %s a year, about %s. Borrowers set the rate, so it moves.\n", percent(apy), yearly(apy))
		fmt.Printf("  You can      take it back any time there's money that isn't out on loan.\n")
		fmt.Printf("               Right now %s of the pool is lent out and %s is free.\n", percent(b.used), compact(b.free, m.Loan, m.loan))
		fmt.Printf("  Your risk    if BTC crashes faster than loans can be sold off, lenders share the loss.\n\n")
	} else {
		collateral := collateralFor(amount, *ltv, b.price)
		liq := m.liquidationPrice(*ltv/100, b.btc)
		fmt.Printf("\n  %s\n\n", strong("Borrow "+amountOf(amount, m.loan)))
		fmt.Printf("  You put in   %s, so the loan is %.0f%% of its value.\n", amountOf(collateral, m.collateral), *ltv)
		apy, _, after := b.rates(amount, new(big.Int))
		if amount.Cmp(b.room) > 0 {
			apy, _, after = b.rates(b.room, new(big.Int))
		}
		if after > targetUse {
			fmt.Printf("  You pay      %s a year, about %s. More than 90%% of the pool is out on\n", percent(apy), yearly(apy))
			fmt.Printf("               loan, so it's climbing every day until that changes.\n")
		} else {
			fmt.Printf("  You pay      %s a year, about %s. It's variable, and it climbs every day\n", percent(apy), yearly(apy))
			fmt.Printf("               that more than 90%% of the pool is out on loan.\n")
		}
		direction := "falls to"
		if m.Collateral != "BTC" {
			direction = "rises to"
		}
		fmt.Printf("  You lose     if BTC %s %s, %.0f%% from here. Then your collateral is sold\n", direction, strong(sign(stable(m))+commas(liq, 0)), math.Abs(liq/b.btc-1)*100)
		fmt.Printf("               to repay the loan, plus a %.1f%% penalty.\n\n", m.penalty()*100)
		fragment += "&ltv=" + strconv.FormatFloat(*ltv, 'f', -1, 64)
		if amount.Cmp(b.room) > 0 {
			if m.Loan == "BTC" && human(b.free, m.loan) < 0.001 {
				fmt.Printf("  Nobody is lending BTC here yet, so there's none to borrow.\n\n")
			} else {
				fmt.Printf("  Only %s can be borrowed at once right now. More would set the rate climbing every day.\n\n", compact(b.room, m.Loan, m.loan))
			}
			return nil
		}
	}
	if *noOpen || !isTerminal(os.Stdin) {
		fmt.Printf("  To sign it with your wallet: %s app\n\n", commandName())
		return nil
	}
	fmt.Print("  Press Enter to sign it in your browser wallet, or Ctrl-C to stop. ")
	if _, err := stdin.ReadString('\n'); err != nil {
		return nil
	}
	return serveApp(fragment)
}

// stable is the market's non-BTC side, which its BTC price is quoted in.
func stable(m market) string {
	if m.Loan == "BTC" {
		return m.Collateral
	}
	return m.Loan
}

// ---- position and watch -----------------------------------------------------

type settings struct {
	Address string `json:"address"`
}

func settingsPath() string { return filepath.Join(os.Getenv("HOME"), ".interest", "config.json") }

// whose returns the address given, or the last one used.
func whose(words []string) (string, error) {
	if len(words) > 1 {
		return "", errors.New("give one address")
	}
	if len(words) == 1 {
		if !isAddress(words[0]) {
			return "", fmt.Errorf("%q isn't an address; it should be 0x and 40 characters", words[0])
		}
		b, _ := json.Marshal(settings{words[0]})
		if err := writeFileAtomic(settingsPath(), b); err != nil {
			fmt.Fprintf(os.Stderr, "couldn't remember that address: %v\n", err)
		}
		return words[0], nil
	}
	var s settings
	if b, err := os.ReadFile(settingsPath()); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	if !isAddress(s.Address) {
		return "", errors.New("which wallet? Add its address once and it'll be remembered, like: " + commandName() + " position 0x…")
	}
	return s.Address, nil
}

func positionCommand(args []string) error {
	fs := newFlags("position")
	words, err := flagsAnywhere(fs, args)
	if err != nil {
		return err
	}
	who, err := whose(words)
	if err != nil {
		return err
	}
	c, err := openChain()
	if err != nil {
		return err
	}
	s, err := c.snapshot(who)
	if err != nil {
		return err
	}
	fmt.Printf("\n  %s\n\n", who)
	any := false
	for _, m := range c.cfg.Markets {
		b := s.books[m.Key]
		h := m.holdings(s.positions[m.Key], b)
		if h.collateral.Sign() > 0 || h.debt.Sign() > 0 {
			any = true
			fmt.Printf("  %s\n", strong("You owe "+amountOf(h.debt, m.loan)+" against "+amountOf(h.collateral, m.collateral)))
			if h.debt.Sign() > 0 {
				fmt.Printf("    %s\n", standing(m, h, b))
				fmt.Printf("    Costs %s a year today.\n", percent(b.borrowAPY))
			}
			fmt.Println()
		}
		if h.lent.Sign() > 0 {
			any = true
			fmt.Printf("  %s\n    Earns %s a year today.\n\n", strong("You're lending "+amountOf(h.lent, m.loan)), percent(b.lendAPY))
		}
	}
	if !any {
		fmt.Printf("  Nothing borrowed or lent here from this wallet.\n\n")
	}
	return nil
}

func standing(m market, h holding, b book) string {
	verb := "falls"
	if m.Collateral != "BTC" {
		verb = "rises"
	}
	return fmt.Sprintf("Liquidated if BTC %s %.0f%%, from %s%s to %s%s.", verb, room(h, b)*100,
		sign(stable(m)), commas(b.btc, 0), sign(stable(m)), commas(h.liquidation, 0))
}

// room is how far BTC can move before liquidation, as a fraction of today's price.
func room(h holding, b book) float64 {
	if h.debt.Sign() == 0 {
		return math.Inf(1)
	}
	if h.health <= 1 {
		return 0
	}
	return math.Abs(h.liquidation/b.btc - 1)
}

var errDanger = errors.New("a loan is close to liquidation")

func watchCommand(args []string) error {
	fs := newFlags("watch")
	within := fs.Float64("within", 15, "")
	every := fs.Duration("every", time.Minute, "")
	once := fs.Bool("once", false, "")
	words, err := flagsAnywhere(fs, args)
	if err != nil {
		return err
	}
	who, err := whose(words)
	if err != nil {
		return err
	}
	if *every < 10*time.Second {
		return errors.New("--every has to be at least 10s, or public endpoints will cut you off")
	}
	c, err := openChain()
	if err != nil {
		return err
	}
	if !*once {
		fmt.Printf("\n  Watching %s.\n  You'll be told when BTC is within %.0f%% of a liquidation. Ctrl-C stops.\n\n", who, *within)
	}
	var lastAlert time.Time
	lastRead, warned := time.Now(), false
	for {
		danger, line, err := check(c, who, *within/100)
		stamp := time.Now().Format("15:04")
		switch {
		case err != nil && *once:
			return err
		case err != nil:
			fmt.Printf("  %s  Couldn't read Base, trying again. You are not being watched until this clears.\n", stamp)
			if !warned && time.Since(lastRead) > 10*time.Minute {
				notify("Can't reach Base, so your loan isn't being watched.")
				warned = true
			}
		default:
			lastRead, warned = time.Now(), false
			fmt.Printf("  %s  %s\n", stamp, line)
			if danger && time.Since(lastAlert) > 30*time.Minute {
				notify(line)
				lastAlert = time.Now()
			}
			if !danger {
				lastAlert = time.Time{}
			}
		}
		if *once {
			if danger {
				return errDanger
			}
			return nil
		}
		time.Sleep(*every)
	}
}

func check(c *chain, who string, within float64) (danger bool, line string, err error) {
	s, err := c.snapshot(who)
	if err != nil {
		return false, "", err
	}
	closest := math.Inf(1)
	line = fmt.Sprintf("No open loan. BTC is $%s.", commas(s.books["USDC"].btc, 0))
	for _, m := range c.cfg.Markets {
		b := s.books[m.Key]
		h := m.holdings(s.positions[m.Key], b)
		if r := room(h, b); r < closest {
			closest, line = r, standing(m, h, b)
		}
	}
	return closest <= within, line, nil
}

// notify shows a desktop notification. The text is an argument, never script.
func notify(text string) {
	fmt.Print("\a")
	if runtime.GOOS != "darwin" {
		return
	}
	_ = exec.Command("osascript",
		"-e", "on run argv",
		"-e", "display notification (item 1 of argv) with title \"interest\" sound name \"Sosumi\"",
		"-e", "end run", text).Run()
}

// ---- doctor -----------------------------------------------------------------

func doctorNow() error {
	c, err := openChain()
	if err != nil {
		return err
	}
	fmt.Printf("\n  %s %s\n\n", commandName(), version)
	working := 0
	for _, u := range c.urls {
		one := &chain{cfg: c.cfg, urls: []string{u}, http: c.http}
		start := time.Now()
		if _, err := one.read([]call{{c.cfg.Multicall, selBlock}}); err != nil {
			fmt.Printf("  not answering   %s\n", u)
			continue
		}
		working++
		fmt.Printf("  %4d ms         %s\n", time.Since(start).Milliseconds(), u)
	}
	if working == 0 {
		return errors.New("no endpoint is answering; check your connection, or set INTEREST_RPC")
	}
	if err := c.checkMarkets(); err != nil {
		return err
	}
	fmt.Printf("\n  All %d markets match the contracts on Base.\n\n", len(c.cfg.Markets))
	return nil
}
