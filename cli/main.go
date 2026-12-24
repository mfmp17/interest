package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
)

// version is stamped at build time via -ldflags "-X main.version=..."
var version = "dev"

const (
	green = "\033[32m"
	cyan  = "\033[36m"
	bold  = "\033[1m"
	dim   = "\033[2m"
	reset = "\033[0m"
)

func main() {
	err := run(os.Args[1:])
	switch {
	case err == nil:
	case errors.Is(err, flag.ErrHelp):
		help()
	case errors.Is(err, errDanger):
		os.Exit(2) // lets a script or cron job tell danger from failure
	default:
		text := err.Error()
		fmt.Fprintf(os.Stderr, "\n  %s\n\n", strings.ToUpper(text[:1])+text[1:])
		os.Exit(1)
	}
}

func run(args []string) error {
	cmd := "rates"
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	switch cmd {
	case "rates", "status", "connect":
		return ratesCommand(args)
	case "borrow", "lend":
		return quoteCommand(cmd, args)
	case "repay", "withdraw":
		return serveApp("#position")
	case "position", "balance", "bal":
		return positionCommand(args)
	case "watch":
		return watchCommand(args)
	case "app":
		return serveApp("")
	case "doctor":
		return doctorNow()
	case "update", "upgrade":
		updateCLI()
	case "version", "--version", "-v":
		fmt.Printf("%s %s\n", commandName(), version)
	case "help", "--help", "-h":
		help()
	case "legacy":
		return legacyCommand(args)
	case "deposit", "lock", "claim":
		return errClosed()
	case "positions", "use", "receipt", "support":
		return legacyCommand(append([]string{cmd}, args...))
	default:
		return fmt.Errorf("there's no command called %q. See: %s help", cmd, commandName())
	}
	return nil
}

func help() {
	n := commandName()
	fmt.Printf(`
  %[1]s                      today's rates, both ways
  %[1]s borrow 5000          borrow dollars against BTC (add eurc for euros)
  %[1]s borrow 0.1 btc       borrow BTC against dollars
  %[1]s lend 1000            lend dollars and earn what borrowers pay
  %[1]s position 0x…         what you owe, what you've lent, and when you'd be liquidated
  %[1]s watch                tell me before a loan is liquidated
  %[1]s repay                pay back a loan in the app
  %[1]s withdraw             take out what you've lent, or your collateral
  %[1]s app                  open the app

  %[1]s rates --json         the same numbers, for scripts
  %[1]s doctor               check the connection and the contracts
  %[1]s update               get the latest version
  %[1]s legacy               old fixed-rate receipts

  Options
    borrow --ltv 40          size of the loan against your collateral, up to %[2]d%%
    watch --within 15        warn when BTC is this %% from liquidation
    watch --once             check once; exits with 2 if a loan is in danger

  Nothing here holds your money or your keys. Loans live in Morpho's contracts
  on Base, and your own wallet signs every step.

  INTEREST_RPC               use your own Base endpoint
`, n, int(maxLTV))
	fmt.Println()
}
