package main

// `sbrain-whatsapp run`: the connection, read-only (D-368). It connects as the linked companion device, hands every
// message to sbrain (wire.go) and reports its state; it never sends a message, a reaction, a read receipt, presence
// or typing. What it does send is what whatsmeow needs to stay a working companion and nothing a contact sees:
//
//   - delivery receipts of type "inactive" (whatsmeow's default for a client never marked online: the sender's phone
//     shows no second tick for them), the server acks, retry receipts for a message it could not decrypt, the
//     history-sync receipt to the phone, keepalive pings, prekey uploads, app-state (contacts) fetches, and one
//     joined-groups query per process for group names;
//   - never SendPresence (the companion is never "online", so the phone keeps its notifications), never MarkRead,
//     never SendChatPresence, never SendMessage; AutomaticMessageRerequestFromPhone stays off.
//
// Reliability: SynchronousAck with the decrypted-event buffer: a message is acknowledged to WhatsApp only after sbrain
// committed it; otherwise the server delivers it again at the next connection and the buffer replays it. History
// blobs are downloaded in the handler of their notification (ManualHistorySyncDownload) for the same reason.
// Reconnection is this loop's (backoff.go), never whatsmeow's auto-reconnect.
//
// Exit codes: 0 stopped (signal, or sbrain closed stdin); 3 not linked (unpaired, or logged out: the phone unlinked
// the device or it stayed unused too long; whatsmeow deleted the keys); 4 replaced (another client connected with these
// keys); 5 temporarily banned; 6 client outdated (bump whatsmeow); 7 the store is in use; 1 anything else.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types/events"
)

const (
	exitOK       = 0
	exitError    = 1
	exitUsage    = 2
	exitUnlinked = 3
	exitReplaced = 4
	exitBanned   = 5
	exitOutdated = 6
	exitBusy     = 7
)

// StateLine is a `state` line: connecting | connected | disconnected | unpaired | logged_out | replaced | temp_ban |
// outdated | busy.
type StateLine struct {
	T      string `json:"t"`
	State  string `json:"state"`
	Detail string `json:"detail,omitempty"`
	// ExpireS: a temporary ban's remaining seconds, as WhatsApp reports it.
	ExpireS int64 `json:"expire_s,omitempty"`
}

// MeLine names the linked account: sbrain checks it against the source's account.
type MeLine struct {
	T        string `json:"t"`
	JID      string `json:"jid"`
	Number   string `json:"number"`
	PushName string `json:"push_name,omitempty"`
}

// PhoneLine: the owner's phone was seen active (a message or a read receipt from device 0, or a history upload).
// WhatsApp unlinks companions after about 14 days without the phone online.
type PhoneLine struct {
	T  string `json:"t"`
	TS int64  `json:"ts"`
}

// configureDevice sets the companion's props before pairing (they are sent at registration): the name the phone shows
// in Linked devices, and a request for the full history.
func configureDevice() {
	store.DeviceProps.Os = new("sbrain")
	store.DeviceProps.PlatformType = waCompanionReg.DeviceProps_CHROME.Enum()
	store.DeviceProps.RequireFullSync = new(true)
}

type terminal struct {
	code int
	line StateLine
}

type runner struct {
	ctx     context.Context
	cli     *whatsmeow.Client
	wire    *Wire
	owner   Owner
	names   *storeResolver
	down    chan string
	term    chan terminal
	groups  sync.Once
	phoneMu sync.Mutex
	phoneAt time.Time
}

func (r *runner) signalDown(why string) {
	select {
	case r.down <- why:
	default:
	}
}

func (r *runner) signalTerminal(t terminal) {
	select {
	case r.term <- t:
	default:
	}
}

// phoneSeen reports the phone active, at most every 10 minutes.
func (r *runner) phoneSeen(at time.Time) {
	r.phoneMu.Lock()
	if at.Sub(r.phoneAt) < 10*time.Minute {
		r.phoneMu.Unlock()
		return
	}
	r.phoneAt = at
	r.phoneMu.Unlock()
	_ = r.wire.Send(PhoneLine{T: "phone", TS: at.Unix()})
}

// handle is whatsmeow's event handler; false means "not handled": the message is not acknowledged to the server.
func (r *runner) handle(evt any) bool {
	switch e := evt.(type) {
	case *events.Message:
		if n := e.Message.GetProtocolMessage().GetHistorySyncNotification(); n != nil && e.Info.IsFromMe {
			return r.history(n)
		}
		if e.Info.IsFromMe && e.Info.Sender.Device == 0 {
			r.phoneSeen(time.Now())
		}
		rec, ok := Convert(r.ctx, e, r.owner, r.names, "live")
		if !ok {
			return true
		}
		return r.wire.Deliver(r.ctx, []*Record{rec}) == nil
	case *events.Receipt:
		// The owner read something on their phone (a read receipt from their own device 0).
		if e.IsFromMe && e.Sender.Device == 0 {
			r.phoneSeen(time.Now())
		}
	case *events.Connected:
		_ = r.wire.Send(StateLine{T: "state", State: "connected"})
		r.groups.Do(func() { go r.loadGroups() })
	case *events.Disconnected:
		r.signalDown("disconnected")
	case *events.KeepAliveTimeout:
		if time.Since(e.LastSuccess) > 3*time.Minute {
			r.signalDown("keepalive")
		}
	case *events.ConnectFailure:
		r.signalDown(fmt.Sprintf("connect failure %d", int(e.Reason)))
	case *events.LoggedOut:
		r.signalTerminal(terminal{exitUnlinked, StateLine{T: "state", State: "logged_out", Detail: e.Reason.String()}})
	case *events.StreamReplaced:
		r.signalTerminal(terminal{exitReplaced, StateLine{T: "state", State: "replaced"}})
	case *events.TemporaryBan:
		r.signalTerminal(terminal{exitBanned, StateLine{T: "state", State: "temp_ban", Detail: e.Code.String(),
			ExpireS: int64(e.Expire / time.Second)}})
	case *events.ClientOutdated:
		r.signalTerminal(terminal{exitOutdated, StateLine{T: "state", State: "outdated"}})
	case *events.GroupInfo:
		if e.Name != nil {
			r.names.RememberGroupName(e.JID, e.Name.Name)
		}
	case *events.JoinedGroup:
		r.names.RememberGroupName(e.JID, e.Name)
	}
	return true
}

// history downloads one history blob, delivers its messages, then lets whatsmeow acknowledge the notification.
func (r *runner) history(n *waE2E.HistorySyncNotification) bool {
	blob, err := r.cli.DownloadHistorySync(r.ctx, n, true)
	if err != nil {
		var httpErr whatsmeow.DownloadHTTPError
		if errors.As(err, &httpErr) && (httpErr.StatusCode == 404 || httpErr.StatusCode == 410) {
			// Gone from WhatsApp's media servers: asking again would fail the same way at every connection.
			fmt.Fprintf(os.Stderr, "history blob gone (%d), skipped\n", httpErr.StatusCode)
			return true
		}
		fmt.Fprintf(os.Stderr, "history download failed: %T\n", err)
		return false
	}
	r.phoneSeen(time.Now()) // the phone just uploaded it
	recs, st := ConvertHistory(r.ctx, blob, r.owner, r.names, r.cli.ParseWebMessage, r.names.RememberGroupName)
	for len(recs) > 0 { // batches of 2,000: one transaction each on sbrain's side
		k := min(len(recs), 2000)
		if err := r.wire.Deliver(r.ctx, recs[:k]); err != nil {
			return false
		}
		recs = recs[k:]
	}
	_ = r.wire.Send(st)
	if path := n.GetDirectPath(); path != "" {
		go func() { // as whatsmeow's own history loop does once a blob is stored
			_ = r.cli.DeleteMedia(context.WithoutCancel(r.ctx), whatsmeow.MediaHistory, path, n.GetFileEncSHA256(), n.GetEncHandle())
		}()
	}
	return true
}

func (r *runner) loadGroups() {
	ctx, cancel := context.WithTimeout(r.ctx, time.Minute)
	defer cancel()
	groups, err := r.cli.GetJoinedGroups(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "joined groups: %T\n", err)
		return
	}
	for _, g := range groups {
		r.names.RememberGroupName(g.JID, g.Name)
	}
}

// runCmd connects and streams until a stop, a terminal state or stdin closing.
func runCmd(ctx context.Context, storePath string, wire *Wire) int {
	st, err := OpenStore(ctx, storePath, newLog("store"))
	if errors.Is(err, ErrBusy) {
		_ = wire.Send(StateLine{T: "state", State: "busy"})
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
	if dev.ID == nil {
		_ = wire.Send(StateLine{T: "state", State: "unpaired"})
		return exitUnlinked
	}
	configureDevice()
	cli := whatsmeow.NewClient(dev, newLog("client"))
	cli.EnableAutoReconnect = false
	cli.SynchronousAck = true
	cli.EnableDecryptedEventBuffer = true
	cli.ManualHistorySyncDownload = true
	cli.AutomaticMessageRerequestFromPhone = false
	r := &runner{ctx: ctx, cli: cli, wire: wire, names: newStoreResolver(dev),
		owner: Owner{PN: dev.ID.ToNonAD(), LID: dev.LID.ToNonAD()},
		down:  make(chan string, 1), term: make(chan terminal, 1)}
	cli.AddEventHandlerWithSuccessStatus(r.handle)
	_ = wire.Send(MeLine{T: "me", JID: r.owner.PN.String(), Number: r.owner.PN.User, PushName: dev.PushName})

	bo := Backoff{Min: 5 * time.Second, Max: 10 * time.Minute, Stable: 5 * time.Minute}
	for {
		select {
		case <-r.down: // a stale signal from the previous connection
		default:
		}
		_ = wire.Send(StateLine{T: "state", State: "connecting"})
		start := time.Now()
		why := ""
		if err := cli.ConnectContext(ctx); err != nil {
			why = fmt.Sprintf("connect: %T", err)
		} else {
			select {
			case why = <-r.down:
			case t := <-r.term:
				cli.Disconnect()
				_ = wire.Send(t.line)
				return t.code
			case <-ctx.Done():
				cli.Disconnect()
				return exitOK
			case <-wire.Closed():
				cli.Disconnect()
				return exitOK
			}
			cli.Disconnect()
		}
		uptime := time.Since(start)
		wait := jitter(bo.Next(uptime))
		_ = wire.Send(StateLine{T: "state", State: "disconnected", Detail: fmt.Sprintf("%s; retry in %ds", why, int(wait.Seconds()))})
		select {
		case t := <-r.term:
			_ = wire.Send(t.line)
			return t.code
		case <-time.After(wait):
		case <-ctx.Done():
			return exitOK
		case <-wire.Closed():
			return exitOK
		}
	}
}

// statusCmd prints whether the store holds a linked device, without connecting.
func statusCmd(ctx context.Context, storePath string, wire *Wire) int {
	st, err := OpenStore(ctx, storePath, newLog("store"))
	if errors.Is(err, ErrBusy) {
		_ = wire.Send(map[string]any{"t": "status", "busy": true})
		return exitOK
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
	out := map[string]any{"t": "status", "paired": dev.ID != nil}
	if dev.ID != nil {
		out["jid"] = dev.ID.ToNonAD().String()
		out["number"] = dev.ID.User
		out["device"] = dev.ID.Device
		out["push_name"] = dev.PushName
		out["platform"] = dev.Platform
	}
	_ = wire.Send(out)
	return exitOK
}
