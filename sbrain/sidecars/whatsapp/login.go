package main

// `sbrain-whatsapp login [--phone <number>]`: links sbrain to the owner's WhatsApp as a companion device, once
// (D-368: re-linking often is one of the signals the research flags; link once and keep the store). Without --phone it
// prints QR codes on stderr (WhatsApp > Settings > Linked devices > Link a device, then scan); with --phone (the
// international number, digits only) it prints an 8-character code to type on the phone instead ("Link with phone
// number instead"). On success it prints {"t":"paired",…} on stdout and exits as soon as the pairing is stored: the
// connector's next start (within a minute) connects and receives the history sync. A store that already holds a
// linked device is left alone.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/mdp/qrterminal/v3"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types/events"
)

// PairedLine is what login prints on stdout.
type PairedLine struct {
	T       string `json:"t"` // "paired"
	JID     string `json:"jid"`
	Number  string `json:"number"`
	Already bool   `json:"already,omitempty"`
}

func loginCmd(ctx context.Context, storePath, phone string, wire *Wire) int {
	st, err := OpenStore(ctx, storePath, newLog("store"))
	// An unlinked connector looks at the store once a minute for a few milliseconds: wait it out.
	for i := 0; i < 5 && errors.Is(err, ErrBusy); i++ {
		time.Sleep(time.Second)
		st, err = OpenStore(ctx, storePath, newLog("store"))
	}
	if errors.Is(err, ErrBusy) {
		fmt.Fprintln(os.Stderr, "The WhatsApp store is in use (a running connector or another login). The connector only holds it "+
			"while linked; if it is linked already, `sbrain whatsapp status` says so.")
		return exitBusy
	} else if err != nil {
		fmt.Fprintf(os.Stderr, "store: %v\n", err)
		return exitError
	}
	defer st.Close()
	dev, err := st.Container.GetFirstDevice(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "store: %v\n", err)
		return exitError
	}
	if dev.ID != nil {
		fmt.Fprintf(os.Stderr, "Already linked as +%s. To link again, remove \"sbrain\" from WhatsApp > Linked devices on your phone first "+
			"(the connector then sees it logged out and clears the store).\n", dev.ID.User)
		_ = wire.Send(PairedLine{T: "paired", JID: dev.ID.ToNonAD().String(), Number: dev.ID.User, Already: true})
		return exitOK
	}
	configureDevice()
	cli := whatsmeow.NewClient(dev, newLog("client"))
	cli.EnableAutoReconnect = false
	cli.DisableLoginAutoReconnect = true // stop at the post-pairing restart: the connector does the first real connection
	paired := make(chan *events.PairSuccess, 1)
	pairErr := make(chan error, 1)
	cli.AddEventHandler(func(evt any) {
		switch e := evt.(type) {
		case *events.PairSuccess:
			select {
			case paired <- e:
			default:
			}
		case *events.PairError:
			select {
			case pairErr <- e.Error:
			default:
			}
		}
	})
	qr, err := cli.GetQRChannel(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "qr channel: %v\n", err)
		return exitError
	}
	if err := cli.ConnectContext(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "connect: %v\n", err)
		return exitError
	}
	defer cli.Disconnect()
	codeAsked := false
	for {
		select {
		case <-ctx.Done():
			return exitError
		case e := <-paired:
			return pairedOK(wire, e)
		case err := <-pairErr:
			fmt.Fprintf(os.Stderr, "pairing failed: %v\n", err)
			return exitError
		case item, ok := <-qr:
			if !ok {
				select {
				case e := <-paired:
					return pairedOK(wire, e)
				case <-time.After(5 * time.Second):
					fmt.Fprintln(os.Stderr, "pairing ended without success")
					return exitError
				}
			}
			switch {
			case item.Event == "code" && phone == "":
				fmt.Fprintln(os.Stderr, "\nOn your phone: WhatsApp > Settings > Linked devices > Link a device, then scan:")
				qrterminal.GenerateHalfBlock(item.Code, qrterminal.L, os.Stderr)
				fmt.Fprintf(os.Stderr, "(a new code comes in %d s)\n", int(item.Timeout.Seconds()))
			case item.Event == "code" && !codeAsked:
				codeAsked = true
				code, err := cli.PairPhone(ctx, phone, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
				if err != nil {
					fmt.Fprintf(os.Stderr, "pairing code: %v\n", err)
					return exitError
				}
				fmt.Fprintf(os.Stderr, "\nOn your phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number "+
					"instead, then type this code:\n\n    %s\n\n(valid a few minutes)\n", code)
			case item.Event == "code":
				// a QR rotation while the owner types the code: nothing to do
			case item == whatsmeow.QRChannelSuccess:
				// PairSuccess follows (or came first)
			default:
				fmt.Fprintf(os.Stderr, "pairing ended: %s\n", item.Event)
				return exitError
			}
		}
	}
}

func pairedOK(wire *Wire, e *events.PairSuccess) int {
	fmt.Fprintf(os.Stderr, "Linked as +%s.\n", e.ID.User)
	_ = wire.Send(PairedLine{T: "paired", JID: e.ID.ToNonAD().String(), Number: e.ID.User})
	// Give whatsmeow a moment to finish its post-pairing writes before the store closes.
	time.Sleep(2 * time.Second)
	return exitOK
}
