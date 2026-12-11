package main

// The history sync's conversion, through whatsmeow's own ParseWebMessage on a client whose store is a temporary
// SQLite file (never connected).

import (
	"context"
	"path/filepath"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"google.golang.org/protobuf/proto"
)

func offlineClient(t *testing.T) *whatsmeow.Client {
	t.Helper()
	st, err := OpenStore(context.Background(), filepath.Join(t.TempDir(), "whatsapp.db"), newLog("test"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	dev := st.Container.NewDevice()
	id := ownerPN
	id.Device = 7
	dev.ID = &id
	dev.LID = ownerLID
	return whatsmeow.NewClient(dev, nil)
}

func webMsg(chat, participant string, fromMe bool, id string, ts uint64, m *waE2E.Message, push string) *waHistorySync.HistorySyncMsg {
	w := &waWeb.WebMessageInfo{Key: &waCommon.MessageKey{RemoteJID: proto.String(chat), FromMe: proto.Bool(fromMe), ID: proto.String(id)},
		MessageTimestamp: proto.Uint64(ts), Message: m}
	if participant != "" {
		w.Participant = proto.String(participant)
	}
	if push != "" {
		w.PushName = proto.String(push)
	}
	return &waHistorySync.HistorySyncMsg{Message: w}
}

func TestConvertHistory(t *testing.T) {
	cli := offlineClient(t)
	text := func(s string) *waE2E.Message { return &waE2E.Message{Conversation: proto.String(s)} }
	hs := &waHistorySync.HistorySync{
		SyncType:   waHistorySync.HistorySync_INITIAL_BOOTSTRAP.Enum(),
		ChunkOrder: proto.Uint32(1),
		Progress:   proto.Uint32(40),
		Conversations: []*waHistorySync.Conversation{
			{ID: proto.String(alicePN.String()), Messages: []*waHistorySync.HistorySyncMsg{
				webMsg(alicePN.String(), "", false, "H-A1", 1764000000, text("lunch thursday?"), "Ali"),
				webMsg(alicePN.String(), "", true, "H-A2", 1764000060, text("yes, 12:30"), ""),
				webMsg(alicePN.String(), "", false, "H-A3", 1764000120, &waE2E.Message{}, ""), // nothing kept
			}},
			{ID: proto.String(group.String()), Name: proto.String("Old crew"), Messages: []*waHistorySync.HistorySyncMsg{
				webMsg(group.String(), bobPN.String(), false, "H-G1", 1764000200, text("photos are up"), "bobby"),
			}},
			{ID: proto.String("status@broadcast"), Messages: []*waHistorySync.HistorySyncMsg{
				webMsg("status@broadcast", alicePN.String(), false, "H-S1", 1764000300, text("story"), ""),
			}},
		},
	}
	names := newFake()
	delete(names.groups, group)
	recs, st := ConvertHistory(context.Background(), hs, owner, names, cli.ParseWebMessage, names.RememberGroupName)
	if st.Type != "INITIAL_BOOTSTRAP" || st.Chunk != 1 || st.Progress != 40 || st.Conversations != 2 || st.Messages != 3 || st.Skipped != 2 {
		t.Fatalf("stats: %+v", st)
	}
	if len(recs) != 3 {
		t.Fatalf("records: %d", len(recs))
	}
	a1, a2, g1 := recs[0], recs[1], recs[2]
	if a1.Via != "history" || a1.ID != "H-A1" || a1.FromMe || a1.Sender.Name != "Alice Example" || a1.Sender.PushName != "Ali" || a1.TS != 1764000000 {
		t.Fatalf("a1: %+v", a1)
	}
	if !a2.FromMe || a2.Sender.JID != ownerPN.String() || a2.Chat.JID != alicePN.String() {
		t.Fatalf("a2: %+v", a2)
	}
	if g1.Chat.Name != "Old crew" || g1.Sender.JID != bobPN.String() || g1.Sender.Name != "bobby" {
		t.Fatalf("g1: %+v", g1)
	}
}
