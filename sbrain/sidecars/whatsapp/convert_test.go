package main

// Conversion of whatsmeow events into records, on made-up data only (this repository is public): numbers in the
// reserved +1 555 01xx range, invented names and texts.

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

var (
	ownerPN  = types.NewJID("15550100001", types.DefaultUserServer)
	ownerLID = types.NewJID("900000000000001", types.HiddenUserServer)
	alicePN  = types.NewJID("15550100002", types.DefaultUserServer)
	aliceLID = types.NewJID("900000000000002", types.HiddenUserServer)
	bobPN    = types.NewJID("15550100003", types.DefaultUserServer)
	group    = types.NewJID("120363000000000001", types.GroupServer)
	owner    = Owner{PN: ownerPN, LID: ownerLID}
	at       = time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
)

type fakeResolver struct {
	pn     map[types.JID]types.JID
	names  map[types.JID]string
	push   map[types.JID]string
	groups map[types.JID]string
}

func newFake() *fakeResolver {
	return &fakeResolver{
		pn:     map[types.JID]types.JID{aliceLID: alicePN},
		names:  map[types.JID]string{alicePN: "Alice Example"},
		push:   map[types.JID]string{bobPN: "bobby"},
		groups: map[types.JID]string{group: "Runtime core"},
	}
}

func (f *fakeResolver) PN(_ context.Context, j types.JID) types.JID {
	if p, ok := f.pn[j.ToNonAD()]; ok {
		return p
	}
	return j
}
func (f *fakeResolver) Name(_ context.Context, j types.JID) string     { return f.names[j.ToNonAD()] }
func (f *fakeResolver) PushName(_ context.Context, j types.JID) string { return f.push[j.ToNonAD()] }
func (f *fakeResolver) GroupName(j types.JID) string                   { return f.groups[j.ToNonAD()] }
func (f *fakeResolver) RememberGroupName(j types.JID, n string)        { f.groups[j.ToNonAD()] = n }

func msgEvt(chat, sender types.JID, fromMe bool, id string, m *waE2E.Message) *events.Message {
	return &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsFromMe: fromMe, IsGroup: chat.Server == types.GroupServer},
		ID:            id, Timestamp: at, PushName: "",
	}, Message: m}
}

func mustConvert(t *testing.T, evt *events.Message) *Record {
	t.Helper()
	rec, ok := Convert(context.Background(), evt, owner, newFake(), "live")
	if !ok {
		t.Fatalf("not converted")
	}
	return rec
}

func TestDirectTextIn(t *testing.T) {
	sender := alicePN
	sender.Device = 3
	rec := mustConvert(t, msgEvt(alicePN, sender, false, "3EB0AAA1", &waE2E.Message{Conversation: proto.String("can you send the deck by friday?")}))
	want := Record{T: "msg", V: 1, Via: "live", Owner: "15550100001", ID: "3EB0AAA1", TS: at.Unix(),
		Chat:   Chat{JID: "15550100002@s.whatsapp.net", Kind: "user", Name: "Alice Example"},
		Sender: Sender{JID: "15550100002@s.whatsapp.net", Name: "Alice Example", Device: 3},
		Kind:   "message", Text: "can you send the deck by friday?"}
	got, _ := json.Marshal(rec)
	exp, _ := json.Marshal(want)
	if string(got) != string(exp) {
		t.Fatalf("got  %s\nwant %s", got, exp)
	}
}

func TestLIDChatAndSenderMapToPhoneNumbers(t *testing.T) {
	// A one-to-one chat addressed by LID: the alternate address the message carried wins, else the store's mapping.
	e := msgEvt(aliceLID, aliceLID, false, "3EB0AAA2", &waE2E.Message{Conversation: proto.String("hi")})
	rec := mustConvert(t, e)
	if rec.Chat.JID != "15550100002@s.whatsapp.net" || rec.Sender.JID != "15550100002@s.whatsapp.net" {
		t.Fatalf("lid not mapped: %+v %+v", rec.Chat, rec.Sender)
	}
	unknown := types.NewJID("900000000000099", types.HiddenUserServer)
	e = msgEvt(unknown, unknown, false, "3EB0AAA3", &waE2E.Message{Conversation: proto.String("hi")})
	e.Info.SenderAlt = types.NewJID("15550100099", types.DefaultUserServer)
	rec = mustConvert(t, e)
	if rec.Chat.JID != "15550100099@s.whatsapp.net" || rec.Sender.JID != "15550100099@s.whatsapp.net" {
		t.Fatalf("alt not used: %+v %+v", rec.Chat, rec.Sender)
	}
	// Nothing known: the LID stays.
	e = msgEvt(unknown, unknown, false, "3EB0AAA4", &waE2E.Message{Conversation: proto.String("hi")})
	if rec = mustConvert(t, e); rec.Chat.JID != "900000000000099@lid" {
		t.Fatalf("lid lost: %+v", rec.Chat)
	}
}

func TestOwnMessageFromPhoneIsFromMe(t *testing.T) {
	e := msgEvt(alicePN, ownerPN, true, "3EB0BBB1", &waE2E.Message{Conversation: proto.String("I'll send it tomorrow")})
	e.Info.RecipientAlt = aliceLID
	rec := mustConvert(t, e)
	if !rec.FromMe || rec.Sender.JID != "15550100001@s.whatsapp.net" || rec.Sender.Device != 0 || rec.Sender.Name != "" {
		t.Fatalf("own message: %+v", rec)
	}
	if rec.Chat.JID != "15550100002@s.whatsapp.net" {
		t.Fatalf("chat: %+v", rec.Chat)
	}
}

func TestGroupReplyMentionAndQuote(t *testing.T) {
	e := msgEvt(group, bobPN, false, "3EB0CCC1", &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text: proto.String("@15550100001 is the release still on for monday?"),
		ContextInfo: &waE2E.ContextInfo{
			MentionedJID:  []string{ownerPN.String()},
			StanzaID:      proto.String("3EB0CCC0"),
			Participant:   proto.String(aliceLID.String()),
			QuotedMessage: &waE2E.Message{Conversation: proto.String("release planned monday")},
			IsForwarded:   proto.Bool(false),
		},
	}})
	e.Info.PushName = "Bob B."
	rec := mustConvert(t, e)
	if rec.Chat.Kind != "group" || rec.Chat.Name != "Runtime core" || rec.Chat.JID != group.String() {
		t.Fatalf("chat: %+v", rec.Chat)
	}
	if rec.Sender.Name != "Bob B." || rec.Sender.PushName != "Bob B." {
		t.Fatalf("sender: %+v", rec.Sender)
	}
	if !rec.MentionsOwner || len(rec.Mentions) != 1 {
		t.Fatalf("mention: %+v", rec)
	}
	if rec.Quoted == nil || rec.Quoted.ID != "3EB0CCC0" || rec.Quoted.Sender != "15550100002@s.whatsapp.net" ||
		rec.Quoted.Text != "release planned monday" {
		t.Fatalf("quoted: %+v", rec.Quoted)
	}
}

func TestReplyToOwnersMessageAddressesOwner(t *testing.T) {
	e := msgEvt(group, bobPN, false, "3EB0CCC2", &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text:        proto.String("agreed, can you own it?"),
		ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("3EB0CCC1"), Participant: proto.String(ownerLID.String())},
	}})
	if rec := mustConvert(t, e); !rec.MentionsOwner {
		t.Fatalf("a reply to the owner is addressed to them: %+v", rec)
	}
	e.Message.ExtendedTextMessage.ContextInfo.Participant = proto.String(alicePN.String())
	if rec := mustConvert(t, e); rec.MentionsOwner {
		t.Fatalf("a reply to someone else is not: %+v", rec)
	}
}

func TestMediaMetadataOnly(t *testing.T) {
	rec := mustConvert(t, msgEvt(alicePN, alicePN, false, "3EB0DDD1", &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{
		FileName: proto.String("q4-plan.pdf"), Mimetype: proto.String("application/pdf"), FileLength: proto.Uint64(48213),
		Caption: proto.String("the plan"), URL: proto.String("https://mmg.example.invalid/x"),
	}}))
	if rec.Text != "the plan" || rec.Media == nil || *rec.Media != (Media{Type: "document", Mime: "application/pdf", Size: 48213, Name: "q4-plan.pdf"}) {
		t.Fatalf("document: %+v %+v", rec, rec.Media)
	}
	rec = mustConvert(t, msgEvt(alicePN, alicePN, false, "3EB0DDD2", &waE2E.Message{AudioMessage: &waE2E.AudioMessage{
		PTT: proto.Bool(true), Seconds: proto.Uint32(42), Mimetype: proto.String("audio/ogg; codecs=opus")}}))
	if rec.Text != "" || rec.Media.Type != "voice" || rec.Media.Seconds != 42 {
		t.Fatalf("voice: %+v %+v", rec, rec.Media)
	}
	b, _ := json.Marshal(rec)
	if json.Valid(b) && string(b) != "" && containsKey(b, "url") {
		t.Fatalf("no download URL is handed over: %s", b)
	}
}

func containsKey(b []byte, key string) bool {
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	media, _ := m["media"].(map[string]any)
	_, ok := media[key]
	return ok
}

func TestPollLocationContact(t *testing.T) {
	rec := mustConvert(t, msgEvt(group, bobPN, false, "3EB0EEE1", &waE2E.Message{PollCreationMessageV3: &waE2E.PollCreationMessage{
		Name: proto.String("Offsite date?"), Options: []*waE2E.PollCreationMessage_Option{{OptionName: proto.String("Jan 12")}, {OptionName: proto.String("Jan 19")}}}}))
	if rec.Text != "[poll] Offsite date? · Jan 12 / Jan 19" {
		t.Fatalf("poll: %q", rec.Text)
	}
	rec = mustConvert(t, msgEvt(alicePN, alicePN, false, "3EB0EEE2", &waE2E.Message{LocationMessage: &waE2E.LocationMessage{
		Name: proto.String("Cafe Example"), DegreesLatitude: proto.Float64(1), DegreesLongitude: proto.Float64(2)}}))
	if rec.Text != "[location] Cafe Example" {
		t.Fatalf("location: %q", rec.Text)
	}
	rec = mustConvert(t, msgEvt(alicePN, alicePN, false, "3EB0EEE3", &waE2E.Message{ContactMessage: &waE2E.ContactMessage{
		DisplayName: proto.String("Carol Example")}}))
	if rec.Text != "[contact] Carol Example" {
		t.Fatalf("contact: %q", rec.Text)
	}
}

func TestEditRevokeReaction(t *testing.T) {
	edit := msgEvt(alicePN, alicePN, false, "3EB0FFF9", &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(), Key: &waCommon.MessageKey{ID: proto.String("3EB0AAA1")},
		EditedMessage: &waE2E.Message{Conversation: proto.String("can you send the deck by thursday?")},
		TimestampMS:   proto.Int64(at.Add(time.Minute).UnixMilli()),
	}})
	rec := mustConvert(t, edit)
	if rec.Kind != "edit" || rec.Target != "3EB0AAA1" || rec.EditTS != at.Add(time.Minute).Unix() || rec.Text != "can you send the deck by thursday?" {
		t.Fatalf("edit: %+v", rec)
	}
	revoke := msgEvt(alicePN, alicePN, false, "3EB0FFFA", &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type: waE2E.ProtocolMessage_REVOKE.Enum(), Key: &waCommon.MessageKey{ID: proto.String("3EB0AAA1")}}})
	if rec = mustConvert(t, revoke); rec.Kind != "revoke" || rec.Target != "3EB0AAA1" || rec.Text != "" {
		t.Fatalf("revoke: %+v", rec)
	}
	react := msgEvt(alicePN, alicePN, false, "3EB0FFFB", &waE2E.Message{ReactionMessage: &waE2E.ReactionMessage{
		Key: &waCommon.MessageKey{ID: proto.String("3EB0BBB1")}, Text: proto.String("👍")}})
	if rec = mustConvert(t, react); rec.Kind != "reaction" || rec.Target != "3EB0BBB1" || rec.Text != "👍" {
		t.Fatalf("reaction: %+v", rec)
	}
}

func TestSkipped(t *testing.T) {
	cases := map[string]*events.Message{
		"status update": msgEvt(types.StatusBroadcastJID, alicePN, false, "S1", &waE2E.Message{Conversation: proto.String("story")}),
		"newsletter": msgEvt(types.NewJID("120363000000000009", types.NewsletterServer), alicePN, false, "N1",
			&waE2E.Message{Conversation: proto.String("post")}),
		"history sync notification": msgEvt(ownerPN, ownerPN, true, "H1", &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type: waE2E.ProtocolMessage_HISTORY_SYNC_NOTIFICATION.Enum(), HistorySyncNotification: &waE2E.HistorySyncNotification{}}}),
		"empty":   msgEvt(alicePN, alicePN, false, "E1", &waE2E.Message{}),
		"nil msg": msgEvt(alicePN, alicePN, false, "E2", nil),
	}
	for name, e := range cases {
		if rec, ok := Convert(context.Background(), e, owner, newFake(), "live"); ok {
			t.Errorf("%s: kept %+v", name, rec)
		}
	}
}

func TestBroadcastListKept(t *testing.T) {
	list := types.NewJID("1765000000", types.BroadcastServer)
	rec := mustConvert(t, msgEvt(list, ownerPN, true, "B1", &waE2E.Message{Conversation: proto.String("happy new year")}))
	if rec.Chat.Kind != "broadcast" {
		t.Fatalf("broadcast: %+v", rec.Chat)
	}
}
