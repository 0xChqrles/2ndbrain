// sbrain-whatsapp: the WhatsApp sidecar of sbrain (ARCHITECTURE.md §7.2; D-368, D-369). Go, because the client is
// whatsmeow (the library mautrix-whatsapp and Beeper run); behind a CLI contract, per the stack rule (§2): sbrain's
// `whatsapp` connector runs `sbrain-whatsapp run --store <file>` as its child and reads its stdout.
//
//	sbrain-whatsapp login --store <file> [--phone <number>]   link as a companion device (QR code or pairing code)
//	sbrain-whatsapp run --store <file>                        connect, read, hand every message to sbrain (wire.go)
//	sbrain-whatsapp status --store <file>                     linked or not, without connecting
//	sbrain-whatsapp version                                   this build's whatsmeow version
//
// Read-only (D-368): there is no code path that sends a message, a reaction, a receipt a contact sees, presence or
// typing. SIGTERM and SIGINT disconnect and exit 0; a halt SIGKILLs it (sbrain's child registry), which loses nothing:
// what was not acknowledged comes again at the next connection.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
)

func main() {
	os.Exit(mainArgs(os.Args[1:]))
}

func mainArgs(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: sbrain-whatsapp login|run|status|version --store <file> [--phone <number>]")
		return exitUsage
	}
	cmd := args[0]
	if cmd == "version" {
		fmt.Println(whatsmeowVersion())
		return exitOK
	}
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	storePath := fs.String("store", "", "the device store (SQLite file)")
	phone := fs.String("phone", "", "login: link with a pairing code for this number instead of a QR code")
	if err := fs.Parse(args[1:]); err != nil || *storePath == "" || fs.NArg() > 0 {
		fmt.Fprintln(os.Stderr, "usage: sbrain-whatsapp login|run|status --store <file> [--phone <number>]")
		return exitUsage
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	wire := NewWire(os.Stdout, os.Stdin)
	switch cmd {
	case "login":
		return loginCmd(ctx, *storePath, *phone, wire)
	case "run":
		return runCmd(ctx, *storePath, wire)
	case "status":
		return statusCmd(ctx, *storePath, wire)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %s\n", cmd)
		return exitUsage
	}
}

// whatsmeowVersion: the pinned module version this binary was built with (stay current on whatsmeow: D-368).
func whatsmeowVersion() string {
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, d := range bi.Deps {
			if d.Path == "go.mau.fi/whatsmeow" {
				return "whatsmeow " + d.Version
			}
		}
	}
	return "whatsmeow unknown"
}
