package main

// From a whatsmeow message event to the record sbrain stores (D-369). Pure but for the Resolver (names and the
// LID → phone-number mapping, read from whatsmeow's own store): no network, no clock.
//
// Kept: text, captions, replies (the quoted message's id, sender and text), mentions, forwards, media metadata (never
// the file: nothing is downloaded), polls, locations, contact cards, edits, revokes and reactions; in one-to-one chats,
// groups and broadcast lists. Dropped: status updates (stories), newsletters, and protocol traffic (history sync
// notifications, key shares, ephemeral settings), which carry nothing someone said.

import (
	"context"
	"strings"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// Record is one `msg` line: the payload sbrain stores in raw_inbound (its zod schema: conn/whatsapp/raw.ts).
type Record struct {
	T     string `json:"t"` // "msg"
	V     int    `json:"v"` // 1
	Via   string `json:"via"`
	Owner string `json:"owner"` // the owner's phone number (digits), the source's account
	Chat  Chat   `json:"chat"`
	ID    string `json:"id"`
	TS    int64  `json:"ts"` // unix seconds
	// FromMe: the owner sent it, from any of their devices (the phone, WhatsApp Web, …).
	FromMe        bool     `json:"from_me"`
	Sender        Sender   `json:"sender"`
	Kind          string   `json:"kind"` // message | edit | revoke | reaction
	Text          string   `json:"text"`
	Media         *Media   `json:"media,omitempty"`
	Quoted        *Quoted  `json:"quoted,omitempty"`
	Mentions      []string `json:"mentions,omitempty"`
	MentionsOwner bool     `json:"mentions_owner,omitempty"`
	Forwarded     bool     `json:"forwarded,omitempty"`
	Target        string   `json:"target,omitempty"` // edit, revoke, reaction: the message it applies to
	EditTS        int64    `json:"edit_ts,omitempty"`
	ViewOnce      bool     `json:"view_once,omitempty"`
}

// Chat is the conversation: kind user (one-to-one), group or broadcast (a broadcast list).
type Chat struct {
	JID  string `json:"jid"`
	Kind string `json:"kind"`
	Name string `json:"name,omitempty"`
}

// Sender is who wrote it: the phone-number JID when known, else the LID.
type Sender struct {
	JID string `json:"jid"`
	// Name: the owner's address book name, else the business name, else the sender's push name.
	Name     string `json:"name,omitempty"`
	PushName string `json:"push_name,omitempty"`
	// Device: 0 is the account's phone; a companion (WhatsApp Web, desktop) has another number.
	Device uint16 `json:"device"`
}

// Media is a file's metadata; the file itself is never downloaded.
type Media struct {
	Type    string `json:"type"` // image | video | audio | voice | document | sticker
	Mime    string `json:"mime,omitempty"`
	Size    uint64 `json:"size,omitempty"`
	Name    string `json:"name,omitempty"`
	Seconds uint32 `json:"seconds,omitempty"`
}

// Quoted is the message a reply quotes.
type Quoted struct {
	ID     string `json:"id"`
	Sender string `json:"sender,omitempty"`
	Text   string `json:"text,omitempty"`
}

// Owner is the linked account: its phone-number JID and its LID.
type Owner struct {
	PN  types.JID
	LID types.JID
}

// Resolver reads what whatsmeow's store knows. Every method answers "" or the input when it knows nothing.
type Resolver interface {
	// PN maps a LID to its phone-number JID when the mapping is known; any other JID is returned as is.
	PN(ctx context.Context, jid types.JID) types.JID
	// Name is the owner's address book name of a user (full name, first name, business name), or "".
	Name(ctx context.Context, jid types.JID) string
	// PushName is the name the user set for themselves, as last seen, or "".
	PushName(ctx context.Context, jid types.JID) string
	// GroupName is a group's subject, or "".
	GroupName(jid types.JID) string
}

// chatKind classifies a chat JID; "" for one never stored (status updates, newsletters, unknown servers).
func chatKind(jid types.JID) string {
	switch jid.Server {
	case types.DefaultUserServer, types.HiddenUserServer:
		return "user"
	case types.GroupServer:
		return "group"
	case types.BroadcastServer:
		if jid == types.StatusBroadcastJID {
			return ""
		}
		return "broadcast"
	default:
		return ""
	}
}

// preferPN: the phone-number form of a user JID (no device part), from the alternate address the message carried
// or from the store's mapping; a LID stays a LID when neither knows it.
func preferPN(ctx context.Context, r Resolver, jid, alt types.JID) types.JID {
	jid = jid.ToNonAD()
	if jid.Server != types.HiddenUserServer {
		return jid
	}
	if alt = alt.ToNonAD(); alt.Server == types.DefaultUserServer {
		return alt
	}
	return r.PN(ctx, jid).ToNonAD()
}

// Convert turns one message event into a record; ok is false for what is not stored.
func Convert(ctx context.Context, evt *events.Message, owner Owner, r Resolver, via string) (rec *Record, ok bool) {
	info := evt.Info
	if chatKind(info.Chat) == "" || evt.Message == nil {
		return nil, false
	}
	// A one-to-one chat's other address: the sender's when they wrote, the recipient's when the owner did.
	chatAlt := info.SenderAlt
	if info.IsFromMe {
		chatAlt = info.RecipientAlt
	}
	chat := info.Chat.ToNonAD()
	if chatKind(chat) == "user" {
		chat = preferPN(ctx, r, chat, chatAlt)
	}
	sender := preferPN(ctx, r, info.Sender, info.SenderAlt)
	if info.IsFromMe && !owner.PN.IsEmpty() {
		sender = owner.PN.ToNonAD()
	}
	rec = &Record{T: "msg", V: 1, Via: via, Owner: owner.PN.User, ID: info.ID, TS: info.Timestamp.Unix(), FromMe: info.IsFromMe,
		Chat:     Chat{JID: chat.String(), Kind: chatKind(chat)},
		Sender:   Sender{JID: sender.String(), Device: info.Sender.Device, PushName: strings.TrimSpace(info.PushName)},
		ViewOnce: evt.IsViewOnce}
	if rec.Chat.Kind == "group" {
		rec.Chat.Name = r.GroupName(chat)
	} else if rec.Chat.Kind == "user" {
		rec.Chat.Name = firstNonEmpty(r.Name(ctx, chat), r.PushName(ctx, chat))
	}
	if rec.Sender.PushName == "" && !info.IsFromMe {
		rec.Sender.PushName = r.PushName(ctx, sender)
	}
	if !info.IsFromMe {
		rec.Sender.Name = firstNonEmpty(r.Name(ctx, sender), rec.Sender.PushName)
	}

	m := evt.Message
	if pm := m.GetProtocolMessage(); pm != nil {
		switch pm.GetType() {
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			edited := pm.GetEditedMessage()
			if edited == nil || pm.GetKey().GetID() == "" {
				return nil, false
			}
			rec.Kind, rec.Target = "edit", pm.GetKey().GetID()
			rec.EditTS = info.Timestamp.Unix()
			if ms := pm.GetTimestampMS(); ms > 0 {
				rec.EditTS = ms / 1000
			}
			fillContent(ctx, rec, edited, owner, r)
			return rec, true
		case waE2E.ProtocolMessage_REVOKE:
			if pm.GetKey().GetID() == "" {
				return nil, false
			}
			rec.Kind, rec.Target = "revoke", pm.GetKey().GetID()
			return rec, true
		default:
			return nil, false // history sync notifications, key shares, ephemeral settings, …
		}
	}
	if re := m.GetReactionMessage(); re != nil {
		if re.GetKey().GetID() == "" {
			return nil, false
		}
		rec.Kind, rec.Target, rec.Text = "reaction", re.GetKey().GetID(), re.GetText()
		return rec, true
	}
	rec.Kind = "message"
	if !fillContent(ctx, rec, m, owner, r) {
		return nil, false
	}
	return rec, true
}

// fillContent sets the text, media, quote, mentions and forward flag; false when the message carries none of what
// is kept (a call log entry, a key distribution message alone, an unknown future type).
func fillContent(ctx context.Context, rec *Record, m *waE2E.Message, owner Owner, r Resolver) bool {
	var ci *waE2E.ContextInfo
	switch {
	case m.GetConversation() != "":
		rec.Text = m.GetConversation()
	case m.GetExtendedTextMessage() != nil:
		x := m.GetExtendedTextMessage()
		rec.Text, ci = x.GetText(), x.GetContextInfo()
	case m.GetImageMessage() != nil:
		x := m.GetImageMessage()
		rec.Text, ci = x.GetCaption(), x.GetContextInfo()
		rec.Media = &Media{Type: "image", Mime: x.GetMimetype(), Size: x.GetFileLength()}
	case m.GetVideoMessage() != nil:
		x := m.GetVideoMessage()
		rec.Text, ci = x.GetCaption(), x.GetContextInfo()
		rec.Media = &Media{Type: "video", Mime: x.GetMimetype(), Size: x.GetFileLength(), Seconds: x.GetSeconds()}
	case m.GetPtvMessage() != nil:
		x := m.GetPtvMessage()
		rec.Text, ci = x.GetCaption(), x.GetContextInfo()
		rec.Media = &Media{Type: "video", Mime: x.GetMimetype(), Size: x.GetFileLength(), Seconds: x.GetSeconds()}
	case m.GetAudioMessage() != nil:
		x := m.GetAudioMessage()
		ci = x.GetContextInfo()
		kind := "audio"
		if x.GetPTT() {
			kind = "voice"
		}
		rec.Media = &Media{Type: kind, Mime: x.GetMimetype(), Size: x.GetFileLength(), Seconds: x.GetSeconds()}
	case m.GetDocumentMessage() != nil:
		x := m.GetDocumentMessage()
		rec.Text, ci = x.GetCaption(), x.GetContextInfo()
		rec.Media = &Media{Type: "document", Mime: x.GetMimetype(), Size: x.GetFileLength(),
			Name: firstNonEmpty(x.GetFileName(), x.GetTitle())}
	case m.GetStickerMessage() != nil:
		x := m.GetStickerMessage()
		ci = x.GetContextInfo()
		rec.Media = &Media{Type: "sticker", Mime: x.GetMimetype(), Size: x.GetFileLength()}
	case m.GetLocationMessage() != nil:
		x := m.GetLocationMessage()
		ci = x.GetContextInfo()
		rec.Text = joinNonEmpty("[location] ", x.GetName(), x.GetAddress(), x.GetComment())
	case m.GetLiveLocationMessage() != nil:
		x := m.GetLiveLocationMessage()
		ci = x.GetContextInfo()
		rec.Text = joinNonEmpty("[live location] ", x.GetCaption())
	case m.GetContactMessage() != nil:
		x := m.GetContactMessage()
		ci = x.GetContextInfo()
		rec.Text = joinNonEmpty("[contact] ", x.GetDisplayName())
	case m.GetContactsArrayMessage() != nil:
		x := m.GetContactsArrayMessage()
		ci = x.GetContextInfo()
		names := []string{}
		for _, c := range x.GetContacts() {
			names = append(names, c.GetDisplayName())
		}
		rec.Text = joinNonEmpty("[contacts] ", strings.Join(names, ", "))
	case pollOf(m) != nil:
		p := pollOf(m)
		ci = p.GetContextInfo()
		opts := []string{}
		for _, o := range p.GetOptions() {
			opts = append(opts, o.GetOptionName())
		}
		rec.Text = joinNonEmpty("[poll] ", p.GetName(), strings.Join(opts, " / "))
	default:
		return false
	}
	if ci != nil {
		rec.Forwarded = ci.GetIsForwarded()
		for _, j := range ci.GetMentionedJID() {
			rec.Mentions = append(rec.Mentions, j)
			if isOwner(j, owner) {
				rec.MentionsOwner = true
			}
		}
		if id := ci.GetStanzaID(); id != "" {
			q := &Quoted{ID: id}
			if p, err := types.ParseJID(ci.GetParticipant()); err == nil && !p.IsEmpty() {
				q.Sender = preferPN(ctx, r, p, types.EmptyJID).String()
				// A reply to the owner's message is addressed to the owner, as a mention is.
				if isOwner(ci.GetParticipant(), owner) {
					rec.MentionsOwner = true
				}
			}
			q.Text = quotedText(ci.GetQuotedMessage())
			rec.Quoted = q
		}
	}
	return true
}

func pollOf(m *waE2E.Message) *waE2E.PollCreationMessage {
	for _, p := range []*waE2E.PollCreationMessage{m.GetPollCreationMessage(), m.GetPollCreationMessageV2(),
		m.GetPollCreationMessageV3(), m.GetPollCreationMessageV5(), m.GetPollCreationMessageV6()} {
		if p != nil {
			return p
		}
	}
	return nil
}

func quotedText(m *waE2E.Message) string {
	if m == nil {
		return ""
	}
	return firstNonEmpty(m.GetConversation(), m.GetExtendedTextMessage().GetText(), m.GetImageMessage().GetCaption(),
		m.GetVideoMessage().GetCaption(), m.GetDocumentMessage().GetCaption(), m.GetDocumentMessage().GetFileName())
}

func isOwner(jid string, owner Owner) bool {
	j, err := types.ParseJID(jid)
	if err != nil || j.User == "" {
		return false
	}
	return (j.Server == types.DefaultUserServer && j.User == owner.PN.User) ||
		(j.Server == types.HiddenUserServer && !owner.LID.IsEmpty() && j.User == owner.LID.User)
}

func firstNonEmpty(s ...string) string {
	for _, v := range s {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

// joinNonEmpty: prefix then the non-empty parts joined by " · "; the bare prefix (trimmed) when all are empty.
func joinNonEmpty(prefix string, parts ...string) string {
	kept := []string{}
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			kept = append(kept, t)
		}
	}
	if len(kept) == 0 {
		return strings.TrimSpace(prefix)
	}
	return prefix + strings.Join(kept, " · ")
}
